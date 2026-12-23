const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')
const { createClient } = require('../miniprogram/api')

function makePage(name, api, wx = {}) {
  let page
  const code = fs.readFileSync(path.resolve(__dirname, '../miniprogram/pages', name, 'index.js'), 'utf8')
  vm.runInNewContext(code, {
    Page: options => { page = options },
    getApp: () => ({ api }), wx, setInterval, clearInterval
  })
  page.setData = update => {
    for (const [key, value] of Object.entries(update)) {
      const parts = key.split('.')
      const prop = parts.pop()
      parts.reduce((object, part) => object[part], page.data)[prop] = value
    }
  }
  return page
}

function field(key, value) {
  return { currentTarget: { dataset: { field: key } }, detail: { value } }
}

test('手机未配置受信服务时不会发送凭据', async () => {
  for (const origin of ['', 'http://127.0.0.1:8765', 'http://test.invalid', 'https://a.invalid@b.invalid']) {
    const api = createClient({}, 'ios', origin)
    assert.equal(api.enabled, false)
    await assert.rejects(api.login(false, 'Test', 'fake-only'), /未连接/)
  }
})

test('密码不进入渲染数据，确认不一致时不发送请求，保留密码空格', async () => {
  const wx = { request(req) {
    assert.equal(req.url, 'https://test.invalid/mobile/v1/register')
    assert.equal(req.data.password, ' fake-only ')
    req.success({ statusCode: 409, data: { error: '重复账号' } })
  } }
  const api = createClient(wx, 'android', 'https://test.invalid')
  const home = makePage('home', api)
  home.onLoad({})
  home.switchMode()
  home.accountInput(field('username', 'Test'))
  home.accountInput(field('password', ' fake-only '))
  await home.submitAccount()
  assert.match(home.data.error, /不一致/)
  home.accountInput(field('confirm', ' fake-only '))
  await home.submitAccount()
  assert.equal(home.data.error, '重复账号')
  assert.ok(!JSON.stringify(home.data).includes('fake-only'))
})

test('退出后的迟到请求不覆盖新账号，当前凭据过期才跳回登录页', async () => {
  const calls = []
  const redirects = []
  const wx = { request: req => calls.push(req), reLaunch: options => redirects.push(options.url) }
  const api = createClient(wx, 'devtools', '')
  const login = async username => {
    const result = api.login(false, username, 'fake-only')
    const req = calls.pop()
    assert.equal(req.header.Authorization, undefined)
    req.success({ statusCode: 200, data: { username, token: 'mock-' + username } })
    await result
  }
  await login('TestA')
  const old = api.request('/classes')
  const logout = api.logout()
  calls.pop().success({ statusCode: 200, data: { success: true } })
  await logout
  await login('TestB')
  calls.pop().success({ statusCode: 401, data: {} })
  await assert.rejects(old, /切换/)
  assert.equal(redirects.length, 0)
  const current = api.request('/dashboard')
  const req = calls.pop()
  assert.equal(req.header.Authorization, 'Bearer mock-TestB')
  req.success({ statusCode: 401, data: { error: '登录已过期' } })
  await assert.rejects(current, /过期/)
  assert.equal(api.username(), '')
  assert.equal(redirects.length, 1)
})

test('联调域名受限时提示原因，断网退出仍清除本机登录', async () => {
  const api = createClient({ request(req) {
    if (req.url.endsWith('/login')) req.success({ statusCode: 200, data: { username: 'TestA', token: 'mock' } })
    else req.fail({ errMsg: 'request:fail url not in domain list' })
  } }, 'devtools', '')
  await api.login(false, 'TestA', 'fake-only')
  await assert.rejects(api.logout(), /域名/)
  assert.equal(api.username(), '')
})

test('定时结束校验不把空时长当作手动结束', async () => {
  const page = makePage('course', {})
  page.onLoad({ id: '1' })
  page.toggleTimer({ detail: { value: true } })
  for (const minutes of ['', '0', '721', '1.5']) {
    page.timeInput({ detail: { value: minutes } })
    await page.start()
    assert.match(page.data.error, /720/)
  }
})

test('报表区分请假代签与未签到，筛选后保留前导零', () => {
  const page = makePage('round', {})
  page.display({ present: 1, total: 2, ended: 15, records: [
    { number: '001', name: '甲', method: 'leave' },
    { number: '002', name: '乙', method: 'absent' }
  ] })
  assert.equal(page.data.percent, 50)
  assert.equal(page.data.leave, 1)
  page.selectScope({ currentTarget: { dataset: { scope: 1 } } })
  assert.equal(page.data.records[0].number, '001')
  page.search({ detail: { value: '乙' } })
  assert.equal(page.data.records.length, 0)
  page.selectScope({ currentTarget: { dataset: { scope: 2 } } })
  assert.equal(page.data.records[0].number, '002')
})

test('班级搜索和未录入筛选后按正确学号进入录入页，开场锁定操作', async () => {
  const roster = [{ number: '001', name: '甲', enrolled: 1 }, { number: '002', name: '乙', enrolled: 0 }]
  const api = { request: async () => ({ roster, active: null }) }
  const home = makePage('home', api)
  home.data.classes = [{ title: '一班', subject: '语文' }, { title: '二班', subject: '数学' }]
  home.findClass({ detail: { value: ' 数学 ' } })
  assert.equal(home.data.visibleClasses[0].title, '二班')
  const routes = []
  const course = makePage('course', api, { navigateTo: r => routes.push(r.url) })
  course.onLoad({ id: '4' })
  await course.load()
  assert.equal(course.data.enrolled, 1)
  course.toggleMissing()
  assert.equal(course.data.students.length, 1)
  const tap = { currentTarget: { dataset: { index: 0 } } }
  course.manageFace(tap)
  assert.equal(routes[0], '/pages/face/index?course=4&number=002')
  course.data.course.active = 10
  course.manageFace(tap)
  assert.equal(routes.length, 1)
  course.filter({ detail: { value: '甲' } })
  assert.equal(course.data.students.length, 0)
})

test('场次按刷脸、请假筛选，人数与总进度一致', () => {
  const round = makePage('round', {})
  round.display({ total: 3, present: 2, ended: 1, records: [
    { name: '甲', number: '001', method: 'face' },
    { name: '乙', number: '002', method: 'leave' },
    { name: '丙', number: '003', method: 'absent' }
  ] })
  assert.equal(round.data.percent, 67)
  assert.equal(round.data.faces, 1)
  assert.equal(round.data.leave, 1)
  for (const [scope, method] of [[3, 'face'], [4, 'leave']]) {
    round.selectScope({ currentTarget: { dataset: { scope } } })
    assert.equal(round.data.records.length, 1)
    assert.equal(round.data.records[0].method, method)
  }
})

// Opt in only against the disposable web/tests/mobile_http.py pair.
test('本机 HTTP 联调：页面注册、建班、签到、报表、网页读取和退出', {
  skip: process.env.ATTENDANCE_TEST_LOCAL !== '1'
}, async t => {
  const wx = {
    request(req) {
      fetch(req.url.replace(':8765/', ':18765/'), { method: req.method, headers: req.header, body: JSON.stringify(req.data), redirect: 'error' })
        .then(async response => req.success({ statusCode: response.status, data: await response.json() }))
        .catch(req.fail)
    },
    reLaunch() {},
    navigateTo({ url }) { this.route = url },
    showToast({ title }) { assert.fail(title) }
  }
  const api = createClient(wx, 'devtools', '')
  const home = makePage('home', api, wx)
  home.onLoad({})
  await home.checkConnection()
  assert.equal(home.data.connection, '已连接')
  const username = 'demo' + Date.now()
  const password = 'Local-test-123'
  home.switchMode()
  for (const [key, value] of Object.entries({ username, password, confirm: password })) {
    home.accountInput(field(key, value))
  }
  await home.submitAccount()
  assert.equal(home.data.dashboard.classes, 0)
  const course = makePage('course', api, wx)
  course.onLoad({})
  for (const [key, value] of Object.entries({ subject: '活动', title: '虚构组', roster: '001 甲\n002 乙' })) {
    course.fieldInput(field(key, value))
  }
  await course.save()
  assert.equal(course.data.course.roster[0].number, '001')
  await course.start()
  const id = new URL(wx.route, 'http://localhost').searchParams.get('id')
  const round = makePage('round', api, wx)
  round.onLoad({ id })
  round.visible = true
  t.after(() => round.onUnload())
  await round.refresh()
  await round.change('/mark', { number: '001', method: 'manual' })
  await round.change('/mark', { number: '002', method: 'leave' })
  assert.equal(round.data.leave, 1)
  assert.equal(round.data.percent, 100)
  await round.change('/end', {})
  await round.change('/correct', { number: '001', method: 'absent', note: '模拟纠错' })
  home.setData({ tab: 2 })
  await home.refresh()
  assert.equal(home.data.results[0].percent, 50)
  const origin = 'http://127.0.0.1:18766'
  const browser = await fetch(origin + '/api/login', {
    method: 'POST', headers: { Origin: origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  })
  assert.equal(browser.status, 200)
  const check = await fetch(origin + '/api/rounds/' + id, {
    headers: { Cookie: browser.headers.get('set-cookie').split(';')[0] }
  })
  assert.equal((await check.json()).present, 1)
  await home.logout()
  assert.equal(api.username(), '')
})
