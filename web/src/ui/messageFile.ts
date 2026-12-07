const fileKinds: Record<string, readonly string[]> = {
  pdf: ['pdf'], document: ['doc', 'docx', 'odt', 'rtf', 'txt', 'md'],
  table: ['csv', 'tsv', 'xls', 'xlsx', 'ods'], code: ['json', 'xml', 'yaml', 'yml', 'toml'],
  archive: ['zip', 'tar', 'gz', 'xz', '7z', 'rar'], audio: ['wav', 'mp3', 'flac', 'ogg', 'm4a'],
  video: ['mp4', 'webm', 'mov', 'mkv', 'avi'],
}

export function filePresentation(name: string, mediaType = '', bytes?: number) {
  const extension = /\.([a-z0-9]{1,9})$/i.exec(name.trim())?.[1]?.toLowerCase() || ''
  const kind = Object.keys(fileKinds).find(key => fileKinds[key]?.includes(extension)) ||
    (mediaType.startsWith('video/') ? 'video' : mediaType.startsWith('audio/') ? 'audio' : 'file')
  const size = typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0
    ? bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
      : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`
    : ''
  return { kind, detail: [extension.toUpperCase(), size].filter(Boolean).join(' · ') }
}

export function playableVideo(name: string, mediaType?: string) {
  return mediaType ? mediaType === 'video/mp4' || mediaType === 'video/webm' : /\.(mp4|webm)$/i.test(name.trim())
}

// Model tool links omit the workspace prefix. Resolve only the current
// conversation's exact resource path against its active workspace client.
export function conversationResourceLink(href: string, resources: URL, base: string): URL | undefined {
  try {
    const url = new URL(href, base)
    if (url.origin !== resources.origin || url.username || url.password) return
    const scoped = resources.pathname
    const unscoped = scoped.replace(/^\/(?:workspaces|profiles)\/[^/]+(?=\/api\/)/, '')
    const prefix = url.pathname.startsWith(scoped) ? scoped : unscoped
    if (!url.pathname.startsWith(prefix)) return
    const hash = url.pathname.slice(prefix.length)
    if (!/^[a-f0-9]{64}$/.test(hash)) return
    url.pathname = scoped + hash
    return url
  } catch { /* Reject invalid or unrelated links, leaving them as Markdown. */ }
}
