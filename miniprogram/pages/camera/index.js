const labels = {
  idle: '未开启', authorizing: '等待授权', starting: '启动中', running: '取帧中',
  pausing: '暂停中', paused: '已暂停', switching: '切换中', error: '已中断', denied: '未授权'
}
const initialMessage = '开启后将请求相机权限，用于预览和连续取帧。请对准物品测试。'
const pausedMessage = '仅保留预览，取帧次数和时长已暂停。'
const timeout = 10000

function stats(session) {
  const elapsed = session.elapsed + (session.since == null ? 0 : Date.now() - session.since)
  const seconds = Math.floor(elapsed / 1000)
  const pad = n => (n < 10 ? '0' : '') + n
  return {
    count: session.count,
    duration: pad(Math.floor(seconds / 60)) + ':' + pad(seconds % 60),
    resolution: session.resolution
  }
}

Page({
  data: {
    phase: 'idle', status: labels.idle, message: initialMessage,
    mounted: false, position: 'front', cameraId: 0,
    count: 0, duration: '00:00', resolution: '—'
  },

  setPhase(phase, message, extra, done) {
    this.setData({ phase, status: labels[phase], message, ...extra }, done)
  },

  openCamera() {
    if (this.session) return
    const session = { elapsed: 0, count: 0, resolution: '—' }
    this.session = session
    this.setPhase('authorizing', '允许相机权限后开始本机预览。')
    wx.authorize({
      scope: 'scope.camera',
      success: () => {
        if (this.session === session) this.mountCamera(this.data.position)
      },
      fail: () => {
        if (this.session === session) {
          this.finish('denied', '未获得相机权限。可在设置中允许后重试，或返回首页。')
        }
      }
    })
  },

  settingsChanged(event) {
    if (this.data.phase === 'denied' && event.detail.authSetting &&
        event.detail.authSetting['scope.camera']) {
      this.setPhase('idle', '相机权限已开启，点击下方按钮开始测试。')
    }
  },

  mountCamera(position) {
    const session = this.session
    session.ready = false
    session.resolution = '—'
    session.lastActivity = Date.now()
    if (session.timer == null) {
      // 只定时刷新统计，帧数据不进入页面状态。
      session.timer = setInterval(() => {
        if (this.session !== session || this.data.phase === 'paused') return
        if (Date.now() - session.lastActivity >= timeout) {
          this.finish('error', '相机响应超时，请检查设备占用和相机权限后重试。')
        } else if (this.data.phase === 'running') {
          this.setData(stats(session))
        }
      }, 500)
    }
    this.setPhase('starting', '正在启动镜头，请稍候。', {
      mounted: true, cameraId: this.data.cameraId + 1, position, ...stats(session)
    })
  },

  isCurrentCamera(event) {
    return this.session && this.data.mounted &&
      Number(event.currentTarget.dataset.id) === this.data.cameraId
  },

  cameraReady(event) {
    if (!this.isCurrentCamera(event) || this.session.ready) return
    this.session.ready = true
    if (this.session.paused) this.setPhase('paused', pausedMessage)
    else this.startFrames()
  },

  cameraStopped(event) {
    if (this.isCurrentCamera(event)) this.finish('error', '相机已被系统中断，请重新开启。')
  },

  cameraError(event) {
    if (this.isCurrentCamera(event)) {
      this.finish('error', '无法打开镜头，请检查系统相机权限和设备占用。')
    }
  },

  startFrames() {
    const session = this.session
    session.lastActivity = Date.now()
    this.setPhase('starting', '等待第一帧画面。')
    try {
      const context = wx.createCameraContext()
      if (!context.onCameraFrame) {
        this.finish('error', '当前环境不支持连续取帧，请更新微信后在真机测试。')
        return
      }
      const listener = context.onCameraFrame(({ width, height }) => {
        if (this.session !== session || session.listener !== listener) return
        session.lastActivity = Date.now()
        session.count++
        session.resolution = width + '×' + height
        if (session.since == null) {
          session.since = session.lastActivity
          this.setPhase('running', '切换镜头会累计次数和时长，重新开启会清零。', stats(session))
        }
      })
      session.listener = listener
      listener.start({
        fail: () => {
          if (this.session === session && session.listener === listener) {
            this.finish('error', '取帧启动失败，请在真机上重试。')
          }
        }
      })
    } catch {
      this.finish('error', '当前设备无法启动取帧，请检查微信版本或换用真机。')
    }
  },

  stopFrames(phase, done) {
    const session = this.session
    const listener = session.listener
    // 先使旧回调失效，等原生停止完成后才允许恢复或创建新镜头。
    session.listener = null
    session.lastActivity = Date.now()
    if (session.since != null) {
      session.elapsed += session.lastActivity - session.since
      session.since = null
    }
    this.setPhase(phase, '正在停止取帧。', stats(session))
    if (!listener) return done()
    const current = () => this.session === session && this.data.phase === phase
    const fail = () => {
      if (current()) this.finish('error', '停止取帧失败，已关闭预览，请重新开启。')
    }
    try {
      listener.stop({ success: () => { if (current()) done() }, fail })
    } catch {
      fail()
    }
  },

  togglePause() {
    if (this.data.phase === 'running') {
      this.stopFrames('pausing', () => {
        this.session.paused = true
        this.setPhase('paused', pausedMessage)
      })
    } else if (this.data.phase === 'paused') {
      this.session.paused = false
      this.startFrames()
    }
  },

  switchCamera() {
    if (!['running', 'paused'].includes(this.data.phase)) return
    const session = this.session
    const position = this.data.position === 'front' ? 'back' : 'front'
    this.stopFrames('switching', () => {
      this.setData({ mounted: false }, () => {
        if (this.session === session) this.mountCamera(position)
      })
    })
  },

  finish(phase, message) {
    const session = this.session
    if (!session) return
    this.session = null
    clearInterval(session.timer)
    if (session.listener) {
      try {
        session.listener.stop({})
      } catch {
        // 即使原生监听已中断，仍须卸载相机组件。
      }
    }
    if (phase) this.setPhase(phase, message, { mounted: false, ...stats(session) })
  },

  closeCamera() {
    this.finish('idle', '摄像头已关闭。再次开启将重新计数。')
  },

  onHide() {
    this.finish('idle', '离开页面后已关闭摄像头。请手动重新开启。')
  },

  onUnload() {
    this.finish()
  }
})
