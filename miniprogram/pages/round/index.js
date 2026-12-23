const labels = { manual: '手动签到', leave: '请假代签', absent: '未签到', face: '刷脸签到' }

Page({
  data: {
    round: null, records: [], scopes: ['全部', '已签', '未签', '刷脸', '请假'], scope: 0, query: '',
    busy: false, error: '', remaining: '', percent: 0, leave: 0
  },

  onLoad(options) {
    this.path = '/rounds/' + Number(options.id)
  },

  onShow() {
    this.visible = true
    if (!this.saving) this.setData({ busy: false })
    this.refresh()
  },

  onHide() {
    this.visible = false
    clearInterval(this.timer)
  },

  onUnload() {
    this.onHide()
  },

  onPullDownRefresh() {
    this.refresh().finally(() => wx.stopPullDownRefresh())
  },

  async refresh() {
    if (this.fetching || this.data.busy) return
    this.fetching = true
    try {
      const round = await getApp().api.request(this.path)
      if (this.visible) this.display(round)
    } catch (error) {
      if (this.visible) {
        clearInterval(this.timer)
        this.setData({ error: error.message, remaining: '请刷新核对状态' })
      }
    } finally {
      this.fetching = false
    }
  },

  display(round) {
    clearInterval(this.timer)
    const leave = round.records.filter(r => r.method === 'leave').length
    const percent = Math.round(round.present * 100 / round.total)
    const faces = round.records.filter(r => r.method === 'face').length
    this.setData({ round, faces, leave, percent, error: '', remaining: round.stop || '手动结束' })
    this.filter()
    if (!this.visible || round.ended != null) return
    const start = Date.now()
    const tick = () => {
      const elapsed = Math.floor((Date.now() - start) / 1000)
      if (round.deadline) {
        const seconds = Math.max(0, round.deadline - round.now - elapsed)
        const minutes = Math.floor(seconds / 60)
        this.setData({ remaining: '剩余 ' + minutes + ' 分 ' + seconds % 60 + ' 秒' })
        if (!seconds) return this.refresh()
      }
      if (elapsed >= 5) this.refresh()
    }
    this.timer = setInterval(tick, 1000)
    tick()
  },

  search(event) {
    this.setData({ query: event.detail.value })
    this.filter()
  },

  selectScope(event) {
    this.setData({ scope: Number(event.currentTarget.dataset.scope) })
    this.filter()
  },

  filter() {
    const { round, query, scope } = this.data
    const q = query.trim().toLowerCase()
    const records = round.records.filter(row => {
      const absent = row.method === 'absent'
      if (scope === 1 && absent || scope === 2 && !absent) return false
      if (scope === 3 && row.method !== 'face' || scope === 4 && row.method !== 'leave') return false
      return row.name.toLowerCase().includes(q) || row.number.toLowerCase().includes(q)
    }).map(row => {
      const d = new Date(row.marked * 1000)
      const pad = n => (n < 10 ? '0' : '') + n
      const time = row.marked ? pad(d.getHours()) + ':' + pad(d.getMinutes()) : ''
      return { ...row, label: labels[row.method], time }
    })
    this.setData({ records })
  },

  choose(event) {
    if (this.data.busy) return
    const { number, name } = event.currentTarget.dataset
    const correction = this.data.round.ended != null
    const methods = ['manual', 'leave', 'absent']
    wx.showActionSheet({
      alertText: name + ' · ' + number,
      itemList: ['手动签到', '请假代签', '撤销签到'],
      success: ({ tapIndex }) => {
        const body = { number, method: methods[tapIndex] }
        if (!correction) return this.change('/mark', body)
        wx.showModal({
          title: '更正为' + labels[body.method],
          editable: true, placeholderText: '填写更正理由，最多 100 字',
          success: result => {
            if (result.confirm) this.change('/correct', { ...body, note: result.content || '' })
          }
        })
      }
    })
  },

  end() {
    wx.showModal({
      title: '结束本场签到？', content: '结束后仍可查看报表，更正签到时需填写理由。',
      confirmText: '结束签到',
      success: result => { if (result.confirm) this.change('/end', {}) }
    })
  },

  async change(action, body) {
    if (this.data.busy) return
    if (this.fetching) return wx.showToast({ title: '正在刷新，请稍后再试', icon: 'none' })
    this.saving = true
    this.setData({ busy: true })
    try {
      const result = await getApp().api.request(this.path + action, body)
      if (this.visible) this.display(result)
    } catch (error) {
      if (this.visible) {
        clearInterval(this.timer)
        this.setData({ error: error.message, remaining: '请刷新核对状态' })
        wx.showToast({ title: error.message, icon: 'none' })
      }
    } finally {
      this.saving = false
      if (this.visible) this.setData({ busy: false })
    }
  }
})
