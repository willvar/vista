import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { createVistaClient } from '@vista/client'
import { attachmentUploads, UploadInterrupted } from './attachmentUploads.ts'
import { attachmentSize, serviceDrafts } from './serviceDrafts.ts'

function tabStorage(t: TestContext) {
  const data = new Map<string, string>()
  const storage = { setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k) }
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
  t.after(() => { Reflect.deleteProperty(globalThis, 'sessionStorage') })
  return data
}

test('a draft checkpoint cannot cross a workspace, revision or edit, and expired uploads restart only on retry', async t => {
  const data = tabStorage(t)
  const body = 'A'.repeat(1024 * 1024 + 1), file = new File([body], 'log.txt')
  const seen: string[] = [], controller = new AbortController()
  const client = createVistaClient({ fetch: async (url, init) => {
    seen.push(`${init?.method || 'GET'} ${url}`)
    if (init?.method === 'POST') {
      assert.equal(JSON.parse(String(init.body)).sha256, createHash('sha256').update(body).digest('hex'))
      return Response.json({ id: 'abc', bytes: file.size, offset: 0, chunkBytes: 1024 })
    }
    return new Response('', { status: init?.method === 'PATCH' ? 500 : 404 })
  } })
  const send = (workspace = 'blue', revision = 1) => attachmentUploads(client, workspace).draft('home', revision, file, controller.signal)
  await assert.rejects(send(), UploadInterrupted)
  assert.equal(attachmentUploads(client, 'red').current('home'), undefined)
  assert.equal(attachmentUploads(client, 'blue').current('edit:home:x'), undefined)
  await assert.rejects(send('blue', 2), UploadInterrupted)
  assert.equal(seen.length, 2)
  await assert.rejects(send(), UploadInterrupted)
  assert.equal(data.size, 0)
  assert.deepEqual(seen, ['POST /api/drafts/home/uploads', 'PATCH /api/drafts/home/uploads/abc?offset=0', 'GET /api/drafts/home/uploads/abc'])
})

test('an unreadable reselected file leaves the checkpoint ready for another selection', async t => {
  const data = tabStorage(t), file = new File(['abc'], 'notes')
  const sha256 = createHash('sha256').update('abc').digest('hex')
  const checkpoint = JSON.stringify({ id: 'held', name: file.name, bytes: 3, sha256, revision: 1 })
  data.set('vista-upload:home', checkpoint)
  const calls: string[] = []
  const uploads = attachmentUploads(createVistaClient({ fetch: async (_, options) => {
    calls.push(options?.method ?? 'GET')
    if (options?.method === 'POST') return Response.json({ text: '', revision: 2, images: [{ hash: sha256, name: file.name, bytes: 3, mediaType: 'text/plain', referenceOnly: true }] })
    return Response.json({ id: 'held', bytes: 3, offset: 3, chunkBytes: 3 })
  } }), 'default')
  const signal = new AbortController().signal
  const unavailable = new File(['abc'], 'notes')
  unavailable.slice = () => { throw new DOMException('File changed', 'NotReadableError') }
  await assert.rejects(uploads.draft('home', 1, unavailable, signal), UploadInterrupted)
  assert.equal(uploads.current('home')?.notice, 'uploadMismatch')
  assert.equal(data.get('vista-upload:home'), checkpoint)
  await uploads.draft('home', 1, file, signal)
  assert.equal(uploads.current('home'), undefined)
  assert.deepEqual(calls, ['GET', 'POST'])
})

test('a stale checkpoint reports a conflict before reselection when another tab changed the draft', async t => {
  tabStorage(t).set('vista-upload:home', JSON.stringify({ id: 'held', name: 'notes', bytes: 3, sha256: 'a'.repeat(64), revision: 1 }))
  const drafts = serviceDrafts(createVistaClient({ fetch: async () => Response.json({ text: 'newer', images: [], revision: 2 }) }), () => {})
  t.after(() => drafts.dispose())
  await drafts.select('home')
  assert.equal(drafts.uploads.current('home')?.notice, 'uploadConflict')
})

test('saved large images restore as references, never downloaded or re-uploaded as empty files', async t => {
  const image = { name: 'photo.png', bytes: 80 * 1024 * 1024, mediaType: 'image/png', hash: 'f'.repeat(64), referenceOnly: true }
  const client = createVistaClient({ fetch: async (url, init) => {
    assert.equal(url, '/api/drafts/home')
    if (init?.method === 'PUT') assert.deepEqual(JSON.parse(String(init.body)).images, [image])
    return Response.json({ text: '', images: [image], revision: 1 })
  } })
  let files: File[] = []
  const drafts = serviceDrafts(client, (_, value) => { files = value.files })
  t.after(() => drafts.dispose())
  await drafts.select('home')
  assert.equal(files[0]?.size, 0)
  assert.equal(attachmentSize(files[0]!), image.bytes)
  const saved = await drafts.save('home', { text: 'use it', quote: null, files })
  assert.deepEqual(saved.images, [image])
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { resolve, promise }
}

test('cancel during preflight releases the reservation without transmitting a chunk', async () => {
  const started = deferred<void>(), response = deferred<Response>()
  const calls: string[] = []
  const uploads = attachmentUploads(createVistaClient({ fetch: async (url, options) => {
    calls.push(`${options?.method} ${url}`)
    if (options?.method === 'POST') { started.resolve(); return response.promise }
    return new Response(null, { status: 204 })
  } }), 'default')
  const upload = uploads.draft('home', 3, new File(['abc'], 'notes'), new AbortController().signal)
  await started.promise
  const cancel = uploads.cancel('home', { draftKey: 'home', revision: 3 })
  response.resolve(Response.json({ id: 'held', bytes: 3, offset: 0, chunkBytes: 3 }))
  await assert.rejects(upload, UploadInterrupted)
  assert.equal(await cancel, true)
  assert.equal(uploads.current('home'), undefined)
  assert.deepEqual(calls, ['POST /api/drafts/home/uploads', 'DELETE /api/drafts/home/uploads/held'])
})

test('cancel updates the owning draft even if the user changes text and moves to another draft', async t => {
  const deleting = deferred<void>(), release = deferred<Response>()
  const writes: unknown[] = []
  const client = createVistaClient({ fetch: async (_, options) => {
    if (options?.method === 'POST') return Response.json({ id: 'held', bytes: 3, offset: 0, chunkBytes: 3 })
    if (options?.method === 'PATCH') return new Response(null, { status: 503 })
    if (options?.method === 'DELETE') { deleting.resolve(); return release.promise }
    if (options?.method === 'PUT') writes.push(JSON.parse(String(options.body)))
    return Response.json({ revision: 1, text: '', images: [] })
  } })
  let files: File[] = []
  const drafts = serviceDrafts(client, (_, input) => { files = input.files })
  t.after(() => drafts.dispose())
  const input = { text: 'before', quote: null, files: [new File(['abc'], 'notes')] }
  await drafts.select('home')
  drafts.change('home', input)
  await assert.rejects(drafts.save('home', input), UploadInterrupted)
  const cancel = drafts.uploads.cancel('home', { draftKey: 'home', revision: 1 })
  await deleting.promise
  drafts.change('home', { ...input, text: 'after' })
  await drafts.select('other')
  release.resolve(new Response(null, { status: 204 }))
  assert.equal(await cancel, true)
  await drafts.select('home')
  assert.deepEqual(files, [])
  await drafts.flush()
  assert.deepEqual(writes, [{ revision: 1, text: 'after', quote: null, images: [] }])
})

test('a transfer conflict blocks subsequent writes only if the draft revision changed', async t => {
  for (const newer of [false, true]) {
    let revision = 1, puts = 0
    const client = createVistaClient({ fetch: async (_, options) => {
      if (options?.method === 'POST') {
        if (newer) revision++
        return new Response(null, { status: 409 })
      }
      if (options?.method === 'PUT') puts++
      return Response.json({ text: '', images: [], revision })
    } })
    const drafts = serviceDrafts(client, () => {})
    t.after(() => drafts.dispose())
    const input = { text: 'mine', quote: null, files: [new File(['abc'], 'notes')] }
    await drafts.select('home')
    drafts.change('home', input)
    await assert.rejects(drafts.save('home', input), UploadInterrupted)
    assert.equal(drafts.uploads.current('home')?.notice, 'uploadConflict')
    await drafts.uploads.cancel('home', { draftKey: 'home', revision: 1 })
    assert.equal(drafts.phase.value, newer ? 'conflict' : 'idle')
    const save = drafts.save('home', { ...input, files: [] })
    if (newer) await assert.rejects(save, { status: 409 })
    else await save
    assert.equal(puts, newer ? 0 : 1)
  }
})

test('metadata restored for another session cannot become an empty upload', async t => {
  const file = new File([], 'report.pdf')
  const client = createVistaClient({ fetch: async () => Response.json({ text: '', images: [], revision: 0 }) })
  const drafts = serviceDrafts(client, () => {})
  t.after(() => drafts.dispose())
  drafts.sessionFile('other', file, { name: file.name, hash: 'a'.repeat(64), mediaType: 'application/pdf', bytes: 2048 })
  await assert.rejects(drafts.save('home', { text: '', quote: null, files: [file] }), /reselect the original file/)
})
