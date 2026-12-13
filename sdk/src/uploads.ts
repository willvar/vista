import type { VistaClient } from './vista.js'
import type { ImageRef } from './types.js'

export type SavedDraft<Quote = unknown> = {
  revision: number; text: string; quote?: Quote | null; images: ImageRef[]; paths?: string[]
}
export type UploadTarget = { draftKey: string; revision: number } | { sessionId: string }
export type UploadStatus = { id: string; offset: number; bytes: number; chunkBytes: number }
export type UploadOptions = {
  signal?: AbortSignal
  /** Digest of the selected file. Supply it on creation to allow verified resume. */
  sha256?: string
  /** Only reuse a checkpoint from the same target and revision. */
  resume?: { id: string; sha256: string }
  onProgress?: (status: UploadStatus) => void
}

function segment(value: string) {
  if (!value || value === '.' || value === '..') throw new TypeError('Invalid upload identifier')
  return encodeURIComponent(value)
}
function root(target: UploadTarget) {
  if ('sessionId' in target) return `/sessions/${segment(target.sessionId)}/uploads`
  if (!Number.isSafeInteger(target.revision) || target.revision < 0) throw new TypeError('Invalid draft revision')
  return `/drafts/${segment(target.draftKey)}/uploads`
}
export function cancelUpload(client: VistaClient, target: UploadTarget, id: string, signal?: AbortSignal) {
  return client.request<void>(`${root(target)}/${segment(id)}`, { method: 'DELETE', signal })
}

/** Abort pauses a transfer. To discard it, also cancelUpload with the last acknowledged id. */
export function uploadFile<Quote = unknown>(client: VistaClient, target: { draftKey: string; revision: number }, file: File, options?: UploadOptions): Promise<SavedDraft<Quote>>
export function uploadFile(client: VistaClient, target: { sessionId: string }, file: File, options?: UploadOptions): Promise<ImageRef>
export async function uploadFile(client: VistaClient, target: UploadTarget, file: File, options: UploadOptions = {}): Promise<ImageRef | SavedDraft> {
  const { signal, resume, sha256, onProgress } = options
  const path = root(target)
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(file.size) || file.size < 0 || (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256)) ||
      (resume && (!sha256 || resume.sha256 !== sha256))) throw new TypeError('Invalid upload size or digest')
  const body = { name: file.name, bytes: file.size, revision: 'revision' in target ? target.revision : undefined, sha256 }
  let status = resume
    ? await client.request<UploadStatus>(`${path}/${segment(resume.id)}`, { signal })
    : await client.request<UploadStatus>(path, { method: 'POST', body: JSON.stringify(body), signal })
  const id = resume?.id ?? status.id
  const item = `${path}/${segment(id)}`
  let expected = resume ? status.offset : 0
  while (true) {
    if (status.id !== id || status.bytes !== file.size || !Number.isSafeInteger(status.offset) || status.offset !== expected ||
        status.offset < 0 || status.offset > file.size || !Number.isSafeInteger(status.chunkBytes) || status.chunkBytes <= 0) {
      throw new Error('Invalid upload acknowledgement')
    }
    onProgress?.({ ...status })
    signal?.throwIfAborted()
    if (status.offset === file.size) {
      const complete = item + '/complete'
      if ('sessionId' in target) return client.request<ImageRef>(complete, { method: 'POST', signal })
      const draft = await client.request<SavedDraft>(complete, { method: 'POST', signal })
      const ref = Array.isArray(draft?.images) && draft.images.at(-1)
      if (!ref || draft.revision !== target.revision + 1 || typeof draft.text !== 'string' ||
        ref.name !== file.name || ref.bytes !== file.size || (sha256 && ref.hash !== sha256)) {
        throw new Error('Invalid draft upload completion')
      }
      return draft
    }
    expected = Math.min(file.size, status.offset + Math.min(status.chunkBytes, 8 * 1024 * 1024))
    status = await client.request<UploadStatus>(`${item}?offset=${status.offset}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/octet-stream' }, body: file.slice(status.offset, expected), signal,
    })
  }
}
