import { shallowReactive } from 'vue'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { cancelUpload, uploadFile, VistaAPIError, type UploadOptions, type UploadTarget, type VistaClient } from '@vista/client'
import { workspaceStorageKey } from '../client/workspaceScope.ts'
import type { QuotedReply } from '../state/quotedReply.ts'

type Checkpoint = { id: string; name: string; bytes: number; sha256: string; revision?: number }
type Transfer = {
  name: string; file?: File; resume?: Checkpoint; controller?: AbortController
  progress: number; notice: string; cancelling?: boolean; sending?: Promise<unknown>
}
export class UploadInterrupted extends Error {}

// Web Crypto's digest needs the whole file in memory and a secure context.
async function fingerprint(file: File, signal: AbortSignal, progress: (percent: number) => void) {
  const hash = sha256.create(), chunk = 1024 * 1024
  for (let start = 0; start < file.size; start += chunk) {
    signal.throwIfAborted()
    hash.update(new Uint8Array(await file.slice(start, start + chunk).arrayBuffer()))
    progress(Math.min(100, Math.floor((start + chunk) / file.size * 100)))
  }
  return bytesToHex(hash.digest())
}

// Draft writes are serialized per key. Message edits use a separate session
// upload so that editing cannot change the saved draft behind the editor.
export function attachmentUploads(client: VistaClient, workspaceId: string) {
  const transfers = shallowReactive(new Map<string, Transfer>())
  const storageKey = (key: string) => workspaceStorageKey('vista-upload', workspaceId) + ':' + key
  function store(key: string, checkpoint?: Checkpoint) {
    try {
      if (checkpoint) sessionStorage.setItem(storageKey(key), JSON.stringify(checkpoint))
      else sessionStorage.removeItem(storageKey(key))
    } catch { /* Private browsing can still retry in memory. */ }
  }
  function current(key: string) {
    if (!transfers.has(key)) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(storageKey(key)) || 'null')
        if (saved && typeof saved.name === 'string' && typeof saved.id === 'string' && saved.id &&
          Number.isSafeInteger(saved.bytes) && saved.bytes >= 0 && /^[a-f0-9]{64}$/.test(saved.sha256)) {
          transfers.set(key, shallowReactive({ name: saved.name, resume: saved, progress: 0, notice: 'uploadReselect' }))
        }
      } catch { /* Ignore an invalid checkpoint. */ }
    }
    return transfers.get(key)
  }
  function clear(key: string) { transfers.delete(key); store(key) }
  async function cancel(key: string, target: UploadTarget) {
    const item = current(key)
    if (!item || item.cancelling) return false
    item.cancelling = true
    // A preflight may already have reserved space. Keep its response long
    // enough to get the id; onProgress stops the SDK before the first PATCH.
    if (!item.resume && item.sending) await item.sending.catch(() => {})
    item.controller?.abort()
    if (item.resume) {
      try { await cancelUpload(client, target, item.resume.id) }
      catch (failure) {
        if (!(failure instanceof VistaAPIError && failure.status === 404)) {
          item.notice = 'uploadCancelFailed'; item.cancelling = false
          return false
        }
      }
    }
    clear(key)
    return true
  }
  async function transfer<T>(key: string, file: File, revision: number | undefined, caller: AbortSignal, send: (options: UploadOptions) => Promise<T>) {
    const controller = new AbortController(), signal = AbortSignal.any([caller, controller.signal])
    const previous = current(key)
    if (previous?.controller || previous?.cancelling) throw new UploadInterrupted()
    const resume = previous?.resume
    const item = shallowReactive<Transfer>({ file, controller, resume, name: resume?.name ?? file.name, progress: 0, notice: 'uploadChecking' })
    transfers.set(key, item)
    try {
      if (resume && resume.revision !== revision) throw new VistaAPIError('Draft changed', 409)
      const sha256 = await fingerprint(file, signal, percent => { item.progress = percent })
      signal.throwIfAborted()
      if (resume && (file.size !== resume.bytes || file.name !== resume.name || sha256 !== resume.sha256)) {
        item.notice = 'uploadMismatch'
        throw new UploadInterrupted()
      }
      item.notice = 'uploadProgress'; item.progress = 0
      const sending = send({ signal, sha256, resume, onProgress: ({ id, offset, bytes }) => {
        if (signal.aborted) return
        if (!item.resume) {
          item.resume = { id, name: file.name, bytes, sha256, revision }
          store(key, item.resume)
        }
        if (item.cancelling) controller.abort()
        item.progress = bytes ? Math.floor(offset / bytes * 100) : 100
      } })
      item.sending = sending
      const result = await sending
      signal.throwIfAborted()
      clear(key)
      return result
    } catch (failure) {
      if (!controller.signal.aborted && !(failure instanceof UploadInterrupted)) {
        const status = failure instanceof VistaAPIError && failure.status
        if (status === 404) { store(key); item.resume = undefined }
        // Retrying a File that the browser can no longer read cannot work.
        if (resume && failure instanceof DOMException && ['NotReadableError', 'NotFoundError'].includes(failure.name)) {
          item.notice = 'uploadMismatch'
        } else item.notice = status === 507 ? 'storageFull' : status === 409 ? 'uploadConflict' : status === 404 ? 'uploadExpired' : 'uploadInterrupted'
      }
      throw new UploadInterrupted('Attachment upload interrupted', { cause: failure })
    } finally { item.controller = undefined; item.sending = undefined }
  }
  return {
    current, cancel,
    draft: (key: string, revision: number, file: File, signal: AbortSignal) => transfer(key, file, revision, signal,
      options => uploadFile<QuotedReply>(client, { draftKey: key, revision }, file, options)),
    session: (key: string, sessionId: string, file: File, signal: AbortSignal) => transfer(key, file, undefined, signal,
      options => uploadFile(client, { sessionId }, file, options)),
  }
}
