Page({
  data: { course: null, editing: false, busy: false, original: '', error: '', timed: false,
    students: [], enrolled: 0, query: '', missing: false },

  onLoad(options) {
    this.fields = {}
    this.id = Number(options.id) || null
    this.setData({ editing: !this.id })
  },

  onShow() {
    if (this.id && !this.data.editing) this.load()
  },

  async load() {
    this.minutes = ''
    this.setData({ busy: true, error: '', timed: false })
    try {
      const course = await getApp().api.request('/classes/' + this.id)
      const original = course.roster.map(r => r.number + ' ' + r.name).join('\n')
      this.setData({ course, original, editing: false,
        enrolled: course.roster.filter(r => r.enrolled).length })
      this.filter()
    } catch (error) {
      this.setData({ error: error.message, course: null })
    } finally {
      this.setData({ busy: false })
    }
  },

  filter(event) {
    const query = event ? event.detail.value : this.data.query
    const keyword = query.trim().toLowerCase()
    const students = this.data.course.roster.filter(r => (!this.data.missing || !r.enrolled) &&
      (r.name.toLowerCase().includes(keyword) || r.number.toLowerCase().includes(keyword)))
    this.setData({ query, students })
  },

  toggleMissing() {
    this.setData({ missing: !this.data.missing })
    this.filter()
  },

  manageFace(event) {
    if (this.data.busy || this.data.course.active) return
    const student = this.data.students[event.currentTarget.dataset.index]
    const open = () => wx.navigateTo({
      url: '/pages/face/index?course=' + this.id + '&number=' + encodeURIComponent(student.number)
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
      await getApp().api.request('/classes/' + this.id + '/face', { name, number, remove: true })
      await this.load()
      wx.showToast({ title: '模板已移除' })
    } catch (error) {
      this.setData({ busy: false, error: error.message })
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  edit() {
    this.fields = { roster: this.data.original }
    this.setData({ editing: true, error: '' })
  },

  cancel() {
    if (this.data.busy) return
    if (this.id) this.load()
    else wx.navigateBack()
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
    if (this.data.busy) return
    const values = { ...this.fields }
    if (!this.id) return this.persist(values)
    wx.showModal({
      title: '保存整份名单？',
      content: '删除学生或修改姓名会移除对应的人脸模板。历史签到名单不变。',
      confirmText: '保存名单',
      success: result => {
        if (result.confirm) this.persist({ course: this.id, roster: values.roster, previous: this.data.original })
      }
    })
  },

  async persist(body) {
    this.setData({ busy: true, error: '' })
    try {
      const response = await getApp().api.request('/classes', body)
      this.id = response.course
      this.setData({ editing: false })
      await this.load()
    } catch (error) {
      this.setData({ busy: false, error: error.message })
    }
  },

  async start() {
    if (this.data.busy) return
    const minutes = this.data.timed ? Number(this.minutes) : 0
    if (this.data.timed && (!Number.isInteger(minutes) || minutes < 1 || minutes > 720)) {
      return this.setData({ error: '请填写 1 至 720 的整数分钟数。' })
    }
    this.setData({ busy: true, error: '' })
    try {
      const data = await getApp().api.request('/rounds', { course: this.id, minutes })
      this.setData({ 'course.active': data.id })
      wx.navigateTo({ url: '/pages/round/index?id=' + data.id })
    } catch (error) {
      this.setData({ error: error.message })
    } finally {
      this.setData({ busy: false })
    }
  }
})
