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

const sample = { id: 4, subject: '示例', title: '甲班', active: null,
  roster: [{ number: '001', name: '甲', enrolled: true }, { number: '002', name: '乙', enrolled: false }] }

test('新建必须显式进入，缺失或错误的编号不能进入保存表单', async () => {
  const api = { request: () => assert.fail('不应提交') }
  for (const options of [{}, { id: '0' }, { id: 'bad' }, { id: '-1' }, { id: '2.2' }]) {
    const page = makePage('course', api)
    page.onLoad(options)
    await page.onShow()
    assert.equal(page.data.mode, 'invalid')
    await page.save()
    await page.start()
  }
  const home = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/home/index.wxml'), 'utf8')
  assert.equal((home.match(/url="\/pages\/course\/index\?mode=create"/g) || []).length, 2)
})

test('取消编辑时刷新失败仍显示已保存名单，重试后更新录入状态', async () => {
  let calls = 0
  const page = makePage('course', { async request() {
    calls++
    if (calls === 2) throw new Error('读取失败')
    return calls === 1 ? sample : { ...sample, roster: sample.roster.slice(1) }
  } })
  page.onLoad({ id: '4' })
  await page.onShow()
  page.edit()
  assert.equal(page.data.original, '001 甲\n002 乙')
  page.fieldInput(field('roster', '003 丙'))
  await page.cancel()
  assert.equal(page.data.mode, 'detail')
  assert.equal(page.data.course.id, 4)
  assert.equal(page.data.students.length, 2)
  assert.equal(page.data.error, '读取失败')
  await page.load()
  assert.equal(page.data.enrolled, 0)
  assert.equal(page.data.course.size, 1)
})

test('编辑保存仅提交一次，保留冲突检查和已录入学生，保存失败保留输入', async () => {
  const bodies = []
  let dialog
  const page = makePage('course', { async request(url, body) {
    if (!body) return sample
    bodies.push(body)
    if (bodies.length === 1) throw new Error('保存失败')
    return { course: 4, detail: { ...sample, roster: sample.roster.slice(0, 1) } }
  } }, { showModal(options) { assert.ok(!dialog); dialog = options } })
  page.onLoad({ id: '4' })
  await page.onShow()
  page.edit()
  page.fieldInput(field('roster', '001 甲'))
  for (let i = 0; i < 2; i++) {
    page.save()
    page.save()
    dialog.success({ confirm: true })
    dialog.complete()
    dialog = null
    await new Promise(resolve => setImmediate(resolve))
    if (!i) {
      assert.equal(page.data.mode, 'edit')
      assert.equal(page.fields.roster, '001 甲')
    }
  }
  assert.equal(bodies.length, 2)
  assert.equal(bodies[1].previous, '001 甲\n002 乙')
  assert.equal(page.data.mode, 'detail')
  assert.equal(page.data.students.length, 1)
  assert.equal(page.data.enrolled, 1)
})

test('旧服务只返回班级编号时从详情页加载，跳转失败也不会重复保存', async () => {
  let posts = 0
  const api = { async request(url, body) {
    if (body) { posts++; return { course: 4 } }
    assert.equal(url, '/classes/4')
    return sample
  }, takeCreatedCourse() {} }
  const page = makePage('course', api, { redirectTo(options) { options.fail() } })
  page.onLoad({ mode: 'create' })
  await page.save()
  assert.equal(page.data.mode, 'detail')
  assert.match(page.data.error, /已保存/)
  await page.save()
  assert.equal(posts, 1)
  await page.load()
  assert.equal(page.data.course.id, 4)
  const reload = makePage('course', api)
  reload.onLoad({ id: '4', saved: '1' })
  await reload.onShow()
  assert.equal(reload.data.mode, 'detail')
})

test('开场连点只发一次请求，跳转失败后继续进入同一场次', async () => {
  let resolve
  let posts = 0
  const routes = []
  const page = makePage('course', { async request(url, body) {
    if (!body) return sample
    assert.equal(url, '/rounds')
    assert.equal(body.course, 4)
    assert.equal(body.minutes, 2)
    posts++
    return new Promise(done => { resolve = done })
  } }, { navigateTo(options) { routes.push(options) } })
  page.onLoad({ id: '4' })
  await page.onShow()
  page.toggleTimer({ detail: { value: true } })
  page.timeInput({ detail: { value: '2' } })
  const pending = page.start()
  await page.start()
  assert.equal(page.data.starting, true)
  resolve({ id: 17 })
  await pending
  await page.start()
  assert.equal(routes.length, 1)
  routes[0].fail()
  routes[0].complete()
  assert.match(page.data.error, /继续签到/)
  assert.equal(page.data.mode, 'detail')
  await page.start()
  assert.deepEqual(routes.map(r => r.url), ['/pages/round/index?id=17', '/pages/round/index?id=17'])
  assert.equal(posts, 1)
})

test('网页已开场时同步进行中的场次，不转到新建表单', async () => {
  let active = null
  const page = makePage('course', { async request(url) {
    if (url === '/rounds') {
      active = 11
      throw Object.assign(new Error('班级正在签到'), { status: 409 })
    }
    return { ...sample, active }
  } })
  page.onLoad({ id: '4' })
  await page.onShow()
  await page.start()
  assert.equal(page.data.course.active, 11)
  assert.equal(page.data.mode, 'detail')
})

test('离开班级后迟到的开场响应不会强行打开场次', async () => {
  const page = makePage('course', { async request(url) {
    return url === '/rounds' ? { id: 17 } : sample
  } }, { navigateTo() { assert.fail('不应跳转') } })
  page.onLoad({ id: '4' })
  await page.onShow()
  const starting = page.start()
  page.onUnload()
  await starting
  assert.equal(page.data.course.active, null)
})

test('从录入页返回刷新人脸进度，未录入筛选不改变开场班级', async () => {
  let enrolled = false
  const routes = []
  const api = { async request(url, body) {
    if (url === '/classes/4') return { ...sample, roster: [{ number: '002', name: '乙', enrolled }] }
    assert.equal(url, '/rounds')
    assert.equal(body.course, 4)
    assert.equal(body.minutes, 0)
    return { id: 8 }
  } }
  const page = makePage('course', api, { navigateTo({ url, complete }) {
    routes.push(url)
    if (complete) complete()
  } })
  page.onLoad({ id: '4' })
  await page.onShow()
  page.toggleMissing()
  page.manageFace({ currentTarget: { dataset: { index: 0 } } })
  page.onHide()
  enrolled = true
  await page.onShow()
  assert.equal(page.data.enrolled, 1)
  assert.equal(page.data.students.length, 0)
  assert.equal(page.data.course.size, 1)
  await page.start()
  assert.deepEqual(routes, ['/pages/face/index?course=4&number=002', '/pages/round/index?id=8'])
})

test('新建后暂存的名单只交给本次登录的指定班级，不跨账号', async () => {
  const api = createClient({ request(req) {
    req.success({ statusCode: 200, data: { username: req.data.username, token: 'mock' } })
  } }, 'devtools', '')
  await api.login(false, 'mockA', 'fake-only')
  api.rememberCreatedCourse(sample)
  assert.equal(api.takeCreatedCourse(99), undefined)
  api.rememberCreatedCourse(sample)
  await api.logout()
  await api.login(false, 'mockB', 'fake-only')
  assert.equal(api.takeCreatedCourse(4), undefined)
})

test('Excel 仅替换编辑草稿，原名单仍用于保存冲突检查', async () => {
  let choice, dialog
  const api = { async request(url, body) {
    if (!body) return sample
    assert.equal(url, '/classes/preview')
    assert.equal(body.file, 'mock-xlsx')
    return { roster: '008 新同学', size: 1 }
  } }
  const page = makePage('course', api, {
    chooseMessageFile(o) { choice = o },
    getFileSystemManager() { return { readFile: o => o.success({ data: 'mock-xlsx' }) } },
    showModal(o) { dialog = o }
  })
  page.onLoad({ id: '4' })
  await page.onShow()
  assert.equal(page.data.progress, 50)
  page.edit()
  for (const confirm of [false, true]) {
    page.importExcel()
    choice.success({ tempFiles: [{ size: 1024, path: 'virtual' }] })
    await new Promise(resolve => setImmediate(resolve))
    dialog.success({ confirm })
    dialog.complete()
    assert.equal(page.data.original, '001 甲\n002 乙')
    assert.equal(page.fields.roster, confirm ? '008 新同学' : page.data.original)
  }
  await page.cancel()
  assert.equal(page.data.students.length, 2)
})

test('复制班级只预填学号姓名和课程，保存使用新建模式', async () => {
  const page = makePage('course', { request: async () => sample })
  await page.onLoad({ mode: 'create', copy: '4' })
  assert.equal(page.data.mode, 'create')
  assert.equal(page.data.draft, '001 甲\n002 乙')
  assert.equal(page.fields.subject, sample.subject)
  assert.equal(page.fields.course, undefined)
  assert.equal(page.fields.title, undefined)
  assert.equal(page.fields.roster.includes('enrolled'), false)
})

// Opt in only against the disposable web/tests/mobile_http.py pair.
test('本机 HTTP 联调：页面注册、建班、签到、报表、网页读取和退出', {
  skip: process.env.ATTENDANCE_TEST_LOCAL !== '1'
}, async t => {
  const requests = []
  const wx = {
    request(req) {
      requests.push(req.url.split('/mobile/v1')[1])
      fetch(req.url.replace(':8765/', ':18765/'), { method: req.method, headers: req.header, body: JSON.stringify(req.data), redirect: 'error' })
        .then(async response => req.success({ statusCode: response.status, data: await response.json() }))
        .catch(req.fail)
    },
    reLaunch() {},
    redirectTo({ url }) { this.route = url },
    navigateTo({ url, complete }) { this.route = url; complete() },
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
  const create = makePage('course', api, wx)
  create.onLoad({ mode: 'create' })
  for (const [key, value] of Object.entries({ subject: '活动', title: '虚构组', roster: '001 甲\n002 乙' })) {
    create.fieldInput(field(key, value))
  }
  const before = requests.length
  await Promise.all([create.save(), create.save()])
  assert.match(wx.route, /^\/pages\/course\/index\?id=\d+&saved=1$/)
  const options = Object.fromEntries(new URL(wx.route, 'http://localhost').searchParams)
  const course = makePage('course', api, wx)
  course.onLoad(options)
  await course.onShow()
  assert.deepEqual(requests.slice(before), ['/classes'])
  assert.equal(course.data.students[0].number, '001')
  assert.equal(course.data.mode, 'detail')
  assert.equal(api.takeCreatedCourse(Number(options.id)), undefined)
  await course.start()
  assert.match(wx.route, /^\/pages\/round\/index\?id=\d+$/)
  const id = new URL(wx.route, 'http://localhost').searchParams.get('id')
  const round = makePage('round', api, wx)
  round.onLoad({ id })
  round.visible = true
  t.after(() => round.onUnload())
  await round.refresh()
  const rebuilt = makePage('course', api, wx)
  rebuilt.onLoad(options)
  await rebuilt.onShow()
  assert.equal(rebuilt.data.mode, 'detail')
  assert.equal(rebuilt.data.course.active, Number(id))
  await round.change('/mark', { number: '001', method: 'manual' })
  await round.change('/mark', { number: '002', method: 'leave' })
  assert.equal(round.data.leave, 1)
  assert.equal(round.data.percent, 100)
  await round.change('/end', {})
  await round.change('/correct', { number: '001', method: 'absent', note: '模拟纠错' })
  home.setData({ tab: 2 })
  await home.refresh()
  assert.equal(home.data.results[0].percent, 50)
  const summary = makePage('summary', api, { pageScrollTo() {} })
  await summary.onLoad()
  assert.equal(summary.data.report.totals.rate, 50)
  assert.equal(summary.data.report.totals.leave, 1)
  summary.search({ detail: { value: '001' } })
  assert.equal(summary.data.found, 1)
  await summary.personal({ currentTarget: { dataset: { index: 0 } } })
  assert.equal(summary.data.records[0].label, '未签到')
  summary.closePerson()
  summary.setData({ from: '2026-03-01', to: '2026-01-01' })
  await summary.refresh()
  assert.equal(summary.data.report, null)
  assert.match(summary.data.error, /开始日期/)
  await summary.reset()
  assert.equal(summary.data.rows.length, 2)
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
