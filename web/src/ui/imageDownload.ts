export function messageImagePath(sessionId: string, messageId: string, index: number) {
  return `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/images/${index}`
}

// Only the native window intercepts this capability-scoped navigation. In a
// browser the original anchor retains its normal download behavior.
export function downloadImage(event: MouseEvent) {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[data-vista-image-download]') : null
  if (!link || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  const flags = (window as Window & { _wails?: { flags?: Record<string, unknown> } })._wails?.flags
  const token = flags?.vistaDownloadToken
  const source = new URL(link.href, location.href)
  if (flags?.vistaDesktopLocaleOrigin !== location.origin || typeof token !== 'string' || !/^[A-Z2-7]{26}$/.test(token) || source.origin !== location.origin || !isStoredImage(source.pathname)) return
  event.preventDefault()
  window.location.assign(`/__vista_desktop_image/${token}?${new URLSearchParams({ path: source.pathname })}`)
}

export function isStoredImage(path: string) {
  return /^(?:\/(?:workspaces|profiles)\/[a-f0-9-]{36})?\/api\/sessions\/[\w-]{1,128}\/(?:resources\/[a-f0-9]{64}|messages\/[\w-]{1,128}\/images\/[0-9]{1,6})$/.test(path)
}
