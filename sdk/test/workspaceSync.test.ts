import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkspaceSync, stateTopics, type StateConnection, type StateTopic, type WorkspaceSnapshots } from '../dist/workspaceSync.js'
import type { ServerStatus } from '../dist/types.js'
import { createVistaClient } from '../dist/vista.js'

const encoder = new TextEncoder()
function fixture(interests?: (id: string, topics: StateTopic[], timezone: string) => Promise<void>) {
  const sinks: ReadableStreamDefaultController<Uint8Array>[] = []
  const connections: StateConnection[] = []
  const metrics: ServerStatus[] = []
  const flags: boolean[] = []
  const client = createVistaClient({ fetch: async (path, init) => {
    assert.ok(init?.signal)
    if (path === '/api/events/subscriptions') {
      assert.equal(init.method, 'PUT')
      const { id, topics, timezone } = JSON.parse(String(init.body))
      await interests?.(id, topics, timezone)
      return new Response(null, { status: 204 })
    }
    assert.match(String(path), /^\/api\/events(?:\?metrics=1)?$/)
    flags.push(path === '/api/events?metrics=1')
    const body = new ReadableStream<Uint8Array>({ start(sink) { sinks.push(sink); init.signal!.addEventListener('abort', () => { try { sink.close() } catch {} }, { once: true }) } })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
  } })
  const sync = createWorkspaceSync({ client,
    status: value => connections.push(value), metrics: value => metrics.push(value), reconnectDelayMs: 1,
  })
  const point = (changes: Record<string, number> = {}, epoch = 'server-a', index = sinks.length - 1, snapshots: WorkspaceSnapshots & { subscriptionId?: string } = {}) => {
    const revisions = Object.fromEntries(stateTopics.map(topic => [topic, changes[topic] ?? 0]))
    sinks[index]!.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify({ epoch, revisions, ...snapshots })}\n\n`))
  }
  return { sync, sinks, connections, metrics, flags, point }
}

test('view interests are batched and released without reconnecting or rereading workspace state', async t => {
  const sent: string[][] = [], ids: string[] = []
  const f = fixture(async (id, topics, timezone) => { ids.push(id); sent.push(topics); assert.ok(timezone) })
  t.after(() => f.sync.stop())
  let coreReads = 0
  f.sync.subscribe(['sessions', 'models', 'status'], async () => { coreReads++ })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point({}, 'server-a', 0, { subscriptionId: 'first' })
  await until(() => sent.length === 1 && coreReads === 1)
  const closeStorage = f.sync.subscribe(['storage'], async () => {})
  const closeStatistics = f.sync.subscribe(['statistics'], async () => {})
  await until(() => sent.length === 2)
  assert.deepEqual(sent[1], ['models', 'sessions', 'statistics', 'status', 'storage'])
  closeStorage(); closeStatistics()
  await until(() => sent.length === 3)
  assert.deepEqual(sent[2], ['models', 'sessions', 'status'])
  assert.equal(f.sinks.length, 1); assert.equal(coreReads, 1)
  f.sync.reconnect(); await until(() => f.sinks.length === 2)
  f.point({}, 'server-a', 1, { subscriptionId: 'second' })
  await until(() => sent.length === 4)
  assert.deepEqual(ids, ['first', 'first', 'first', 'second'])
})

test('interest updates are serialized so a delayed open cannot undo a later close', async t => {
  const sent: string[][] = []
  let release!: () => void
  const f = fixture(async (_, topics) => {
    sent.push(topics)
    if (topics.includes('storage')) await new Promise<void>(resolve => { release = resolve })
  })
  t.after(() => f.sync.stop())
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point({}, 'server-a', 0, { subscriptionId: 'first' })
  await until(() => sent.length === 1)
  const close = f.sync.subscribe(['storage'], async () => {})
  await until(() => sent.length === 2)
  close(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent.length, 2)
  release(); await until(() => sent.length === 3)
  assert.deepEqual(sent[2], [])
  assert.equal(f.sinks.length, 1)
})
async function until(condition: () => boolean) {
  const deadline = Date.now() + 1000
  while (!condition()) { if (Date.now() > deadline) assert.fail('condition timed out'); await new Promise(resolve => setTimeout(resolve, 1)) }
}

test('one state stream refreshes changed subscriptions and unchanged heartbeats make no reads', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  const reads: string[][] = []
  f.sync.subscribe(['sessions', 'models'], async topics => { reads.push(topics) })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => reads.length === 1)
  assert.deepEqual(reads, [['sessions', 'models']])
  f.point(); f.point(); f.point({ models: 2 })
  await until(() => reads.length === 2)
  assert.deepEqual(reads[1], ['models'])
  assert.equal(f.sinks.length, 1)
})

test('reconnection and a new server epoch reconcile subscribed state even at unchanged revisions', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  let reads = 0
  f.sync.subscribe(['sessions'], async () => { reads++ })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => reads === 1)
  f.sync.reconnect(); await until(() => f.sinks.length === 2)
  f.point(); await until(() => reads === 2)
  f.point({}, 'server-b'); await until(() => reads === 3)
})

test('a failed refresh is retried through stream recovery without accepting its checkpoint', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  let reads = 0
  f.sync.subscribe(['catalog'], async () => { if (++reads === 1) throw new Error('temporary read failure') })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => f.sinks.length === 2)
  assert.ok(f.connections.some(value => value.phase === 'error'))
  f.point(); await until(() => f.connections.at(-1)?.phase === 'ready')
  assert.equal(reads, 2)
})

test('metrics use the shared stream and enabling debug replaces its single connection', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  let reads = 0
  f.sync.subscribe(['status'], async () => { reads++ })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => reads === 1)
  f.sync.setMetrics(true); await until(() => f.sinks.length === 2)
  const value = { state: 'running', sessions: {}, workerMetrics: [], sampledAt: '2026-10-25T00:00:00Z' } as unknown as ServerStatus
  f.sinks[1]!.enqueue(encoder.encode(`event: metrics\ndata: ${JSON.stringify(value)}\n\n`))
  await until(() => f.metrics.length === 1)
  assert.deepEqual(f.flags, [false, true])
  assert.equal(reads, 1)
})

test('unsubscribing cancels a pending component read without breaking other subscriptions', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  let reading = false, canceled = false
  const stop = f.sync.subscribe(['storage'], async (_, signal) => {
    reading = true
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => { canceled = true; reject(signal.reason) }, { once: true }))
  })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => reading)
  stop(); await until(() => f.connections.at(-1)?.phase === 'ready')
  assert.equal(canceled, true)
  assert.equal(f.sinks.length, 1)
})

test('pushed snapshots replace changed metadata reads while unchanged heartbeats do not reapply them', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  const reads: string[] = [], applied: WorkspaceSnapshots[] = []
  f.sync.subscribe(['sessions', 'status'], async (topics, _, snapshots) => {
    for (const topic of topics) if (!snapshots[topic as keyof WorkspaceSnapshots]) reads.push(topic)
    applied.push(snapshots)
  })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => applied.length === 1)
  assert.deepEqual(reads, ['sessions', 'status'])
  const pushed: WorkspaceSnapshots = { sessions: { items: [], throughSequences: {} },
    status: { state: 'running', debugMode: true, debugRevision: 'enabled-1', sessions: {}, workerMetrics: [], sampledAt: '2026-10-25T00:00:00Z' } as unknown as ServerStatus }
  f.point({ sessions: 1, status: 1 }, 'server-a', 0, pushed)
  await until(() => applied.length === 2)
  const settled = f.connections.length
  f.point({ sessions: 1, status: 1 })
  f.point({ sessions: 1, status: 1, models: 1 })
  await until(() => f.connections.length === settled + 2)
  assert.equal(applied.length, 2)
  assert.deepEqual(applied[1].sessions, pushed.sessions)
  assert.deepEqual(applied[1].status, pushed.status)
  assert.deepEqual(reads, ['sessions', 'status'])
})

test('a heartbeat covering a missed payload requests only the affected snapshot', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  const reads: string[][] = []
  f.sync.subscribe(['sessions', 'status'], async (topics, _, snapshots) => {
    reads.push(topics.filter(topic => !snapshots[topic as keyof WorkspaceSnapshots]))
  })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => reads.length === 1)
  // The server already sent the payload, but delivery lost it. Its next
  // revision-only heartbeat must still repair the browser's unchanged cursor.
  f.point({ sessions: 2 }); await until(() => reads.length === 2)
  assert.deepEqual(reads, [['sessions', 'status'], ['sessions']])
  assert.equal(f.sinks.length, 1)
})

test('invalid pushed data cannot accept a checkpoint and reconnects for snapshot recovery', async t => {
  for (const snapshots of [
    { sessions: { items: [{ id: 's', title: 'Missing boundary' }], throughSequences: {} } },
    { status: { state: 'running', sessions: {}, workerMetrics: [], sampledAt: 'invalid' } },
  ]) {
    const f = fixture(); t.after(() => f.sync.stop())
    let reads = 0
    f.sync.subscribe(['sessions', 'status'], async () => { reads++ })
    f.sync.start(); await until(() => f.sinks.length === 1)
    f.point(); await until(() => reads === 1)
    f.point({ sessions: 1, status: 1 }, 'server-a', 0, snapshots as WorkspaceSnapshots)
    await until(() => f.sinks.length === 2)
    assert.equal(reads, 1)
    assert.ok(f.connections.some(value => value.phase === 'error'))
    f.point({ sessions: 1, status: 1 }); await until(() => reads === 2)
    assert.equal(f.connections.at(-1)?.phase, 'ready')
    f.sync.stop()
  }
})

test('all small settings payloads are delivered directly and replayed to a newly opened view', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => f.connections.at(-1)?.phase === 'ready')
  const snapshots: WorkspaceSnapshots = {
    models: { default: '', models: [] }, catalog: { revision: 'catalog', modelCount: 1, providerCount: 1 },
    providerLogins: [{ id: 'login', status: 'connected' }],
    mcp: { servers: [], maxServers: 4, defaultDirectory: '/workspace', logins: [] },
    storage: { phase: 'idle', deletedBytes: 2, deletedCount: 1, config: {
      current: { kind: 's3', hasCredentials: true }, activePresetId: 'archive', revision: 'storage-rev',
      presets: [{ id: 'archive', name: 'Archive', kind: 's3', endpoint: 'https://storage.example', bucket: 'media', hasCredentials: true }],
      targetPresetId: '', migration: { id: 'move', phase: 'syncing', copiedCount: 0, copiedBytes: 0 },
    } },
  }
  const revisions = Object.fromEntries(['models', 'catalog', 'provider-login', 'mcp', 'storage'].map(topic => [topic, 1]))
  f.point(revisions, 'server-a', 0, snapshots)
  await until(() => f.sync.snapshot()?.catalog?.revision === 'catalog')
  const delivered: WorkspaceSnapshots[] = []
  f.sync.subscribe(['models', 'catalog', 'provider-login', 'mcp', 'storage'], async (_, __, value) => { delivered.push(value) })
  await until(() => delivered.length === 1)
  for (const key of Object.keys(snapshots)) assert.deepEqual(delivered[0]![key as keyof WorkspaceSnapshots], snapshots[key as keyof WorkspaceSnapshots])
  f.point(revisions)
  await until(() => f.connections.at(-1)?.phase === 'ready')
  assert.equal(delivered.length, 1)
  assert.equal(f.sinks.length, 1)
})

test('a new subscriber serializes its initial read with arriving checkpoints', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => f.connections.at(-1)?.phase === 'ready')
  let reads = 0, release: (() => void) | undefined
  f.sync.subscribe(['skills'], async () => {
    reads++
    if (reads === 1) await new Promise<void>(resolve => { release = resolve })
  })
  await until(() => !!release)
  f.point(); f.point({ skills: 1 })
  release!()
  await until(() => reads === 2)
  assert.equal(f.sinks.length, 1)
})

test('a missing changed payload invalidates the cached value before a view reopens', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point({ models: 1 }, 'server-a', 0, { models: { default: 'old', models: [] } })
  await until(() => f.sync.snapshot()?.models?.default === 'old')
  f.point({ models: 2 })
  await until(() => f.sync.snapshot()?.models === undefined)
  let initialReads = 0
  f.sync.subscribe(['models'], async (_, __, snapshot) => { if (!snapshot.models) initialReads++ })
  await until(() => initialReads === 1)
  assert.equal(f.sinks.length, 1)
})

test('diagnostic patches carry their revision coverage and unchanged heartbeats do not repeat them', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  const applied: WorkspaceSnapshots[] = []
  const revisions: number[] = []
  f.sync.subscribe(['diagnostics'], async (_, __, snapshot, revision) => { applied.push(snapshot); revisions.push(revision.diagnostics) })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => applied.length === 1)
  const record = { id: 'call', sessionId: 's', runId: 'r', provider: 'mock', protocol: 'chat', model: 'fixture', startedAt: '2026-10-25T00:00:00Z', durationMs: 1, truncated: false }
  f.point({ diagnostics: 1 }, 'server-a', 0, { diagnostics: { after: 0, through: 1, records: [record] } })
  await until(() => applied.length === 2)
  f.point({ diagnostics: 1 })
  await until(() => f.connections.at(-1)?.phase === 'ready')
  assert.equal(applied.length, 2)
  assert.deepEqual(applied[1]!.diagnostics?.records, [record])
  assert.deepEqual(revisions, [0, 1])
})

test('scheduled task snapshots reuse the last revision and recover on a new instance', async t => {
  const sent: string[][] = []
  const f = fixture(async (_, topics) => { sent.push(topics) })
  t.after(() => f.sync.stop())
  const versions: (string | undefined)[] = []
  const close = f.sync.subscribe(['schedules'], async (_, __, point) => { versions.push(point.schedules?.version) })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point({ schedules: 1 }, 'a', 0, { subscriptionId: 'first', schedules: { items: [], version: 'a:1' } })
  await until(() => versions.length === 1 && sent.length === 1)
  assert.deepEqual(sent[0], ['schedules'])
  f.point({ schedules: 1 }, 'a', 0)
  assert.equal(f.sync.snapshot()?.schedules?.version, 'a:1')
  f.point({ schedules: 2 }, 'a', 0)
  await until(() => versions.length === 2)
  assert.deepEqual(versions, ['a:1', undefined]) // Read the bounded HTTP snapshot only when omitted.
  f.sync.reconnect(); await until(() => f.sinks.length === 2)
  f.point({ schedules: 1 }, 'b', 1, { subscriptionId: 'second', schedules: { items: [], version: 'b:1' } })
  await until(() => versions.length === 3 && sent.length === 2)
  close(); await until(() => sent.length === 3)
  assert.deepEqual(versions, ['a:1', undefined, 'b:1'])
  assert.deepEqual(sent[2], [])
})

test('delegation and HTML replies share a scoped snapshot discarded across gaps and reconnects', async t => {
  const interests: StateTopic[][] = []
  const f = fixture(async (_, topics) => { interests.push(topics) })
  t.after(() => f.sync.stop())
  const values: WorkspaceSnapshots['agentSettings'][] = []
  const close = f.sync.subscribe(['agent-settings'], async (_, __, point) => { values.push(point.agentSettings) })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point({}, 'server-a', 0, { subscriptionId: 'first' })
  await until(() => interests.length === 1 && values.length === 1)
  assert.deepEqual(interests[0], ['agent-settings'])
  const first = { delegationEnabled: false, htmlReplies: true, version: 'server-a:1' }
  const next = { delegationEnabled: true, htmlReplies: false, version: 'server-a:4' }
  f.point({ 'agent-settings': 1 }, 'server-a', 0, { agentSettings: first })
  await until(() => values.length === 2)
  f.point({ 'agent-settings': 1, skills: 1 })
  await until(() => f.connections.filter(value => value.phase === 'ready').length === 3)
  assert.deepEqual(f.sync.snapshot()?.agentSettings, first)
  f.point({ 'agent-settings': 3 })
  await until(() => values.length === 3)
  assert.deepEqual(values, [undefined, first, undefined])
  f.point({ 'agent-settings': 4 }, 'server-a', 0, { agentSettings: next })
  await until(() => values.length === 4)
  f.sinks[0]!.close(); await until(() => f.sinks.length === 2)
  f.point({}, 'server-b', 1, { subscriptionId: 'second' })
  await until(() => interests.length === 2 && values.length === 5)
  const legacy = { htmlReplies: true, version: 'server-b:1' }
  f.point({ 'agent-settings': 1 }, 'server-b', 1, { agentSettings: legacy })
  await until(() => values.length === 6)
  assert.deepEqual(values, [undefined, first, undefined, next, undefined, legacy])
  close(); await until(() => interests.length === 3)
  assert.deepEqual(interests[2], [])
})

test('agent settings reject malformed values and mismatched revisions', async t => {
  const valid = { delegationEnabled: true, htmlReplies: false, version: 'server-a:1' }
  for (const agentSettings of [
    null, { version: valid.version }, { ...valid, htmlReplies: 'false' }, { ...valid, version: 'server-a:0' },
    ...[null, 'true', 1].map(delegationEnabled => ({ ...valid, delegationEnabled })),
  ]) {
    const f = fixture(); t.after(() => f.sync.stop())
    const values: (boolean | undefined)[] = []
    f.sync.subscribe(['agent-settings'], async (_, __, point) => { values.push(point.agentSettings?.htmlReplies) })
    f.sync.start(); await until(() => f.sinks.length === 1)
    f.point({ 'agent-settings': 1 }, 'server-a', 0, { agentSettings } as WorkspaceSnapshots)
    await until(() => f.sinks.length === 2)
    assert.ok(f.connections.some(value => value.error?.includes('Invalid agent settings snapshot')))
    assert.deepEqual(values, [])
    f.point({ 'agent-settings': 1 }, 'server-a', 1, { agentSettings: valid })
    await until(() => values.length === 1)
    assert.deepEqual(values, [false])
    f.sync.stop()
  }
})

test('workspace registry updates are scoped and only reused at the same revision', async t => {
  const interests: string[][] = []
  const f = fixture(async (_, topics) => { interests.push(topics) })
  t.after(() => f.sync.stop())
  const updated: Array<WorkspaceSnapshots['workspaces']> = []
  const stop = f.sync.subscribe(['workspaces'], async (_, __, point) => { updated.push(point.workspaces) })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point({}, 'server-a', 0, { subscriptionId: 'current' })
  await until(() => updated.length === 1 && interests.length === 1)
  assert.deepEqual(interests[0], ['workspaces'])
  assert.equal(updated[0], undefined, 'initial checkpoint needs HTTP calibration')
  const list = [{ id: 'default', name: '' }, { id: 'new', name: 'Research', icon: 'book' }]
  f.point({ workspaces: 1 }, 'server-a', 0, { workspaces: list })
  await until(() => updated.length === 2)
  f.point({ workspaces: 1, models: 1 })
  await until(() => f.sync.snapshot()?.workspaces !== undefined)
  assert.deepEqual(f.sync.snapshot()?.workspaces, list)
  f.point({ workspaces: 2, models: 1 })
  await until(() => updated.length === 3)
  assert.equal(updated[2], undefined, 'a revision without its payload must not reuse deleted entries')
  stop(); await until(() => interests.length === 2)
  assert.deepEqual(interests[1], [])
})

test('the current SDK reconciles legacy registry revisions and interests', async t => {
  const interests: string[][] = []
  const f = fixture(async (_, topics) => { interests.push(topics) })
  t.after(() => f.sync.stop())
  const seen: number[] = []
  f.sync.subscribe(['workspaces', 'agent-settings'], async (_, __, ___, revisions) => { seen.push(revisions.workspaces) })
  f.sync.start(); await until(() => f.sinks.length === 1)
  const revisions = Object.fromEntries(stateTopics.filter(topic => topic !== 'workspaces' && topic !== 'agent-settings').map(topic => [topic, 0]))
  const write = (rev: number) => f.sinks[0]!.enqueue(encoder.encode(
    `event: state\ndata: ${JSON.stringify({ epoch: 'old', subscriptionId: 'legacy', revisions: { ...revisions, profiles: rev } })}\n\n`))
  write(5); await until(() => seen.length === 1 && interests.length === 1)
  write(6); await until(() => seen.length === 2)
  assert.deepEqual(seen, [5, 6]); assert.deepEqual(interests[0], ['profiles'])
})

test('storage capacity follows snapshot changes without reads on heartbeats; gaps request recovery', async t => {
  const f = fixture(); t.after(() => f.sync.stop())
  const values: (number | undefined)[] = []
  f.sync.subscribe(['storage'], async (_, __, snapshots) => { values.push(snapshots.storage?.capacity?.availableBytes) })
  f.sync.start(); await until(() => f.sinks.length === 1)
  f.point(); await until(() => values.length === 1)
  f.point({ storage: 1 }, 'server-a', 0, { storage: { phase: 'idle', deletedCount: 0, deletedBytes: 0,
    capacity: { configured: true, usedBytes: 3, reservedBytes: 2, availableBytes: 95, limitBytes: 100, emergencyBytes: 1, emergencyTargetBytes: 2 } } })
  await until(() => values.length === 2)
  f.point({ storage: 1 })
  f.point({ storage: 3 })
  await until(() => values.length === 3)
  assert.deepEqual(values, [undefined, 95, undefined])
})
