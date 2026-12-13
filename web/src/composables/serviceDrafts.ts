import { ref, toRaw } from 'vue'
import { imagePreviewBytes, VistaAPIError, type ImageRef, type SavedDraft, type UploadTarget, type VistaClient } from '@vista/client'
import { workspaceStorageKey } from '../client/workspaceScope.ts'
import { attachmentUploads, UploadInterrupted } from './attachmentUploads.ts'
import type { QuotedReply } from '../state/quotedReply.ts'

type Saved = SavedDraft<QuotedReply>
export function previewImage(type: string, bytes: number) {
  return bytes <= imagePreviewBytes && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(type)
}
export type DraftInput = { text: string; quote: QuotedReply | null; files: File[] }
// Native references use the same composer list without treating placeholders as upload bodies.
const nativePaths = new WeakMap<File, string>()
export function nativeAttachment(path: string) {
  const file = new File([], path.split('/').at(-1) || path)
  nativePaths.set(file, path)
  return file
}
export const nativeAttachmentPath = (file: File) => nativePaths.get(file)
export const attachmentPaths = (files: File[]) => files.flatMap(file => { const path = nativeAttachmentPath(file); return path ? [path] : [] })
const referenceSizes = new WeakMap<File, number>()
export const attachmentSize = (file: File) => referenceSizes.get(file) ?? file.size
function sameInput(a: DraftInput | undefined, b: DraftInput) {
  // The composer wraps a restored quote in a reactive proxy.
  return !!a && a.text === b.text && toRaw(a.quote) === toRaw(b.quote) && a.files.length === b.files.length && a.files.every((file, i) => file === b.files[i])
}

type Pending = Omit<Saved, 'images'> & { images?: ImageRef[] }
function readPending(storageKey: string): Pending | undefined {
  try {
    const pending = JSON.parse(sessionStorage.getItem(storageKey) || 'null')
    if (pending && typeof pending.text === 'string' && Number.isSafeInteger(pending.revision) && pending.revision >= 0) return pending
  } catch { /* The tab can still keep unacknowledged edits in memory. */ }
}

type Phase = 'idle' | 'loadFailed' | 'saveFailed' | 'conflict'
type Entry = { saved?: Saved; current?: DraftInput; dirty: boolean; phase: Phase; work: Promise<unknown>; timer?: ReturnType<typeof setTimeout>; legacy?: () => void; conflictBase?: number; sentThrough?: number }

export function serviceDrafts(client: VistaClient, apply: (key: string, input: DraftInput) => void, workspaceId = 'default') {
  const uploads = attachmentUploads(client, workspaceId)
  const pendingDraftKey = (key: string) => workspaceStorageKey('vista-pending-draft:', workspaceId) + key
  const currentKey = ref('home')
  const phase = ref<Phase>('idle')
  const entries = new Map<string, Entry>()
  const refs = new WeakMap<File, { key: string; ref: ImageRef }>()
  const sessionRefs = new WeakMap<File, { id: string; image: ImageRef }>()
  function sessionFile(id: string, file: File, image: ImageRef) {
    sessionRefs.set(file, { id, image })
    referenceSizes.set(file, image.bytes)
  }
  function sessionRef(id: string, file: File) {
    const saved = sessionRefs.get(file)
    return saved?.id === id ? saved.image : undefined
  }
  const path = (key: string) => `/drafts/${encodeURIComponent(key)}`
  let disposed = false
  // A read belongs to one visit, even when shared state triggered it.
  // Writes can outlive a conversation view, but not its workspace.
  const writeLifetime = new AbortController()
  let readView = new AbortController()
  // Native preedit isn't a draft revision. Don't advance the saved base under it:
  // cancellation may accept the remote draft, while a commit must detect conflicts.
  let composing: { key: string; refreshPending: boolean } | undefined
  function beginComposition() {
    const hold = { key: currentKey.value, refreshPending: false }
    composing = hold
    return () => {
      if (composing !== hold) return
      composing = undefined
      if (hold.refreshPending && !entry(hold.key).dirty) void refresh(hold.key)
    }
  }
  const readSignal = (caller?: AbortSignal) => caller ? AbortSignal.any([readView.signal, caller]) : readView.signal

  function entry(key: string) {
    if (!entries.has(key)) entries.set(key, { dirty: false, phase: 'idle', work: Promise.resolve() })
    return entries.get(key)!
  }
  function status(key: string, value: Phase) {
    entry(key).phase = value
    if (currentKey.value === key) phase.value = value
  }
  // Only unacknowledged text, quote and already-uploaded references go into
  // tab storage. It survives reload but isn't another shared draft database.
  function remember(key: string, e: Entry) {
    if (!e.current) return false
    const { text, quote, files } = e.current
    const images = files.filter(file => !nativeAttachmentPath(file)).map(file => refs.get(file)).map(image => image?.key === key ? image.ref : undefined)
    const pending = { revision: e.conflictBase ?? e.saved?.revision ?? 0, text, quote, paths: attachmentPaths(files), images: images.every(Boolean) ? images : undefined }
    try {
      sessionStorage.setItem(pendingDraftKey(key), JSON.stringify(pending))
      return true
    } catch { return false }
  }
  function forget(key: string) {
    try { sessionStorage.removeItem(pendingDraftKey(key)) } catch { /* Storage can be disabled. */ }
  }
  function conflict() { return new VistaAPIError('Another tab saved this draft. Your changes have not been uploaded.', 409) }
  function serialize<T>(e: Entry, next: () => Promise<T>) {
    const result = e.work.then(next, next)
    e.work = result.catch(() => {})
    return result
  }
  async function get(key: string, signal?: AbortSignal) {
    const saved = await client.request<Saved>(path(key), { signal })
    if (!saved || !Number.isSafeInteger(saved.revision) || !Array.isArray(saved.images)) throw Error('Invalid draft response')
    return saved
  }
  async function refresh(key: string, caller?: AbortSignal) {
    if (disposed || currentKey.value !== key) return
    const signal = readSignal(caller)
    const e = entry(key)
    const blocked = () => {
      if (signal.aborted || e.dirty) return true
      if (composing?.key !== key) return false
      composing.refreshPending = true
      return true
    }
    await serialize(e, async () => {
      if (blocked()) return
      try {
        const pending = !e.current ? readPending(pendingDraftKey(key)) : undefined
        const candidate = await get(key, signal)
        if (blocked()) return
        if ((e.sentThrough !== undefined && candidate.revision <= e.sentThrough) || (e.saved?.revision === candidate.revision && e.current)) {
          status(key, 'idle')
          return
        }
        const chosen = pending?.revision === candidate.revision && Array.isArray(pending.images)
          ? pending.images.flatMap(ref => candidate.images.find(image => image.hash === ref?.hash && image.name === ref?.name) || [])
          : candidate.images
        const files = await Promise.all(chosen.map(async image => {
          const existing = e.current?.files.find(file => refs.get(file)?.ref.hash === image.hash && file.name === image.name)
          if (existing) return existing
          const blob = !previewImage(image.mediaType, image.bytes) ? new Blob() : await client.image(`${path(key)}/images/${image.hash}`, signal)
          const file = new File([blob], image.name, { type: image.mediaType })
          refs.set(file, { key, ref: image })
          referenceSizes.set(file, image.bytes)
          return file
        }))
        files.push(...((pending?.revision === candidate.revision ? pending.paths : undefined) ?? candidate.paths ?? []).map(nativeAttachment))
        if (blocked()) return
        e.saved = candidate
        const transfer = uploads.current(key)
        if (transfer?.resume && transfer.resume.revision !== candidate.revision) transfer.notice = 'uploadConflict'
        const matches = pending?.text === candidate.text && JSON.stringify(pending?.quote || null) === JSON.stringify(candidate.quote || null)
          && (pending?.paths === undefined || JSON.stringify(pending.paths) === JSON.stringify(candidate.paths ?? []))
          && (pending?.images === undefined || JSON.stringify(pending.images) === JSON.stringify(candidate.images))
        if (pending && (!matches || pending.revision === candidate.revision)) {
          e.current = { text: pending.text, quote: pending.quote || null, files }
          e.dirty = true
          if (pending.revision !== candidate.revision) {
            e.conflictBase = pending.revision
            status(key, 'conflict')
          } else {
            status(key, 'idle')
            schedule(key)
          }
        } else {
          e.current = { text: candidate.text, quote: candidate.quote || null, files }
          if (pending) forget(key)
          status(key, 'idle')
        }
        apply(key, e.current)
      } catch {
        if (!signal.aborted && !e.dirty) status(key, 'loadFailed')
      }
    })
  }
  function schedule(key: string) {
    const e = entry(key)
    clearTimeout(e.timer)
    if (e.phase === 'conflict') return
    const pending = uploads.current(key)
    if (pending?.file && !pending.controller && e.current?.files.includes(pending.file)) return
    e.timer = setTimeout(() => { if (e.current && e.dirty) void save(key, e.current).catch(() => {}) }, 350)
  }
  function change(key: string, input: DraftInput) {
    if (disposed) return
    const e = entry(key)
    e.current = input
    e.dirty = true
    if (e.phase === 'loadFailed') status(key, 'idle')
    remember(key, e)
    schedule(key)
  }
  async function cancel(key: string, target: UploadTarget) {
    const file = uploads.current(key)?.file
    if (!await uploads.cancel(key, target)) return false
    // DELETE can outlive the editor that initiated it. Update the latest
    // input for its owner, not the draft that happens to be visible now.
    const input = entries.get(key)?.current
    if ('draftKey' in target && input && file && input.files.includes(file)) {
      change(key, { ...input, files: input.files.filter(item => item !== file) })
    }
    return true
  }
  function select(key: string, legacy?: DraftInput, done?: () => void, signal?: AbortSignal) {
    if (disposed) return
    readView.abort()
    readView = new AbortController()
    if (key !== currentKey.value) composing = undefined
    currentKey.value = key
    const e = entry(key)
    phase.value = e.phase
    if (e.current) apply(key, e.current)
    const pending = !e.current ? readPending(pendingDraftKey(key)) : undefined
    if (pending) {
      apply(key, { text: pending.text, quote: pending.quote || null, files: (pending.paths ?? []).map(nativeAttachment) })
      return refresh(key, signal)
    }
    if (legacy && (legacy.text || legacy.files.length || legacy.quote?.items.length) && !e.saved && !e.dirty) {
      const loadSignal = readSignal(signal)
      return serialize(e, async () => {
        if (loadSignal.aborted || e.dirty) return
        try {
          const value = await get(key, loadSignal)
          if (loadSignal.aborted || e.dirty) return
          if (value.revision === 0) {
            e.saved = value; e.legacy = done
            if (currentKey.value === key) apply(key, legacy)
            change(key, legacy)
          }
        } catch {
          if (!loadSignal.aborted && !e.dirty) status(key, 'loadFailed')
        }
      }).then(() => { if (!loadSignal.aborted) return refresh(key, signal) })
    }
    return refresh(key, signal)
  }
  async function save(key: string, input: DraftInput, caller?: AbortSignal): Promise<{ key: string; revision: number; images: ImageRef[] }> {
    const e = entry(key)
    const paths = attachmentPaths(input.files)
    const signal = caller ? AbortSignal.any([writeLifetime.signal, caller]) : writeLifetime.signal
    clearTimeout(e.timer)
    return serialize(e, async () => {
      if (disposed) throw Error('Draft view closed')
      signal.throwIfAborted()
      if (e.conflictBase !== undefined) throw conflict()
      try {
        if (!e.saved) {
          const baseline = await get(key, signal)
          if (baseline.revision !== 0) throw conflict()
          e.saved = baseline
        }
        const pending = uploads.current(key)
        const uploadsFile = (file: File) => !refs.has(file) && !nativeAttachmentPath(file) && !sessionRef(key, file)
        if (pending?.cancelling || (pending && !pending.file && !input.files.some(uploadsFile))) throw new UploadInterrupted()
        const images: ImageRef[] = []
        for (const file of input.files) {
          if (nativeAttachmentPath(file)) continue
          const resource = sessionRef(key, file)
          if (resource) { images.push(resource); continue }
          const known = refs.get(file)
          if (known?.key === key && e.saved.images.some(image => image.hash === known.ref.hash)) { images.push(known.ref); continue }
          // A restored metadata-only file is not an empty upload.
          if (file.size !== attachmentSize(file)) throw Error('The saved attachment is no longer available; reselect the original file.')
          if (e.current && !e.current.files.includes(file)) throw new UploadInterrupted()
          e.saved = await uploads.draft(key, e.saved.revision, file, signal)
          const ref = e.saved.images.at(-1)
          if (!ref) throw Error('Attachment upload did not return a reference')
          refs.set(file, { key, ref }); images.push(ref)
          if (e.dirty) remember(key, e)
        }
        if (input.text !== e.saved.text || JSON.stringify(input.quote || null) !== JSON.stringify(e.saved.quote || null) || JSON.stringify(images) !== JSON.stringify(e.saved.images) || JSON.stringify(paths) !== JSON.stringify(e.saved.paths ?? []) || e.saved.revision === 0) {
          e.saved = await client.request<Saved>(path(key), { method: 'PUT', body: JSON.stringify({ revision: e.saved.revision, text: input.text, quote: input.quote, images, ...(paths.length || e.saved.paths?.length ? { paths } : {}) }), signal })
        }
        signal.throwIfAborted()
        if (sameInput(e.current,input) || !e.current) { e.current = input; e.dirty = false }
        if (e.dirty) remember(key, e)
        else { forget(key); e.legacy?.(); e.legacy = undefined }
        status(key, 'idle')
        return { key, revision: e.saved.revision, images }
      } catch (cause) {
        if (cause instanceof UploadInterrupted) {
          // 409 can be an offset/storage change rather than a draft conflict.
          if (!(cause.cause instanceof VistaAPIError && cause.cause.status === 409) || signal.aborted) throw cause
          const latest = await get(key, signal).catch(() => undefined)
          if (latest && e.saved && latest.revision !== e.saved.revision && !signal.aborted) {
            e.conflictBase = e.saved.revision
            status(key, 'conflict')
          }
          throw cause
        }
        if (!disposed) {
          if (cause instanceof VistaAPIError && cause.status === 409) e.conflictBase = e.saved?.revision ?? 0
          if (e.dirty) remember(key, e)
          status(key, e.conflictBase === undefined ? 'saveFailed' : 'conflict')
        }
        throw cause
      }
    })
  }
  function sent(key: string, sentRevision: number, input: DraftInput) {
    const e = entry(key)
    // An accepted send either clears this revision or leaves a newer one.
    // A response with the old revision can never refill the composer.
    e.sentThrough = Math.max(e.sentThrough ?? 0, sentRevision)
    if ((e.saved?.revision ?? 0) > sentRevision || (e.current && !sameInput(e.current,input))) return
    if (e.saved?.revision === sentRevision) e.saved = undefined
    e.current = { text: '', quote: null, files: [] }
    e.dirty = false
    clearTimeout(e.timer)
    forget(key)
    if (currentKey.value === key) apply(key, e.current)
    void refresh(key)
  }
  // A workspace switch unmounts this editor. Commit only dirty drafts, including
  // their in-memory attachments, without waiting for an obsolete view read.
  async function flush() {
    const pending = [...entries].flatMap(([key, e]) => e.dirty && e.current ? [{ key, input: e.current }] : [])
    if (!pending.length) return
    readView.abort()
    readView = new AbortController()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(Error('Draft save timed out')), 5000)
    const deadline = new Promise<void>(resolve => {
      controller.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    try { await Promise.race([Promise.allSettled(pending.map(({ key, input }) => save(key, input, controller.signal))), deadline]) }
    finally { clearTimeout(timer); controller.abort() }
    // Failed or conflicting text can be recovered in this tab. Unsaved files
    // cannot be recovered after unmount, so keep that editor open instead.
    if ([...entries].some(([key, e]) => e.dirty && (e.current?.files.length || !remember(key, e)))) {
      throw Error('Draft could not be retained when switching workspaces')
    }
  }
  return { phase, uploads: { ...uploads, cancel }, sessionFile, sessionRef, beginComposition, change, select, refresh, save, sent, flush, dispose: () => {
    disposed = true
    composing = undefined
    writeLifetime.abort()
    readView.abort()
    for (const e of entries.values()) clearTimeout(e.timer)
    entries.clear()
  } }
}
