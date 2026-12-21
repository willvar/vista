import test from 'node:test'
import assert from 'node:assert/strict'
import type { ModelDiagnosticRecord, ModelDiagnosticSummary, VistaClient } from '@vista/client'
import { mergeDiagnosticSummaries, readDiagnosticEvents, readDiagnosticRecord, readDiagnosticRecords } from './modelDiagnostics.ts'

test('diagnostic index updates are scoped, ordered and deduplicated without bodies', () => {
  const a: ModelDiagnosticSummary = { id: 'a', sessionId: 'session', runId: 'run', provider: 'mock', protocol: 'chat', model: 'fixture', startedAt: '2026-10-25T00:00:00Z', durationMs: 10, truncated: false }
  const b = { ...a, id: 'b', startedAt: '2026-10-25T00:00:01Z' }
  const updated = { ...a, durationMs: 20 }
  assert.deepEqual(mergeDiagnosticSummaries([a], [b, updated, { ...b, id: 'foreign', sessionId: 'other' }, { ...b, id: 'other-run', runId: 'other' }], 'session', 'run'), [updated, b])
  assert.equal(a.durationMs, 10)
})

test('diagnostic pages cover long executions, without copying other runs or overview previews', async () => {
  let pages = 0
  const request: VistaClient['request'] = async <T>(path: string): Promise<T> => {
    if (path.endsWith('/overview')) return { firstSequence: 4, throughSequence: 2011,
      events: [{ sequence: 4, kind: 'run_finished', data: { runId: 'r' } }] } as T
    const after = 3 + pages++ * 100
    assert.equal(path, `/sessions/s/event-page?after=${after}&through=2011`)
    return Array.from({ length: Math.min(100, 2011 - after) }, (_, i) => ({
      sequence: after + i + 1, kind: 'tool', data: { runId: after + i === 800 ? 'other' : 'r' },
    })) as T
  }
  const result = await readDiagnosticEvents({ request }, 's', 'r', new AbortController().signal)
  assert.equal(pages, 21)
  assert.equal(result.length, 2007)
  assert.equal(result[0]?.kind, 'tool')
  assert.equal(result[0]?.sequence, 4)
  assert.equal(result.at(-1)?.sequence, 2011)
  assert.ok(result.every(event => event.data.runId === 'r'))
})

test('missing or non-advancing diagnostic pages cannot yield a partial success', async () => {
  for (const page of [[], [{ sequence: 1 }], [{ sequence: 4 }], [{ sequence: 2 }, { sequence: 2 }]]) {
    const request: VistaClient['request'] = async <T>(path: string) =>
      (path.endsWith('/overview') ? { firstSequence: 2, throughSequence: 3 } : page) as T
    await assert.rejects(readDiagnosticEvents({ request }, 's', 'r', new AbortController().signal), /checkpoint|cursor/)
  }
})

test('diagnostic events refresh authoritative checkpoint without cache and include late persisted events', async () => {
  const seenCaches: (RequestCache | undefined)[] = []
  let finished = false
  const request: VistaClient['request'] = async <T>(path: string, options?: RequestInit): Promise<T> => {
    seenCaches.push(options?.cache)
    if (path.endsWith('/overview')) {
      return (finished ? { firstSequence: 10, throughSequence: 14 } : { firstSequence: 10, throughSequence: 11 }) as T
    }
    if (path === '/sessions/s/event-page?after=9&through=11') {
      return [
        { sequence: 10, kind: 'model_request', data: { runId: 'r' } },
        { sequence: 11, kind: 'model_delta', data: { runId: 'r' } },
      ] as T
    }
    if (path === '/sessions/s/event-page?after=9&through=14') {
      return [
        { sequence: 10, kind: 'model_request', data: { runId: 'r' } },
        { sequence: 11, kind: 'model_delta', data: { runId: 'r' } },
        { sequence: 12, kind: 'model_history', data: { runId: 'r' } },
        { sequence: 13, kind: 'context_usage', data: { runId: 'r' } },
        { sequence: 14, kind: 'run_finished', data: { runId: 'r' } },
      ] as T
    }
    throw new Error(`unexpected path: ${path}`)
  }

  const duringRun = await readDiagnosticEvents({ request }, 's', 'r', new AbortController().signal)
  assert.deepEqual(duringRun.map(e => e.kind), ['model_request', 'model_delta'])

  finished = true
  const afterFinish = await readDiagnosticEvents({ request }, 's', 'r', new AbortController().signal)
  assert.deepEqual(afterFinish.map(e => e.kind), ['model_request', 'model_delta', 'model_history', 'context_usage', 'run_finished'])
  assert.ok(seenCaches.every(value => value === 'no-store'))
})

test('diagnostic events handle empty runs and reject missing start checkpoint or aborted signals', async () => {
  let called = 0
  const emptyRequest: VistaClient['request'] = async <T>(path: string): Promise<T> => {
    called++
    assert.equal(path, '/sessions/s/runs/r/overview')
    return { firstSequence: 0, throughSequence: 0 } as T
  }
  assert.deepEqual(await readDiagnosticEvents({ request: emptyRequest }, 's', 'r', new AbortController().signal), [])
  assert.equal(called, 1)

  const missingStart: VistaClient['request'] = async <T>(path: string): Promise<T> =>
    (path.endsWith('/overview') ? { firstSequence: 5, throughSequence: 6 } : [{ sequence: 6, kind: 'run_finished', data: { runId: 'r' } }]) as T
  await assert.rejects(readDiagnosticEvents({ request: missingStart }, 's', 'r', new AbortController().signal), /missing the start/)

  const aborted = new AbortController()
  aborted.abort(new Error('canceled'))
  let abortedCalls = 0
  const neverCall: VistaClient['request'] = async () => { abortedCalls++; throw new Error('should not run') }
  await assert.rejects(readDiagnosticEvents({ request: neverCall }, 's', 'r', aborted.signal), /canceled/)
  assert.equal(abortedCalls, 0)
})

function sampleSummary(id: string, overrides: Partial<ModelDiagnosticSummary> = {}): ModelDiagnosticSummary {
  return {
    id, sessionId: 's', runId: 'r', provider: 'mock', protocol: 'chat', model: 'fixture',
    startedAt: '2026-10-25T00:00:00Z', durationMs: 12, truncated: false, ...overrides,
  }
}

function sampleRecord(id: string, overrides: Partial<ModelDiagnosticRecord> = {}): ModelDiagnosticRecord {
  return { ...sampleSummary(id), exchanges: [], ...overrides }
}

test('readDiagnosticRecord validates scope and exchanges and disables HTTP cache', async () => {
  const seen: { path: string; cache?: RequestCache }[] = []
  const request: VistaClient['request'] = async <T>(path: string, options?: RequestInit): Promise<T> => {
    seen.push({ path, cache: options?.cache })
    return sampleRecord('rec/1', { sessionId: 's/1', runId: 'r/1' }) as T
  }
  const record = await readDiagnosticRecord({ request }, 's/1', 'r/1', 'rec/1', new AbortController().signal)
  assert.equal(record.id, 'rec/1')
  assert.deepEqual(seen, [{ path: '/sessions/s%2F1/runs/r%2F1/diagnostics/rec%2F1', cache: 'no-store' }])

  for (const invalid of [
    sampleRecord('wrong-id'),
    sampleRecord('rec-1', { sessionId: 'other' }),
    sampleRecord('rec-1', { runId: 'other' }),
    { ...sampleSummary('rec-1') },
  ]) {
    const badRequest: VistaClient['request'] = async <T>() => invalid as T
    await assert.rejects(readDiagnosticRecord({ request: badRequest }, 's', 'r', 'rec-1', new AbortController().signal), /Invalid diagnostic record/)
  }
})

test('readDiagnosticRecords fetches a fresh index every call, preserves order, and never returns partial results', async () => {
  let index = [sampleSummary('a'), sampleSummary('b'), sampleSummary('c')]
  const requested: string[] = []
  const request: VistaClient['request'] = async <T>(path: string, options?: RequestInit): Promise<T> => {
    assert.equal(options?.cache, 'no-store')
    requested.push(path)
    if (path === '/sessions/s/runs/r/diagnostics') return index as T
    const id = path.split('/').at(-1)!
    if (!index.some(item => item.id === id)) throw new Error('404 not found')
    return sampleRecord(id) as T
  }

  const first = await readDiagnosticRecords({ request }, 's', 'r', new AbortController().signal)
  assert.deepEqual(first.map(item => item.id), ['a', 'b', 'c'])

  // Simulate retention pruning removing 'a' before a second bundle export.
  index = [sampleSummary('b'), sampleSummary('c')]
  requested.length = 0
  const postPrune = await readDiagnosticRecords({ request }, 's', 'r', new AbortController().signal)
  assert.deepEqual(postPrune.map(item => item.id), ['b', 'c'])
  assert.deepEqual(requested, [
    '/sessions/s/runs/r/diagnostics',
    '/sessions/s/runs/r/diagnostics/b',
    '/sessions/s/runs/r/diagnostics/c',
  ])

  // Reject invalid indexes (duplicate, foreign scope, non-array).
  for (const badIndex of [[sampleSummary('a'), sampleSummary('a')], [sampleSummary('a', { runId: 'other' })], null]) {
    const badRequest: VistaClient['request'] = async <T>() => badIndex as T
    await assert.rejects(readDiagnosticRecords({ request: badRequest }, 's', 'r', new AbortController().signal), /Invalid diagnostic index/)
  }

  // Abort stops sequential reads without fetching remaining bodies.
  const controller = new AbortController()
  const abortReads: string[] = []
  const abortingRequest: VistaClient['request'] = async <T>(path: string): Promise<T> => {
    abortReads.push(path)
    if (path === '/sessions/s/runs/r/diagnostics') return [sampleSummary('b'), sampleSummary('c')] as T
    controller.abort(new Error('closed'))
    return sampleRecord('b') as T
  }
  await assert.rejects(readDiagnosticRecords({ request: abortingRequest }, 's', 'r', controller.signal), /closed/)
  assert.deepEqual(abortReads, ['/sessions/s/runs/r/diagnostics', '/sessions/s/runs/r/diagnostics/b'])

  // A mid-export record disappearance fails the whole read rather than omitting it.
  const disappearingRequest: VistaClient['request'] = async <T>(path: string): Promise<T> =>
    (path === '/sessions/s/runs/r/diagnostics' ? [sampleSummary('b'), sampleSummary('gone')] : path.endsWith('/b') ? sampleRecord('b') : Promise.reject(new Error('404'))) as T
  await assert.rejects(readDiagnosticRecords({ request: disappearingRequest }, 's', 'r', new AbortController().signal), /404/)
})
