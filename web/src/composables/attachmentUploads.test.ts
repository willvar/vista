import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createVistaClient } from '@vista/client'
import { attachmentUploads, UploadInterrupted } from './attachmentUploads.ts'
import { serviceDrafts } from './serviceDrafts.ts'

test('a draft checkpoint cannot cross a workspace, revision or edit, and expired uploads restart only on retry', async t => {
  const data = new Map<string, string>()
  const storage = { setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k) }
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
  t.after(() => { Reflect.deleteProperty(globalThis, 'sessionStorage') })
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
  const saved = await drafts.save('home', { text: 'use it', quote: null, files })
  assert.deepEqual(saved.images, [image])
})
