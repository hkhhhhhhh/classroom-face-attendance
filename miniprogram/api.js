// Credentials live only in this app instance. Never serialize them in page data.
function createClient(wx, platform, httpsOrigin) {
  const local = !httpsOrigin && platform === 'devtools'
  const origin = local ? 'http://127.0.0.1:8765' : httpsOrigin
  const enabled = local || /^https:\/\/[a-z0-9.-]+$/i.test(origin)
  let session = null

  function request(path, body, auth = true) {
    const current = session
    if (!enabled) return Promise.reject(new Error('手机端尚未连接测试服务器。'))
    if (auth && !current) return Promise.reject(new Error('请先登录。'))
    return new Promise((resolve, reject) => {
      const header = { 'content-type': 'application/json' }
      if (auth) header.Authorization = 'Bearer ' + current.token
      wx.request({
        url: origin + '/mobile/v1' + path,
        method: body === undefined ? 'GET' : 'POST',
        header, data: body, timeout: 10000,
        success({ statusCode, data }) {
          if (session !== current) return reject(new Error('账号已切换。'))
          if (statusCode === 401 && auth) {
            session = null
            wx.reLaunch({ url: '/pages/home/index?expired=1' })
          }
          if (statusCode !== 200 || !data || typeof data !== 'object') {
            const error = new Error(data && data.error || '服务暂不可用，请稍后重试。')
            error.status = statusCode
            reject(error)
          } else resolve(data)
        },
        fail(error) {
          if (local && /domain|域名/i.test(error && error.errMsg)) {
            return reject(new Error('微信未放行本机请求，请核对联调环境或使用已配置的 HTTPS 测试域名。'))
          }
          reject(new Error(local ? '连接失败，请检查本机联调服务和开发工具的网络提示。' : '网络连接失败，请稍后重试。'))
        }
      })
    })
  }

  return {
    enabled, local, request,
    username: () => session ? session.username : '',
    // Redirects carry only the ID. Hand off the saved roster once within this login.
    rememberCreatedCourse(detail) {
      if (session && detail) session.createdCourse = detail
    },
    takeCreatedCourse(id) {
      if (!session) return
      const detail = session.createdCourse
      delete session.createdCourse
      if (detail && detail.id === id) return detail
    },
    async login(register, username, password) {
      const data = await request(register ? '/register' : '/login', { username, password }, false)
      if (!data.username || !data.token) throw new Error('登录结果无效。')
      session = data
    },
    async logout() {
      const previous = session
      try {
        await request('/logout', {})
      } finally {
        if (session === previous) session = null
      }
    }
  }
}

module.exports = { createClient }
