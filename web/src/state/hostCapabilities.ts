// The serving Vista instance sets this mode in the initial document, independently
// of the browser viewport and any native client bridge.
const host = document.documentElement.dataset.vistaHost || 'service'
export const hostCapabilities = {
  iosApp: host === 'ios-app',
  androidApp: host === 'android-app',
  openCodeImport: host === 'service',
} as const
