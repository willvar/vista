import assert from 'node:assert/strict'
import test from 'node:test'
import { cancelUpload, createVistaClient, messageBecomesFile, uploadFile, VistaAPIError } from '../dist/index.js'

const file = new File(['12345'], 'test.txt'), sha256 = 'a'.repeat(64)
const status = { id: 'part/one', offset: 0, bytes: 5, chunkBytes: 2 }
const ref = { hash: sha256, mediaType: 'text/plain', name: file.name, bytes: 5, referenceOnly: true }

test('session preflight, bounded chunks and completion use the scoped transport and confirmed offsets', async () => {
  const calls: string[] = [], chunks: string[] = [], offsets: number[] = []
  const client = createVistaClient({ baseURL: 'https://vista.example/scope', language: 'fr', fetch: async (url, options) => {
    const path = String(url).split('/scope/api/sessions/a%20b/uploads')[1]
    assert.equal(new Headers(options?.headers).get('X-Vista-Language'), 'fr')
    calls.push(`${options?.method} ${path}`)
    if (!path) {
      assert.deepEqual(JSON.parse(String(options?.body)), { name: file.name, bytes: 5, sha256 })
      return Response.json(status)
    }
    if (path.endsWith('/complete')) return Response.json(ref)
    assert.equal(new Headers(options?.headers).get('Content-Type'), 'application/octet-stream')
    assert.ok(options?.body instanceof Blob)
    chunks.push(await options.body.text())
    return Response.json({ ...status, offset: chunks.join('').length })
  } })
  assert.deepEqual(await uploadFile(client, { sessionId: 'a b' }, file, { sha256, onProgress: s => offsets.push(s.offset) }), ref)
  assert.deepEqual(calls, ['POST ', 'PATCH /part%2Fone?offset=0', 'PATCH /part%2Fone?offset=2', 'PATCH /part%2Fone?offset=4', 'POST /part%2Fone/complete'])
  assert.deepEqual(chunks, ['12', '34', '5'])
  assert.deepEqual(offsets, [0, 2, 4, 5])
})

test('draft pause, digest guard, recovery from the service offset and cancellation', async () => {
  const target = { draftKey: 'home', revision: 7 }, resume = { id: status.id, sha256 }
  const calls: string[] = [], controller = new AbortController()
  const client = createVistaClient({ fetch: async (url, options) => {
    calls.push(`${options?.method ?? 'GET'} ${url}`)
    if (url === '/api/drafts/home/uploads') {
      assert.deepEqual(JSON.parse(String(options?.body)), { name: file.name, bytes: 5, sha256, revision: 7 })
      return Response.json(status)
    }
    if (options?.method === 'DELETE') return new Response(null, { status: 204 })
    if (options?.method === 'PATCH') {
      assert.equal(await (options.body as Blob).text(), '45')
      return Response.json({ ...status, offset: 5 })
    }
    if (options?.method === 'POST') return Response.json({ revision: 8, images: [ref], text: '' })
    return Response.json({ ...status, offset: 3 })
  } })
  await assert.rejects(uploadFile(client, target, file, { signal: controller.signal, sha256, onProgress: () => controller.abort() }), { name: 'AbortError' })
  await assert.rejects(uploadFile(client, target, file, { resume, sha256: 'b'.repeat(64) }), TypeError)
  const draft = await uploadFile(client, target, file, { resume, sha256 })
  assert.equal(draft.revision, 8)
  await cancelUpload(client, target, status.id)
  assert.deepEqual(calls, ['POST /api/drafts/home/uploads', 'GET /api/drafts/home/uploads/part%2Fone',
    'PATCH /api/drafts/home/uploads/part%2Fone?offset=3', 'POST /api/drafts/home/uploads/part%2Fone/complete', 'DELETE /api/drafts/home/uploads/part%2Fone'])
})

test('preflight failures or invalid acknowledgements never trigger blind replay', async () => {
  for (const code of [404, 409, 507, 200]) {
    let calls = 0
    const client = createVistaClient({ fetch: async () => {
      calls++
      return Response.json({ ...status, chunkBytes: 0 }, { status: code })
    } })
    await assert.rejects(uploadFile(client, { sessionId: 's' }, file), e => code === 200 ? /acknowledgement/.test(String(e)) : e instanceof VistaAPIError && e.status === code)
    assert.equal(calls, 1)
  }
})

test('a draft completion must acknowledge this revision and attachment', async () => {
  const target = { draftKey: 'home', revision: 7 }, resume = { id: status.id, sha256 }
  const receipt = { revision: 8, text: '', images: [ref] }
  for (const invalid of [{ revision: 7 }, { revision: 9 }, { images: [] }, { images: [{ ...ref, bytes: 0 }] },
    { images: [{ ...ref, hash: 'b'.repeat(64) }] }, { images: [{ ...ref, name: 'other.txt' }] }]) {
    const client = createVistaClient({ fetch: async (_, options) => Response.json(options?.method === 'POST'
      ? { ...receipt, ...invalid }
      : { ...status, offset: file.size }) })
    await assert.rejects(uploadFile(client, target, file, { resume, sha256 }), /completion/)
  }
})

test('long-message conversion follows UTF-8 bytes including whitespace and escaped local paths', () => {
  const inline = '😀'.repeat(16384)
  assert.equal(messageBecomesFile(inline), false)
  assert.equal(messageBecomesFile(`  ${inline}\n`), true)
  assert.equal(messageBecomesFile(inline + '!'), true)
  const prefix = 'x'.repeat(65536 - Buffer.byteLength('\n\nLocal file attachments (read with tools if needed): ["/a\\u0026b"]'))
  assert.equal(messageBecomesFile(prefix, ['/a&b']), false)
  assert.equal(messageBecomesFile(prefix + 'x', ['/a&b']), true)
})
