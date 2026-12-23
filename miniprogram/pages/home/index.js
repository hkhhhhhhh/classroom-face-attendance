Page({
  data: {
    username: '', enabled: false, local: false, register: false, busy: false, error: '', connection: '检查连接',
    tabs: ['首页', '班级', '报表'], tab: 0, dashboard: null, classes: [], rounds: [],
    query: '', date: '', results: [], classQuery: '', visibleClasses: []
  },

  onLoad(options) {
    this.credentials = {}
    const api = getApp().api
    this.setData({ enabled: api.enabled, local: api.local,
      error: options.expired ? '登录已过期，请重新登录。' : '' })
  },

  onShow() {
    if (getApp().api.username()) this.refresh()
  },

  async checkConnection() {
    if (!this.data.local || this.data.busy) return
    this.setData({ connection: '检查中…', error: '' })
    try {
      const result = await getApp().api.request('/health', undefined, false)
      if (result.service !== 'attendance-mobile-v1') throw new Error('请核对本机服务端口。')
      this.setData({ connection: '已连接' })
    } catch (error) {
      this.setData({ connection: '重试连接', error: error.message })
    }
  },

  onPullDownRefresh() {
    this.refresh().finally(() => wx.stopPullDownRefresh())
  },

  switchMode() {
    if (this.data.busy) return
    delete this.credentials.confirm
    this.setData({ register: !this.data.register, error: '' })
  },

  accountInput(event) {
    this.credentials[event.currentTarget.dataset.field] = event.detail.value
  },

  async submitAccount() {
    if (this.data.busy || !this.data.enabled) return
    const { username = '', password, confirm } = this.credentials
    if (!username.trim() || !password) return this.setData({ error: '请填写用户名和密码。' })
    if (this.data.register && password !== confirm) return this.setData({ error: '两次输入的密码不一致。' })
    this.setData({ busy: true, error: '' })
    try {
      await getApp().api.login(this.data.register, username.trim(), password)
      this.credentials = {}
      await this.refresh()
    } catch (err) {
      this.setData({ busy: false, error: err.message })
    }
  },

  async logout() {
    if (this.data.busy) return
    this.setData({ busy: true })
    try {
      await getApp().api.logout()
    } catch {
      wx.showToast({ title: '本机已退出，服务端注销未确认', icon: 'none' })
    }
    wx.reLaunch({ url: '/pages/home/index' })
  },

  switchTab(event) {
    if (this.data.busy) return
    this.setData({ tab: Number(event.currentTarget.dataset.tab), query: '', date: '', classQuery: '' })
    this.refresh()
  },

  findClass(event) {
    const classQuery = event ? event.detail.value : this.data.classQuery
    const keyword = classQuery.trim().toLowerCase()
    const visibleClasses = this.data.classes.filter(c =>
      (c.subject + ' ' + c.title).toLowerCase().includes(keyword))
    this.setData({ classQuery, visibleClasses })
  },

  async refresh() {
    const api = getApp().api
    if (!api.username()) return
    const tab = this.data.tab
    const version = this.version = (this.version || 0) + 1
    this.setData({ username: api.username(), busy: true, error: '' })
    try {
      const data = await api.request(['/dashboard', '/classes', '/rounds'][tab])
      if (this.version !== version) return
      if (tab === 0) this.setData({ dashboard: data })
      if (tab === 1) {
        this.setData({ classes: data.classes })
        this.findClass()
      }
      if (tab === 2) {
        this.setData({ rounds: data.rounds.map(row => ({
          ...row, stamp: this.stamp(row.started), percent: Math.round(row.present * 100 / row.total)
        })) })
        this.filter()
      }
    } catch (err) {
      if (this.version === version) this.setData({ error: err.message })
    } finally {
      if (this.version === version) this.setData({ busy: false })
    }
  },

  stamp(seconds) {
    const d = new Date(seconds * 1000)
    const pad = n => (n < 10 ? '0' : '') + n
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
  },

  filter(event) {
    if (event) this.setData({ [event.currentTarget.dataset.key]: event.detail.value || '' })
    const { rounds, date, query } = this.data
    const keyword = query.trim().toLowerCase()
    this.setData({ results: rounds.filter(r => r.stamp.startsWith(date) &&
      (r.subject + ' ' + r.title).toLowerCase().includes(keyword)) })
  }
})
