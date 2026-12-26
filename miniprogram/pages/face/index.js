// Keep frames out of setData, storage and logs. Encode only the next requested frame.
function jpeg(session, { width, height, data }) {
  if (!width || !height || !data || data.byteLength !== width * height * 4 ||
      Math.max(width, height) > 1280 || Math.min(width, height) < 100) {
    throw new Error('画面尺寸不合适，请更换镜头。')
  }
  if (!session.canvas || session.canvas.width !== width || session.canvas.height !== height) {
    session.canvas = wx.createOffscreenCanvas({ type: '2d', width, height })
    session.ctx = session.canvas.getContext('2d')
    session.pixels = session.ctx.createImageData(width, height)
  }
  session.pixels.data.set(new Uint8ClampedArray(data))
  session.ctx.putImageData(session.pixels, 0, 0)
  const image = session.canvas.toDataURL('image/jpeg', 0.8)
  if (!image.startsWith('data:image/jpeg;base64,') || image.length > 510000) {
    throw new Error('无法压缩画面，请更换镜头或手动签到。')
  }
  return image
}

Page({
  data: {
    title: '正在加载…', subtitle: '', ready: false, enroll: false, replace: false,
    cameraId: 0, position: 'front', mounted: false, starting: false, streaming: false,
    saving: false, consent: false, denied: false, result: '', message: '正在核对资料…', tone: '',
    batch: false, batchSaved: 0, batchIndex: 0, batchTotal: 0
  },

  async onLoad(options) {
    const api = getApp().api
    const enroll = !!options.course
    this.setData({ enroll })
    wx.setNavigationBarTitle({ title: enroll ? '人脸录入' : '连续刷脸签到' })
    try {
      if (!api.local) throw new Error('当前仅开放电脑本机联调。')
      if (enroll) {
        this.path = '/classes/' + Number(options.course)
        const course = await api.request(this.path)
        if (options.batch === '1') {
          if (course.active) throw new Error('正在签到，请返回班级核对。')
          this.queue = course.roster.filter(s => !s.enrolled).map(({ number, name }) => ({ number, name }))
          if (!this.queue.length) throw new Error('全班已录入，请返回班级名单。')
          this.setData({ batch: true, batchTotal: this.queue.length, subtitle: course.subject + ' · ' + course.title })
          wx.setNavigationBarTitle({ title: '批量录入人脸' })
          return this.nextPerson()
        }
        const row = course.roster.find(s => s.number === options.number)
        if (!row || course.active) throw new Error('名单已变化或正在签到，请返回班级核对。')
        this.student = { name: row.name, number: row.number }
        this.setData({ ready: true, title: row.name + ' · ' + row.number,
          subtitle: course.subject + ' · ' + course.title, replace: !!row.enrolled,
          message: row.enrolled ? '重新录入将替换原模板，请核对学生。' : '请核对学生姓名和学号，每次只让一人入镜。' })
      } else {
        this.path = '/rounds/' + Number(options.round)
        const round = await api.request(this.path)
        if (round.ended != null || !round.canScan) throw new Error('本场已结束或尚无模板，请返回签到详情。')
        this.setData({ ready: true, title: round.subject + ' · ' + round.title,
          subtitle: '第 ' + round.id + ' 场 · 连续刷脸签到', message: '4 秒内连续两次识别同一人后自动签到。' })
      }
    } catch (err) {
      this.setData({ title: '暂时无法开启', message: err.message, tone: 'hint' })
    }
  },

  nextPerson() {
    if (!this.queue || this.session || this.data.saving) return
    const index = this.data.batchIndex
    if (index >= this.queue.length) return this.back()
    this.student = this.queue[index]
    this.setData({ batchIndex: index + 1, title: this.student.name + ' · ' + this.student.number,
      ready: true, denied: false, consent: false, result: '', tone: '',
      message: '请核对姓名和学号，每次只让一人入镜。' })
  },

  consentChanged(event) {
    this.setData({ consent: event.detail.value.includes('yes') })
  },

  switchCamera() {
    if (!this.session) this.setData({ position: this.data.position === 'front' ? 'back' : 'front' })
  },

  start() {
    if (this.session || !this.data.ready || !this.data.consent) return
    const s = this.session = { seq: 0, next: 0 }
    this.setData({ starting: true, denied: false, message: '等待相机授权…', result: '', tone: '' })
    wx.authorize({
      scope: 'scope.camera',
      success: async () => {
        if (this.session !== s) return
        try {
          if (!this.data.enroll) {
            const response = await getApp().api.request(this.path + '/scan', {})
            s.scan = response.scan
            if (this.session !== s) return this.stopScan(s)
          }
          s.last = Date.now()
          s.timer = setInterval(() => {
            if (this.session === s && Date.now() - s.last >= 10000) {
              this.finish('相机无响应，请检查设备后重新开启。', 'hint')
            }
          }, 1000)
          this.setData({ cameraId: this.data.cameraId + 1, mounted: true, starting: false,
            message: '正在等待画面…' })
        } catch (err) {
          if (this.session === s) this.finish(err.message, 'hint')
        }
      },
      fail: () => {
        if (this.session !== s) return
        this.setData({ denied: true })
        this.finish('未获得相机权限，请检查设置后重试。', 'hint')
      }
    })
  },

  current(event) {
    return this.session && this.data.mounted && Number(event.currentTarget.dataset.id) === this.data.cameraId
  },

  interrupted(event) {
    if (this.current(event)) this.finish('相机已中断，请检查设备后重试。', 'hint')
  },

  cameraReady(event) {
    if (!this.current(event) || this.session.listener) return
    const s = this.session
    const fail = () => {
      if (this.session === s) this.finish('当前环境无法连续取帧，请检查相机或返回手动签到。', 'hint')
    }
    try {
      s.listener = wx.createCameraContext().onCameraFrame(frame => this.frame(s, frame))
      s.listener.start({ fail })
    } catch { fail() }
  },

  capture() {
    if (!this.session || !this.data.enroll || !this.data.streaming || this.data.saving) return
    this.session.capture = true
    this.setData({ saving: true, message: '正在录入…', tone: '' })
  },

  async frame(s, frame) {
    if (this.session !== s) return
    s.last = Date.now()
    if (!this.data.streaming) this.setData({ streaming: true, message: '请正对镜头，保持脸部完整、居中。' })
    const enroll = this.data.enroll
    if (s.busy || (enroll ? !s.capture : s.last < s.next)) return
    s.capture = false
    s.busy = true
    s.next = s.last + 650
    try {
      const image = jpeg(s, frame)
      const body = enroll ? { ...this.student, consent: true, image } : { scan: s.scan, seq: ++s.seq, image }
      if (this.data.batch) body.missingOnly = true
      const response = await getApp().api.request(this.path + (enroll ? '/face' : '/match'), body)
      if (this.session !== s) return
      if (enroll) {
        this.finish('已保存加密模板，可返回名单。', 'ok')
        if (this.data.batch) this.setData({ batchSaved: this.data.batchSaved + 1, message: '已保存，可继续下一人或返回名单。' })
        this.setData({ result: '录入成功', ready: false })
        return
      }
      if (!['pending', 'signed', 'already'].includes(response.status) || !response.name || !response.number) {
        throw new Error('识别结果异常，请返回核对签到记录。')
      }
      s.unmatched = false
      const pending = response.status === 'pending'
      this.setData({ result: response.name + ' · ' + response.number, tone: pending ? '' : 'ok',
        message: pending ? '正在确认，请保持稳定' : response.status === 'already' ? '已签到' : '签到成功' })
      if (response.status === 'signed') s.next = Date.now() + 1300
    } catch (err) {
      if (this.session !== s) return
      if (err.status === 422) {
        // The local API uses 422 for both frame quality and an uncertain identity.
        // Keep the latter hint between people until a match or a new scan.
        if (!enroll && err.message.startsWith('没有明确匹配')) s.unmatched = true
        const message = s.unmatched ? '未录入人脸信息' : err.message
        this.setData({ tone: 'hint', message, result: '', saving: false })
      } else {
        this.finish(err instanceof TypeError ? '当前环境不支持画面编码，请检查微信版本。' : err.message, 'hint')
      }
    } finally {
      s.busy = false
    }
  },

  stopScan(s) {
    if (s.scan) getApp().api.request(this.path + '/stop', { scan: s.scan }).catch(() => {})
  },

  finish(message, tone = '') {
    const s = this.session
    if (!s) return
    this.session = null
    clearInterval(s.timer)
    if (s.listener) {
      try { s.listener.stop({}) } catch { /* unmount below */ }
    }
    this.stopScan(s)
    s.canvas = s.ctx = s.pixels = null
    this.setData({ mounted: false, starting: false, streaming: false, consent: false,
      saving: false, result: '', message, tone })
  },

  closeCamera() {
    this.finish(this.data.enroll ? '摄像头已关闭。' : '摄像头已关闭，本场签到仍继续。')
  },

  back() { wx.navigateBack() },
  onHide() { this.finish('离开页面后已关闭摄像头，请重新开启。') },
  onUnload() { this.finish('摄像头已关闭。') }
})
