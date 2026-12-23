const { createClient } = require('./api')

// Leave blank until a dedicated test service and its approved domain are available.
const httpsOrigin = ''

App({
  onLaunch() {
    const device = wx.getDeviceInfo ? wx.getDeviceInfo() : wx.getSystemInfoSync()
    this.api = createClient(wx, device.platform, httpsOrigin)
  }
})
