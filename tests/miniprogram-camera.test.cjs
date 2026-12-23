const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(__dirname, '../miniprogram')
const read = name => fs.readFileSync(path.join(root, name), 'utf8')
const source = read('pages/camera/index.js')

function setup() {
  const authorizations = []
  const listeners = []
  const timers = new Set()
  let page
  let now = 0
  const context = {
    onCameraFrame(frame) {
      const listener = {
        frame,
        stops: 0,
        start(options) { this.startOptions = options },
        stop(options) { this.stops++; this.stopOptions = options }
      }
      listeners.push(listener)
      return listener
    }
  }
  vm.runInNewContext(source, {
    Page: definition => { page = definition },
    wx: {
      authorize: options => authorizations.push(options),
      createCameraContext: () => context
    },
    Date: { now: () => now },
    setInterval(fn) { timers.add(fn); return fn },
    clearInterval(fn) { timers.delete(fn) }
  })
  page.setData = (update, callback) => {
    Object.assign(page.data, update)
    if (callback) callback()
  }
  function tick(ms) {
    now += ms
    for (const fn of timers) fn()
  }
  function cameraEvent() {
    return { currentTarget: { dataset: { id: page.data.cameraId } } }
  }
  function start() {
    page.openCamera()
    authorizations.at(-1).success()
    page.cameraReady(cameraEvent())
    listeners.at(-1).frame(frame)
  }
  return { page, data: page.data, authorizations, context, cameraEvent, timers, listeners, tick, start }
}

// 访问实际像素会直接让测试失败。
const frame = { width: 480, height: 640, get data() { throw Error('unexpected pixel access') } }

test('公共模板不含 AppID，模板和已有本机配置均以独立工程为根目录', () => {
  const template = JSON.parse(read('../miniprogram.config.example.json'))
  assert.equal(template.appid, '')
  const configs = [template]
  if (fs.existsSync(path.join(root, 'project.config.json'))) {
    configs.push(JSON.parse(read('project.config.json')))
  }
  for (const project of configs) {
    assert.equal(project.compileType, 'miniprogram')
    assert.equal(project.miniprogramRoot, './')
  }
})

test('项目入口、页面文件、导航目标和事件绑定匹配', () => {
  const { pages } = JSON.parse(read('app.json'))
  assert.equal(pages[0], 'pages/home/index')
  assert.ok(read(pages[0] + '.wxml').includes('url="/pages/camera/index"'))
  assert.ok(pages.includes('pages/camera/index'))
  new vm.Script(read('app.js'))
  for (const name of pages) {
    JSON.parse(read(name + '.json'))
    read(name + '.wxss')
    let page
    vm.runInNewContext(read(name + '.js'), { Page: definition => { page = definition } })
    for (const [, handler] of read(name + '.wxml').matchAll(/bind\w+="(\w+)"/g)) {
      assert.equal(typeof page[handler], 'function', handler)
    }
  }
})

test('手动请求授权，拒绝后开启设置仍需用户主动重试', () => {
  const { page, data, authorizations, listeners } = setup()
  assert.equal(authorizations.length, 0)
  assert.equal(data.mounted, false)
  page.openCamera()
  page.openCamera()
  assert.equal(authorizations.length, 1)
  assert.equal(authorizations[0].scope, 'scope.camera')
  authorizations[0].fail()
  assert.equal(data.phase, 'denied')
  page.settingsChanged({ detail: { authSetting: { 'scope.camera': true } } })
  assert.equal(data.phase, 'idle')
  assert.equal(data.mounted, false)
  page.openCamera()
  authorizations[1].success()
  assert.equal(data.mounted, true)
  assert.equal(listeners.length, 0)
})

test('离开后旧授权不能打开摄像头或覆盖新请求', () => {
  const { page, data, authorizations } = setup()
  page.openCamera()
  page.onHide()
  page.openCamera()
  authorizations[0].success()
  authorizations[0].fail()
  assert.equal(data.mounted, false)
  assert.equal(data.phase, 'authorizing')
})

test('持续取帧十分钟，仅定时提交统计，重复初始化不重复监听', () => {
  const { page, data, listeners, timers, start, tick, cameraEvent } = setup()
  start()
  page.cameraReady(cameraEvent())
  assert.equal(listeners.length, 1)
  assert.equal(timers.size, 1)
  for (let i = 0; i < 1200; i++) {
    for (let j = 0; j < 15; j++) listeners[0].frame(frame)
    assert.equal(data.count, i * 15 + 1)
    tick(500)
  }
  assert.equal(data.duration, '10:00')
  assert.equal(data.count, 18001)
  assert.equal(data.resolution, '480×640')
  page.closeCamera()
  assert.equal(listeners[0].stops, 1)
  assert.equal(timers.size, 0)
  assert.equal(data.mounted, false)
  start()
  assert.equal(data.count, 1)
  assert.equal(data.duration, '00:00')
})

test('暂停等待旧监听释放，恢复排除暂停时长和过期帧', () => {
  const { page, data, listeners, start, tick } = setup()
  start()
  tick(2000)
  page.togglePause()
  page.togglePause()
  page.switchCamera()
  assert.equal(data.phase, 'pausing')
  assert.equal(listeners[0].stops, 1)
  listeners[0].stopOptions.success()
  tick(60000)
  assert.equal(data.phase, 'paused')
  assert.equal(data.mounted, true)
  page.togglePause()
  page.togglePause()
  assert.equal(listeners.length, 2)
  listeners[0].frame(frame)
  listeners[0].startOptions.fail()
  listeners[1].frame(frame)
  tick(1000)
  assert.equal(data.count, 2)
  assert.equal(data.duration, '00:03')
})

test('切换镜头等旧监听停止，忽略旧组件的事件', () => {
  const { page, data, listeners, start, cameraEvent } = setup()
  start()
  const old = cameraEvent()
  page.switchCamera()
  page.switchCamera()
  assert.equal(data.position, 'front')
  listeners[0].stopOptions.success()
  assert.equal(data.position, 'back')
  assert.equal(data.resolution, '—')
  page.cameraReady(old)
  page.cameraStopped(old)
  page.cameraError(old)
  assert.equal(listeners.length, 1)
  page.cameraReady(cameraEvent())
  listeners[0].frame(frame)
  listeners[1].frame({ width: 640, height: 480 })
  assert.equal(data.count, 2)
  assert.equal(data.resolution, '640×480')
})

test('暂停时切换镜头不自动取帧', () => {
  const { page, data, listeners, start, cameraEvent } = setup()
  start()
  page.togglePause()
  listeners[0].stopOptions.success()
  page.switchCamera()
  page.cameraReady(cameraEvent())
  assert.equal(data.phase, 'paused')
  assert.equal(listeners.length, 1)
  page.togglePause()
  assert.equal(listeners.length, 2)
})

test('切换时退后台，迟到的停止回调不能重开相机', () => {
  const { page, data, listeners, timers, start } = setup()
  start()
  page.switchCamera()
  page.onHide()
  listeners[0].stopOptions.success()
  assert.equal(data.phase, 'idle')
  assert.equal(data.mounted, false)
  assert.equal(timers.size, 0)
})

for (const method of ['onHide', 'onUnload', 'cameraError', 'cameraStopped']) {
  test(method + ' 释放资源且不再计数', () => {
    const { page, data, start, cameraEvent, timers, listeners, tick } = setup()
    start()
    page[method](cameraEvent())
    if (method !== 'onUnload') assert.equal(data.mounted, false)
    page.onUnload()
    listeners[0].frame(frame)
    tick(5000)
    assert.equal(data.count, 1)
    assert.equal(timers.size, 0)
    assert.equal(listeners[0].stops, 1)
  })
}

test('设备不支持帧监听时卸载相机', () => {
  const { page, data, authorizations, context, cameraEvent, timers } = setup()
  delete context.onCameraFrame
  page.openCamera()
  authorizations[0].success()
  page.cameraReady(cameraEvent())
  assert.equal(data.phase, 'error')
  assert.equal(data.mounted, false)
  assert.equal(timers.size, 0)
})

test('监听启动和停止失败均可重试', () => {
  const { page, data, start, listeners, timers } = setup()
  start()
  listeners[0].startOptions.fail()
  assert.equal(data.phase, 'error')
  start()
  page.togglePause()
  listeners[1].stopOptions.fail()
  assert.equal(data.phase, 'error')
  assert.equal(timers.size, 0)
  start()
  assert.equal(data.phase, 'running')
})

test('初始化或连续取帧超时自动关闭', () => {
  const { page, data, authorizations, tick, start, timers } = setup()
  page.openCamera()
  authorizations[0].success()
  tick(10000)
  assert.equal(data.phase, 'error')
  start()
  tick(10000)
  assert.equal(data.phase, 'error')
  assert.equal(data.mounted, false)
  assert.equal(timers.size, 0)
})
