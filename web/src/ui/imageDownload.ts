export function messageImagePath(sessionId: string, messageId: string, index: number) {
  return `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/images/${index}`
}

// The browser keeps its ordinary download; native hosts handle only Vista's own originals.
export function downloadOriginal(event: MouseEvent) {
  const link = event.currentTarget
  if (!(link instanceof HTMLAnchorElement) || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  const source = new URL(link.href, location.href)
  if (source.origin !== location.origin || source.username || source.password || !isStoredImage(source.pathname)) return
  const host = window as Window & {
    _vistaIOSApp?: boolean
    webkit?: { messageHandlers?: { vistaDownloadOriginal?: { postMessage(path: string): void } } }
    _wails?: { flags?: Record<string, unknown> }
  }
  const save = host._vistaIOSApp && host.webkit?.messageHandlers?.vistaDownloadOriginal
  if (save && source.search === '?download=1' && !source.hash) {
    event.preventDefault()
    save.postMessage(source.pathname + source.search)
    return
  }
  if (!link.hasAttribute('data-vista-image-download')) return
  const flags = host._wails?.flags
  const token = flags?.vistaDownloadToken
  if (flags?.vistaDesktopLocaleOrigin !== location.origin || typeof token !== 'string' || !/^[A-Z2-7]{26}$/.test(token)) return
  event.preventDefault()
  window.location.assign(`/__vista_desktop_image/${token}?${new URLSearchParams({ path: source.pathname })}`)
}

export function isStoredImage(path: string) {
  return /^(?:\/(?:workspaces|profiles)\/[a-f0-9-]{36})?\/api\/sessions\/[\w-]{1,128}\/(?:resources\/[a-f0-9]{64}|messages\/[\w-]{1,128}\/images\/[0-9]{1,6})$/.test(path)
}

export function originalDownloadURL(href: string) {
  const url = new URL(href, location.href)
  // Leave inline previews and links to other sites unchanged.
  if (url.origin !== location.origin || !isStoredImage(url.pathname)) return href
  return `${url.pathname}?download=1`
}
