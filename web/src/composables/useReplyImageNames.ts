import { onScopeDispose, shallowReactive, watch } from 'vue'
import type { ImageRef, VistaClient } from '@vista/client'
import { filePreviewType } from '../ui/filePreview.ts'

// Names belong to this conversation view, not to the global content hash.
export function useReplyImageNames(client: Pick<VistaClient, 'request'>, sessionId: () => string | undefined) {
  const byHash = shallowReactive(new Map<string, string | null>())
  const pending = new Set<string>()
  let controller = new AbortController()
  let running = false
  watch(sessionId, () => {
    controller.abort()
    controller = new AbortController()
    pending.clear()
    byHash.clear()
    running = false
  }, { flush: 'sync' })
  onScopeDispose(() => controller.abort())

  async function flush(session: string, signal: AbortSignal) {
    while (!signal.aborted && pending.size) {
      const hashes = [...pending].slice(0, 64)
      const query = new URLSearchParams(hashes.map(hash => ['hash', hash]))
      const names = new Map<string, string>()
      try {
        const refs = await client.request<ImageRef[]>(`/sessions/${encodeURIComponent(session)}/resources/metadata?${query}`, { signal })
        for (const ref of refs) if (typeof ref.name === 'string' && typeof ref.mediaType === 'string' && filePreviewType(ref.mediaType) === 'image') {
          names.set(ref.hash, ref.name)
        }
      } catch { /* Missing metadata leaves the original Markdown label usable. */ }
      if (signal.aborted) return
      for (const hash of hashes) {
        byHash.set(hash, names.get(hash) || null)
        pending.delete(hash)
      }
    }
    if (!signal.aborted) running = false
  }

  function load(hashes: string[]) {
    const session = sessionId()
    if (!session) return
    for (const hash of hashes) if (!byHash.has(hash)) pending.add(hash)
    if (running || !pending.size) return
    running = true
    const { signal } = controller
    // Coalesce sibling Markdown cards mounted in the same render batch.
    queueMicrotask(() => void flush(session, signal))
  }
  return { byHash, load }
}

export type ReplyImageNames = ReturnType<typeof useReplyImageNames>
