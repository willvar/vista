import { useRouteLayer } from './routeLayers'

export function useMessageImageRoute() {
  return useRouteLayer('image-preview', to => to.name === 'session')
}

export function messageImageKey(messageId: string, index: number) { return `${messageId}/${index}` }

export function readMessageImageKey(key: string) {
  const parts = /^([\w-]{1,128})\/(0|[1-9]\d*)$/.exec(key)
  if (!parts) return
  const index = Number(parts[2])
  if (Number.isSafeInteger(index)) return { messageId: parts[1]!, index }
}

export function messageImagePath(sessionId: string, messageId: string, index: number) {
  return `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/images/${index}`
}

export function resourceImageKey(hash: string, card: string) { return `resource/${hash}/${encodeURIComponent(card)}` }
export function markdownImageKey(message: string, index: number) { return `markdown/${encodeURIComponent(message)}/${index}` }

export function imageSource(src: string) {
  if (!src) return
  let url: URL
  try { url = new URL(src, location.href) } catch { return }
  if (url.protocol === 'http:' || url.protocol === 'https:') return url
  if (url.protocol === 'data:' && /^data:image\/(?:png|gif|jpeg|webp);/i.test(src)) return url
}
