import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { effectScope, ref } from 'vue'
import { useReplyImageNames } from './useReplyImageNames.ts'

const refFor = (hash: string, name: string) => ({ hash, name, mediaType: 'image/png', bytes: 1 })

test('reply image names coalesce, deduplicate and stay bounded by the visible requests', async t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const batches: string[][] = []
  const requested = Array.from({ length: 65 }, (_, index) => index.toString(16).padStart(64, '0'))
  const names = scope.run(() => useReplyImageNames({
    async request<T>(path: string) {
      const url = new URL(path, 'http://localhost')
      assert.equal(url.pathname, '/sessions/visible/resources/metadata')
      const hashes = url.searchParams.getAll('hash')
      batches.push(hashes)
      return hashes.filter(hash => hash !== requested[1]).map(hash => refFor(hash, 'fixture.png')) as T
    },
  }, () => 'visible'))!
  names.load(requested.slice(0, 40))
  names.load(requested.slice(20))
  await setImmediate()
  assert.deepEqual(batches, [requested.slice(0, 64), requested.slice(64)])
  assert.equal(names.byHash.get(requested[0]!), 'fixture.png')
  assert.equal(names.byHash.get(requested[1]!), null)
  names.load(requested)
  await setImmediate()
  assert.equal(batches.length, 2)
})

test('a late metadata result cannot rename an image in a different conversation', async t => {
  const scope = effectScope()
  t.after(() => scope.stop())
  const session = ref('first')
  const hash = 'c'.repeat(64)
  let firstSignal: AbortSignal | null | undefined
  let finishFirst!: (value: ReturnType<typeof refFor>[]) => void
  const first = new Promise<ReturnType<typeof refFor>[]>(resolve => { finishFirst = resolve })
  const names = scope.run(() => useReplyImageNames({
    async request<T>(path: string, init?: RequestInit) {
      if (path.startsWith('/sessions/first/')) {
        firstSignal = init?.signal
        return await first as T
      }
      return [refFor(hash, 'second.png')] as T
    },
  }, () => session.value))!
  names.load([hash])
  await setImmediate()
  session.value = 'second'
  assert.equal(firstSignal?.aborted, true)
  names.load([hash])
  await setImmediate()
  finishFirst([refFor(hash, 'stale.png')])
  await setImmediate()
  assert.equal(names.byHash.get(hash), 'second.png')
})
