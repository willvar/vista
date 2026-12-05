const resourceKey = /^resource\/([a-f0-9]{64})$/
const attachmentKey = /^attachment\/([\w-]{1,128})\/(0|[1-9]\d{0,5})$/

export function filePreviewKey(href: string, conversation: URL, base: string) {
  try {
    const url = new URL(href, base)
    if (url.origin !== conversation.origin || url.username || url.password || !url.pathname.startsWith(conversation.pathname)) return
    const path = url.pathname.slice(conversation.pathname.length)
    const resource = /^resources\/([a-f0-9]{64})$/.exec(path)
    if (resource) return `resource/${resource[1]}`
    const attachment = /^messages\/([\w-]{1,128})\/images\/(0|[1-9]\d{0,5})$/.exec(path)
    if (attachment) return `attachment/${attachment[1]}/${attachment[2]}`
  } catch { /* Invalid hrefs keep their ordinary link behavior. */ }
}

export function filePreviewPath(session: string, key: string) {
  const root = `/sessions/${encodeURIComponent(session)}`
  const resource = resourceKey.exec(key)
  if (resource) return `${root}/resources/${resource[1]}`
  const attachment = attachmentKey.exec(key)
  if (attachment) return `${root}/messages/${attachment[1]}/images/${attachment[2]}`
}

export function filePreviewType(mediaType: string) {
  const type = mediaType.split(';', 1)[0]?.trim().toLowerCase() || ''
  if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(type)) return 'image'
  if (['video/mp4', 'video/webm', 'video/ogg'].includes(type)) return 'video'
  if (['audio/wave', 'audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/flac', 'audio/x-flac'].includes(type)) return 'audio'
  if (type === 'application/pdf') return 'pdf'
  if (['text/plain', 'text/markdown', 'text/x-markdown', 'text/csv', 'text/tab-separated-values', 'application/json', 'application/xml', 'text/xml'].includes(type)) return 'text'
}

export function isMarkdownFile(name: string, mediaType: string) {
  const type = mediaType.split(';', 1)[0]?.trim().toLowerCase()
  return /\.(?:md|markdown)$/i.test(name) || type === 'text/markdown' || type === 'text/x-markdown'
}

const textPageSize = 256 * 1024
const pageOverlap = 4 * 1024

export function textPageCount(size: number) { return Math.max(1, Math.ceil(size / textPageSize)) }

// Adjacent ranges inspect the same bytes when finding their shared boundary.
// Prefer a nearby newline, then fall back to an intact UTF-8 character or CRLF.
function pageBoundary(bytes: Uint8Array, index: number) {
  const newline = bytes.lastIndexOf(10, index - 1)
  if (newline >= index - pageOverlap) return newline + 1
  if (bytes[index - 1] === 13 && bytes[index] === 10) return index - 1
  let start = index
  while (start > index - 3 && (bytes[start]! & 0xc0) === 0x80) start--
  return start
}

export async function readFileTextPage(url: string, size: number, page: number, signal: AbortSignal, fetcher = fetch) {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(page) || page < 0 || page >= textPageCount(size)) {
    throw new RangeError('Invalid text preview page')
  }
  if (size === 0) return ''
  const start = page * textPageSize, end = Math.min(size, start + textPageSize)
  const first = Math.max(0, start - pageOverlap), last = Math.min(size - 1, end)
  const limit = last - first + 1
  const response = await fetcher(url, { signal, redirect: 'error', headers: { Range: `bytes=${first}-${last}` } })
  const ranged = response.status === 206 && response.headers.get('Content-Range') === `bytes ${first}-${last}/${size}`
  // Do not skip through an unbounded response if a server ignored a later range.
  if (!(ranged || response.status === 200 && first === 0) || !response.body ||
    filePreviewType(response.headers.get('Content-Type') || '') !== 'text') {
    await response.body?.cancel()
    throw new Error('Text preview range is unavailable')
  }
  const reader = response.body.getReader(), bytes = new Uint8Array(limit)
  let used = 0
  try {
    while (used < limit) {
      const chunk = await reader.read()
      if (chunk.done) break
      const part = chunk.value.subarray(0, limit - used)
      bytes.set(part, used)
      used += part.length
    }
  } finally {
    try { await reader.cancel() } finally { reader.releaseLock() }
  }
  if (used !== limit) throw new Error('Text preview was incomplete')
  const from = start === 0 ? 0 : pageBoundary(bytes, start - first)
  const through = end === size ? used : pageBoundary(bytes, end - first)
  return new TextDecoder('utf-8', { ignoreBOM: page > 0 }).decode(bytes.subarray(from, through))
}
