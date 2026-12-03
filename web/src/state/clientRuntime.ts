type WailsRuntime = {
  environment?: { OS?: unknown }
  flags?: { vistaWailsVersion?: unknown; vistaWebViewVersion?: unknown; vistaRestartTrayOrigin?: unknown; vistaDesktopLocaleOrigin?: unknown; vistaLoginToken?: unknown; vistaLoginEnabled?: unknown; vistaLoginAvailable?: unknown; vistaLoginFailed?: unknown }
}

function withVersion(name: string, version: unknown) {
  return typeof version === 'string' && version.length <= 32 && /^\d+(?:\.\d+){1,3}$/.test(version) ? `${name} ${version}` : name
}

export function readClientRuntime() {
  // Read presentation flags from the native host, not the user agent.
  const host = window as Window & { _wails?: WailsRuntime; _vistaIOSApp?: unknown; _vistaAndroidApp?: unknown; _vistaAndroidWebViewLabel?: unknown }
  if (host._vistaAndroidApp === true) {
    const label = typeof host._vistaAndroidWebViewLabel === 'string' ? host._vistaAndroidWebViewLabel.trim() : ''
    return { kind: 'android' as const, details: [label || 'WebView'], login: null, restartFromTray: false }
  }
  if (host._vistaIOSApp === true) return { kind: 'ios' as const, details: ['WKWebView'], login: null, restartFromTray: false }
  const wails = host._wails
  const os = wails?.environment?.OS
  const engine = os === 'linux' ? 'WebKitGTK' : os === 'windows' ? 'WebView2' : os === 'darwin' ? 'WKWebView' : null
  if (!engine) return null
  const local = wails?.flags?.vistaDesktopLocaleOrigin === window.location.origin
  const token = wails?.flags?.vistaLoginToken
  return {
    kind: 'desktop' as const,
    login: local && typeof token === 'string' && /^[A-Z2-7]{26}$/.test(token) ? { enabled: wails?.flags?.vistaLoginEnabled === true, available: wails?.flags?.vistaLoginAvailable === true, failed: wails?.flags?.vistaLoginFailed === true, token } : null,
    details: [withVersion('Wails', wails?.flags?.vistaWailsVersion), withVersion(engine, wails?.flags?.vistaWebViewVersion)],
    restartFromTray: wails?.flags?.vistaRestartTrayOrigin === window.location.origin,
  }
}
