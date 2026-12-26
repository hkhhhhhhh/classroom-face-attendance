const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function setup(t, enroll = false) {
  const state = { calls: [], stops: 0, time: 0 }
  const wx = {
    setNavigationBarTitle() {},
    authorize(options) { state.auth = options },
    createCameraContext() {
      return { onCameraFrame(cb) {
        state.send = cb
        return { start() {}, stop() { state.stops++ } }
      } }
    },
    createOffscreenCanvas({ width, height }) {
      return { width, height, getContext: () => ({
        createImageData: () => ({ data: new Uint8ClampedArray(width * height * 4) }),
        putImageData() {}
      }), toDataURL: () => 'data:image/jpeg;base64,fake' }
    }
  }
  const api = { local: true, async request(url, body) {
    state.calls.push({ url, body })
    if (url === '/classes/2') return { roster: state.roster || [{ name: '甲', number: '001' }] }
    if (url === '/rounds/1') return { canScan: true, id: 1 }
    if (url.endsWith('/scan')) return { scan: 'mockScan' }
    if (url.endsWith('/stop')) return {}
    return state.answer()
  } }
  const source = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/face/index.js'), 'utf8')
  let page
  vm.runInNewContext(source, {
    Page: def => { page = def }, getApp: () => ({ api }), wx, Date: { now: () => state.time },
    setInterval(cb) { state.tick = cb }, clearInterval() {}
  })
  page.setData = update => Object.assign(page.data, update)
  state.page = page
  state.load = () => page.onLoad(enroll ? { course: 2, number: '001' } : { round: 1 })
  state.open = async () => {
    page.consentChanged({ detail: { value: ['yes'] } })
    page.start()
    await state.auth.success()
    page.cameraReady({ currentTarget: { dataset: { id: page.data.cameraId } } })
  }
  t.after(() => page.onUnload())
  return state
}

const frame = { width: 160, height: 160, data: new ArrayBuffer(160 * 160 * 4) }

test('无授权不开相机，用户离开后迟到的授权无效', async t => {
  const s = setup(t)
  await s.load()
  s.page.start()
  assert.equal(s.auth, undefined)
  s.page.consentChanged({ detail: { value: ['yes'] } })
  s.page.start()
  s.page.onHide()
  await s.auth.success()
  assert.equal(s.page.data.mounted, false)
  assert.equal(s.calls.length, 1)
})

test('录入须手动拍摄、画质失败可重试、成功释放相机且不渲染画面数据', async t => {
  const s = setup(t, true)
  await s.load()
  await s.open()
  await s.send(frame)
  assert.equal(s.calls.length, 1)
  s.answer = () => { throw Object.assign(new Error('模糊'), { status: 422 }) }
  s.page.capture()
  await s.send(frame)
  assert.equal(s.page.data.saving, false)
  assert.equal(s.page.data.message, '模糊')
  s.answer = () => ({ success: true })
  s.time += 700
  s.page.capture()
  await s.send(frame)
  assert.equal(s.calls.at(-1).body.consent, true)
  assert.equal(s.calls.at(-1).body.number, '001')
  assert.equal(s.page.data.result, '录入成功')
  assert.equal(s.stops, 1)
  assert.ok(!JSON.stringify(s.page.data).includes('base64'))
})

test('批量录入跳过已有模板，逐人授权，每次成功后关闭镜头', async t => {
  const s = setup(t, true)
  s.roster = ['甲','乙','丙','丁'].map((name, i) => ({ name, number: '00' + (i+1), enrolled: !i }))
  const page = s.page
  await page.onLoad({ course: '2', batch: '1' })
  assert.equal(page.data.batchTotal, 3)
  assert.match(page.data.title, /乙/)
  page.nextPerson()
  assert.match(page.data.title, /丙/)
  assert.equal(s.auth, undefined)
  await s.open()
  await s.send(frame)
  page.nextPerson()
  assert.match(page.data.title, /丙/)
  s.answer = () => ({ success: true })
  page.capture()
  await s.send(frame)
  assert.equal(s.calls.at(-1).body.missingOnly, true)
  assert.equal(s.calls.at(-1).body.number, '003')
  assert.equal(s.stops, 1)
  page.nextPerson()
  assert.match(page.data.title, /丁/)
  assert.equal(page.data.batchSaved, 1)
  assert.equal(page.data.consent, false)
  page.start()
  assert.equal(page.session, null)
  assert.equal(s.calls.length, 2)
})

test('扫描串行请求，模糊帧清除旧姓名，后台停止且不结束场次', async t => {
  const s = setup(t)
  await s.load()
  await s.open()
  let resolve
  s.answer = () => new Promise(done => { resolve = done })
  const first = s.send(frame)
  s.time += 900
  await s.send(frame)
  assert.equal(s.calls.length, 3)
  resolve({ status: 'pending', name: '甲', number: '001' })
  await first
  assert.match(s.page.data.result, /甲/)
  s.answer = () => { throw Object.assign(new Error('无法确认'), { status: 422 }) }
  await s.send(frame)
  assert.equal(s.page.data.result, '')
  assert.equal(s.calls.at(-1).body.seq, 2)
  s.time += 900
  s.answer = () => ({ status: 'already', name: '乙', number: '002' })
  await s.send(frame)
  assert.equal(s.page.data.message, '已签到')
  assert.match(s.page.data.result, /乙/)
  s.page.onHide()
  await s.send(frame)
  assert.equal(s.stops, 1)
  assert.equal(s.calls.at(-1).url, '/rounds/1/stop')
  assert.equal(s.calls.some(c => c.url.endsWith('/end')), false)
})

test('身份不明确时持续显示未录入，连续扫描不中断，换人后正常确认和签到', async t => {
  const s = setup(t)
  await s.load()
  await s.open()
  s.answer = () => ({ status: 'pending', name: '甲', number: '001' })
  await s.send(frame)
  const unmatched = '没有明确匹配，请重新拍摄或使用手动签到。'
  for (const message of [unmatched, unmatched, '画面模糊，请保持稳定并改善光线。', '未检测到人脸，请正对摄像头。', unmatched]) {
    s.time += 700
    s.answer = () => { throw Object.assign(new Error(message), { status: 422 }) }
    await s.send(frame)
    assert.equal(s.page.data.message, '未录入人脸信息')
    assert.equal(s.page.data.result, '')
    assert.equal(s.page.data.streaming, true)
    assert.equal(s.stops, 0)
  }
  for (const status of ['pending', 'signed', 'already']) {
    s.time += 1400
    s.answer = () => ({ status, name: '乙', number: '002' })
    await s.send(frame)
    assert.equal(s.page.data.result, '乙 · 002')
    assert.equal(s.page.data.message, { pending: '正在确认，请保持稳定', signed: '签到成功', already: '已签到' }[status])
  }
  assert.deepEqual(s.calls.filter(c => c.url.endsWith('/match')).map(c => c.body.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(s.calls.filter(c => c.url.endsWith('/scan')).length, 1)
  s.time += 700
  s.answer = () => { throw Object.assign(new Error('未检测到人脸'), { status: 422 }) }
  await s.send(frame)
  assert.equal(s.page.data.message, '未检测到人脸')
})

test('关闭后不采纳迟到的识别结果，断流超时会释放相机', async t => {
  const s = setup(t)
  await s.load()
  await s.open()
  let resolve
  s.answer = () => new Promise(done => { resolve = done })
  const task = s.send(frame)
  s.page.closeCamera()
  resolve({ status: 'signed', name: '甲', number: '001' })
  await task
  assert.equal(s.page.data.result, '')
  await s.open()
  s.time += 10000
  s.tick()
  assert.equal(s.stops, 2)
  assert.equal(s.page.data.mounted, false)
})

test('场次结束会关闭扫描，保留手动返回入口', async t => {
  const s = setup(t)
  await s.load()
  await s.open()
  s.answer = () => { throw Object.assign(new Error('本场已结束'), { status: 409 }) }
  await s.send(frame)
  assert.equal(s.page.data.mounted, false)
  assert.equal(s.page.data.message, '本场已结束')
  assert.equal(s.stops, 1)
})
