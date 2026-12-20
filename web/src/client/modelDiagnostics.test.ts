import test from 'node:test'
import assert from 'node:assert/strict'
import type { ModelDiagnosticSummary, VistaClient } from '@vista/client'
import { mergeDiagnosticSummaries, readDiagnosticEvents } from './modelDiagnostics.ts'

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
