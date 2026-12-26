function validId(id) {
  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647
}

Page({
  data: { course: null, mode: 'detail', busy: false, starting: false, original: '', error: '', timed: false,
    students: [], enrolled: 0, progress: 0, query: '', missing: false, draft: '', importHint: '' },

  onLoad(options) {
    this.fields = {}
    if (options.mode === 'create' && options.id === undefined) {
      this.setData({ mode: 'create' })
      if (validId(Number(options.copy))) return this.copyRoster(Number(options.copy))
      return
    }
    const id = Number(options.id)
    if (!validId(id)) {
      this.setData({ mode: 'invalid', error: '班级编号无效，请返回班级列表重新选择。' })
      return
    }
    this.courseId = id
    if (options.saved === '1') this.saved = getApp().api.takeCreatedCourse(id)
  },

  onShow() {
    this.hidden = false
    if (this.saved) {
      this.showCourse(this.saved)
      this.saved = null
      return
    }
    if (this.data.mode === 'detail') return this.load()
  },

  onHide() {
    this.hidden = true
  },

  onUnload() {
    this.disposed = true
  },

  async load() {
    if (this.data.busy || this.disposed || this.data.mode !== 'detail' || !this.courseId) return
    this.setData({ busy: true, error: '' })
    try {
      const course = await getApp().api.request('/classes/' + this.courseId)
      if (!this.disposed) this.showCourse(course)
    } catch (error) {
      if (!this.disposed) this.setData({ error: error.message, busy: false })
    }
  },

  showCourse(course) {
    const { roster, ...summary } = course
    this.roster = roster
    this.fields = {}
    this.minutes = ''
    // Only send the visible rows to the renderer. Build the edit text on demand.
    const enrolled = roster.filter(r => r.enrolled).length
    this.setData({ course: { ...summary, size: roster.length }, mode: 'detail',
      original: '', draft: '', importHint: '', busy: false, timed: false, error: '',
      enrolled, progress: Math.floor(100 * enrolled / roster.length),
      students: this.filtered(this.data.query, this.data.missing) })
  },

  async copyRoster(id) {
    this.setData({ busy: true })
    try {
      const course = await getApp().api.request('/classes/' + id)
      if (this.disposed) return
      const roster = course.roster.map(r => r.number + ' ' + r.name).join('\n')
      this.fields = { roster, subject: course.subject }
      this.setData({ draft: roster, copySubject: course.subject,
        importHint: '仅复制学号和姓名，请填写新班级名。人脸模板和考勤记录不会复制。' })
    } catch (error) {
      if (!this.disposed) this.setData({ error: error.message })
    } finally {
      if (!this.disposed) this.setData({ busy: false })
    }
  },

  manage() {
    if (this.data.busy || this.data.mode !== 'detail') return
    const { course } = this.data
    wx.showActionSheet({
      itemList: course.active ? ['复制名单到新班'] : ['复制名单到新班', '修改课程与班级名'],
      success: ({ tapIndex }) => {
        if (tapIndex === 0) return wx.navigateTo({ url: '/pages/course/index?mode=create&copy=' + course.id })
        if (tapIndex !== 1 || course.active) return
        this.fields = { subject: course.subject, title: course.title }
        this.setData({ mode: 'rename', error: '' })
      }
    })
  },

  async rename() {
    if (this.data.busy || this.data.mode !== 'rename') return
    const { id, subject, title } = this.data.course
    this.setData({ busy: true, error: '' })
    try {
      const updated = await getApp().api.request('/classes/' + id + '/rename',
        { ...this.fields, previous: { id, subject, title } })
      if (this.disposed) return
      this.setData({ mode: 'detail', busy: false, course: { ...this.data.course, ...updated } })
      await this.load()
    } catch (error) {
      if (!this.disposed) this.setData({ busy: false, error: error.message })
    }
  },

  importExcel() {
    if (this.data.busy || this.confirming) return
    const fail = err => {
      if (!this.disposed) this.setData({ busy: false, error: /cancel/.test(err.errMsg || '') ? '' :
        '无法选择或读取文件，可从 Excel 复制两列粘贴，或用同账号联调网页导入。' })
    }
    if (!wx.chooseMessageFile) return fail({})
    this.setData({ busy: true, error: '' })
    wx.chooseMessageFile({
      count: 1, type: 'file', extension: ['xlsx'], fail,
      success: ({ tempFiles }) => {
        const file = tempFiles[0]
        if (!file || this.disposed) return fail({})
        if (file.size > 350 * 1024) return this.setData({ busy: false, error: '文件不能超过 350 KB。' })
        wx.getFileSystemManager().readFile({ filePath: file.path, encoding: 'base64', fail,
          success: result => this.previewExcel(result.data) })
      }
    })
  },

  async previewExcel(file) {
    try {
      const data = await getApp().api.request('/classes/preview', { file })
      if (this.disposed) return
      const apply = () => {
        this.fields.roster = data.roster
        this.setData({ draft: data.roster, importHint: '已读入 ' + data.size + ' 人，请核对后保存。' })
      }
      if (!(this.fields.roster || '').trim()) return apply()
      this.confirming = true
      wx.showModal({ title: '替换编辑框中的名单？', content: '已读入 ' + data.size + ' 人。核对并保存后才会更新班级。',
        success: r => { if (r.confirm && !this.disposed) apply() },
        complete: () => { this.confirming = false } })
    } catch (error) {
      if (!this.disposed) this.setData({ error: error.message })
    } finally {
      if (!this.disposed) this.setData({ busy: false })
    }
  },

  batch() {
    if (this.data.busy || this.data.course.active || this.data.enrolled === this.data.course.size) return
    wx.navigateTo({ url: '/pages/face/index?course=' + this.courseId + '&batch=1' })
  },

  filtered(query, missing) {
    const keyword = query.trim().toLowerCase()
    return this.roster.filter(r => (!missing || !r.enrolled) &&
      (r.name.toLowerCase().includes(keyword) || r.number.toLowerCase().includes(keyword)))
  },

  filter(event) {
    const query = event.detail.value
    this.setData({ query, students: this.filtered(query, this.data.missing) })
  },

  toggleMissing() {
    const missing = !this.data.missing
    this.setData({ missing, students: this.filtered(this.data.query, missing) })
  },

  manageFace(event) {
    if (this.data.busy || this.data.mode !== 'detail' || !this.data.course || this.data.course.active) return
    const student = this.data.students[event.currentTarget.dataset.index]
    if (!student) return
    const open = () => wx.navigateTo({
      url: '/pages/face/index?course=' + this.courseId + '&number=' + encodeURIComponent(student.number)
    })
    if (!student.enrolled) return open()
    wx.showActionSheet({
      alertText: student.name + ' · ' + student.number, itemList: ['重新录入', '移除人脸模板'],
      success: ({ tapIndex }) => {
        if (tapIndex === 0) return open()
        if (tapIndex === 1) wx.showModal({
          title: '移除人脸模板？', confirmText: '移除', confirmColor: '#a03d24',
          content: student.name + '（' + student.number + '）移除后仍可手动签到，历史记录不变。',
          success: result => { if (result.confirm) this.removeFace(student) }
        })
      }
    })
  },

  async removeFace({ name, number }) {
    if (this.data.busy) return
    this.setData({ busy: true })
    try {
      await getApp().api.request('/classes/' + this.courseId + '/face', { name, number, remove: true })
      if (this.disposed) return
      this.setData({ busy: false })
      await this.load()
      if (!this.disposed) wx.showToast({ title: '模板已移除' })
    } catch (error) {
      if (this.disposed) return
      this.setData({ busy: false, error: error.message })
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  edit() {
    if (this.data.busy || this.data.mode !== 'detail' || !this.data.course || this.data.course.active) return
    const original = this.roster.map(r => r.number + ' ' + r.name).join('\n')
    this.fields = { roster: original }
    this.setData({ mode: 'edit', original, draft: original, importHint: '', error: '' })
  },

  cancel() {
    if (this.data.busy || this.confirming) return
    if (!['edit', 'rename'].includes(this.data.mode)) return wx.navigateBack()
    this.fields = {}
    this.setData({ mode: 'detail', original: '', error: '' })
    return this.load()
  },

  toggleTimer(event) {
    this.minutes = ''
    this.setData({ timed: event.detail.value })
  },

  fieldInput(event) {
    this.fields[event.currentTarget.dataset.field] = event.detail.value
  },

  timeInput(event) {
    this.minutes = event.detail.value
  },

  save() {
    if (this.data.busy || this.confirming || this.disposed) return
    const values = { ...this.fields }
    if (this.data.mode === 'create') return this.persist(values)
    if (this.data.mode !== 'edit') return
    this.confirming = true
    wx.showModal({
      title: '保存整份名单？',
      content: '删除学生或修改姓名会移除对应的人脸模板。历史签到名单不变。',
      confirmText: '保存名单',
      success: result => {
        if (result.confirm && !this.disposed) {
          this.persist({ course: this.courseId, roster: values.roster, previous: this.data.original })
        }
      },
      complete: () => { this.confirming = false }
    })
  },

  async persist(body) {
    const api = getApp().api
    const creating = this.data.mode === 'create'
    this.setData({ busy: true, error: '' })
    try {
      const { course, detail } = await api.request('/classes', body)
      if (this.disposed) return
      if (!validId(course) || (!creating && course !== this.courseId)) {
        throw new Error('未收到正确的班级编号，请返回班级列表核对。')
      }
      this.courseId = course
      const saved = detail && detail.id === course && Array.isArray(detail.roster) ? detail : null
      if (creating) {
        // Replace the creation route so returning or reloading cannot recreate the form.
        if (saved) api.rememberCreatedCourse(saved)
        wx.redirectTo({
          url: '/pages/course/index?id=' + course + '&saved=1',
          fail: () => {
            if (saved) api.takeCreatedCourse(course)
            if (this.disposed) return
            this.setData({ mode: 'detail', busy: false, error: '名单已保存，请重新加载班级。' })
          }
        })
      } else if (saved) {
        this.showCourse(saved)
      } else {
        // Older local servers return just the course ID.
        this.setData({ mode: 'detail', busy: false })
        await this.load()
      }
    } catch (error) {
      if (!this.disposed) this.setData({ busy: false, error: error.message })
    }
  },

  async start() {
    if (this.data.busy || this.disposed || this.data.mode !== 'detail' || !this.courseId) return
    if (this.data.course && this.data.course.active) return this.openRound(this.data.course.active)
    const minutes = this.data.timed ? Number(this.minutes) : 0
    if (this.data.timed && (!Number.isInteger(minutes) || minutes < 1 || minutes > 720)) {
      return this.setData({ error: '请填写 1 至 720 的整数分钟数。' })
    }
    if (!this.data.course) return
    this.setData({ busy: true, error: '', starting: true })
    try {
      const { id } = await getApp().api.request('/rounds', { course: this.courseId, minutes })
      if (this.disposed) return
      if (!validId(id)) throw new Error('场次编号无效，请刷新班级核对。')
      this.setData({ 'course.active': id, starting: false, busy: !this.hidden })
      if (!this.hidden) this.openRound(id)
    } catch (error) {
      if (this.disposed) return
      this.setData({ busy: false, starting: false, error: error.message })
      // A prior POST may have succeeded even when its response was lost.
      if (error.status === 409) await this.load()
    }
  },

  openRound(id) {
    this.setData({ busy: true, error: '' })
    wx.navigateTo({
      url: '/pages/round/index?id=' + id,
      fail: () => {
        if (!this.disposed) this.setData({ error: '场次已创建，页面打开失败，请点“继续签到”。' })
      },
      complete: () => {
        if (!this.disposed) this.setData({ busy: false })
      }
    })
  }
})
