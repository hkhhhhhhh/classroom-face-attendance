const labels = { leave: '请假代签', absent: '未签到', manual: '手动签到', face: '刷脸签到' }

Page({
  data: { courses: [], selected: 0, from: '', to: '', report: null, error: '', busy: true,
    query: '', rows: [], student: null, records: [] },

  async onLoad() {
    this.version = 0
    try {
      const { classes } = await getApp().api.request('/classes')
      this.setData({ courses: classes.map(c => ({ id: c.id, label: c.subject + ' · ' + c.title })) })
      await this.refresh()
    } catch (error) {
      this.setData({ busy: false, error: error.message })
    }
  },

  onShow() {
    if (this.returning) {
      this.returning = false
      return this.refresh()
    }
  },

  onPullDownRefresh() {
    const task = this.data.courses.length ? this.refresh() : this.onLoad()
    task.finally(() => wx.stopPullDownRefresh())
  },

  choose(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ [key]: key === 'selected' ? Number(e.detail.value) : e.detail.value })
    return this.refresh()
  },

  reset() {
    this.setData({ from: '', to: '', query: '' })
    return this.refresh()
  },

  async refresh() {
    const ticket = ++this.version
    const { courses, selected, from, to } = this.data
    this.setData({ busy: true, report: null, error: '', rows: [], student: null, records: [] })
    try {
      if (!courses.length) return
      if (from && to && from > to) throw new Error('开始日期不能晚于结束日期。')
      this.base = '/classes/' + courses[selected].id
      this.period = '?from=' + from + '&to=' + to
      const { students, ...report } = await getApp().api.request(this.base + '/summary' + this.period)
      if (ticket !== this.version) return
      this.students = students.map(s => ({ ...s, key: s.number + ':' + s.name }))
      this.setData({ report })
      this.search()
    } catch (error) {
      if (ticket === this.version) this.setData({ error: error.message })
    } finally {
      if (ticket === this.version) this.setData({ busy: false })
    }
  },

  search(e) {
    const query = e ? e.detail.value : this.data.query
    const q = query.trim().toLowerCase()
    const rows = this.students.filter(s => (s.name + ' ' + s.number).toLowerCase().includes(q))
    this.setData({ query, rows: rows.slice(0, 100), found: rows.length })
    this.filtered = rows
  },

  more() {
    this.setData({ rows: this.filtered.slice(0, this.data.rows.length + 100) })
  },

  async personal(e) {
    if (this.data.busy) return
    const ticket = ++this.version
    const student = this.data.rows[e.currentTarget.dataset.index]
    const { name, number } = student
    this.setData({ student, records: [], busy: true, error: '' })
    wx.pageScrollTo({ scrollTop: 0, duration: 0 })
    try {
      const data = await getApp().api.request(this.base + '/student' + this.period, { name, number })
      if (ticket === this.version) {
        this.setData({ records: data.records.map(r => ({ ...r, label: labels[r.method] })) })
      }
    } catch (error) {
      if (ticket === this.version) this.setData({ error: error.message })
    } finally {
      if (ticket === this.version) this.setData({ busy: false })
    }
  },

  closePerson() {
    this.version++
    this.setData({ student: null, records: [], busy: false, error: '' })
  },

  openRound(e) {
    this.returning = true
    wx.navigateTo({ url: '/pages/round/index?id=' + e.currentTarget.dataset.id })
  }
})
