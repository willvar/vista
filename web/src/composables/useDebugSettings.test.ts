import test from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, nextTick, ref } from 'vue'
import { VistaAPIError, type DebugSettings, type DiagnosticStorageStats, type StateTopic, type VistaClient, type WorkspaceSnapshots } from '@vista/client'
import { formatDiagnosticBytes, useDebugSettings } from './useDebugSettings.ts'

test('formatDiagnosticBytes formats B, KiB, and MiB boundaries cleanly', () => {
  assert.equal(formatDiagnosticBytes(0), '0 B')
  assert.equal(formatDiagnosticBytes(512), '512 B')
  assert.equal(formatDiagnosticBytes(2048), '2.0 KiB')
  assert.equal(formatDiagnosticBytes(128 * 1024 * 1024), '128.0 MiB')
})

test('useDebugSettings loads, saves, clears, and preserves unsaved toggle across live diagnostic updates', async () => {
  const stats: DiagnosticStorageStats = { records: 2, bytes: 4096, maxBytes: 128 << 20, maxRecords: 256, retentionDays: 7 }
  let state: DebugSettings = { enabled: false, revision: 'off', diagnostics: stats }
  const requests: string[] = []
  const savedCallbacks: boolean[] = []
  let clearedCount = 0
  let subscriber: ((topics: StateTopic[], signal: AbortSignal, snapshots: WorkspaceSnapshots, revisions: Record<StateTopic, number>) => Promise<void>) | undefined

  const client = {
    request: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const method = (init?.method || 'GET').toUpperCase()
      requests.push(`${method} ${path}`)
      if (method === 'GET' && path === '/debug') return structuredClone(state) as T
      if (method === 'PUT' && path === '/debug') {
        const body = JSON.parse(String(init?.body))
        assert.deepEqual(body, { enabled: true, revision: 'off' })
        state = { ...state, enabled: body.enabled, revision: 'on' }
        return structuredClone(state) as T
      }
      if (method === 'DELETE' && path === '/diagnostics') {
        state = { ...state, diagnostics: null }
        return { diagnostics: null } as T
      }
      throw new Error(`Unexpected ${method} ${path}`)
    },
  } as unknown as VistaClient

  const stateSync = {
    subscribe(_topics: StateTopic[], receive: NonNullable<typeof subscriber>) {
      subscriber = receive
      return () => { subscriber = undefined }
    },
  }

  const open = ref(false)
  const status = ref({ debugMode: false, debugRevision: 'off' })
  const scope = effectScope()
  const model = scope.run(() => useDebugSettings({
    client,
    stateSync,
    open,
    status,
    onSaved: value => savedCallbacks.push(value),
    onCleared: () => { clearedCount++ },
  }))!

  try {
    assert.equal(requests.length, 0)
    open.value = true
    await nextTick()
    await nextTick()
    assert.equal(model.ready.value, true)
    assert.equal(model.enabled.value, false)
    assert.equal(model.dirty.value, false)
    assert.equal(model.diagnostics.value?.records, 2)

    // Mark toggle dirty, then deliver a live diagnostics SSE revision update:
    // storage stats refresh while the user's unsaved toggle draft stays intact.
    model.enabled.value = true
    assert.equal(model.dirty.value, true)
    state = { ...state, diagnostics: { ...stats, records: 3, bytes: 8192 } }
    const revisions = { diagnostics: 1 } as Record<StateTopic, number>
    await subscriber?.(['diagnostics'], new AbortController().signal, {}, revisions)
    await subscriber?.(['diagnostics'], new AbortController().signal, {}, { diagnostics: 2 } as Record<StateTopic, number>)
    assert.equal(model.diagnostics.value?.records, 3)
    assert.equal(model.enabled.value, true)
    assert.equal(model.dirty.value, true)

    // A failed scan in a live refresh must neither turn usage into zero nor lock an editor.
    state = { ...state, diagnostics: null }
    await subscriber?.(['diagnostics'], new AbortController().signal, {}, { diagnostics: 3 } as Record<StateTopic, number>)
    assert.equal(model.diagnostics.value, null)
    assert.equal(model.ready.value, true)
    assert.equal(model.dirty.value, true)
    assert.equal(await model.save(), true)
    assert.deepEqual(savedCallbacks, [true])
    assert.equal(model.dirty.value, false)

    // Successful clear does not depend on obtaining new counters.
    assert.equal(await model.clearDiagnostics(), true)
    assert.equal(clearedCount, 1)
    assert.equal(model.diagnostics.value, null)
    assert.equal(model.clearError.value, '')
    // Subsequent SSE refresh recovers authoritative usage without affecting the setting.
    state = { ...state, diagnostics: { ...stats, records: 0, bytes: 0 } }
    await subscriber?.(['diagnostics'], new AbortController().signal, {}, { diagnostics: 4 } as Record<StateTopic, number>)
    assert.deepEqual(model.diagnostics.value, { ...stats, records: 0, bytes: 0 })
    assert.ok(requests.includes('PUT /debug'))
    assert.ok(requests.includes('DELETE /diagnostics'))
    status.value = { debugMode: false, debugRevision: 'off-2' }
    assert.equal(model.enabled.value, false)
    assert.equal(model.settings.value?.revision, 'off-2')
    assert.deepEqual(requests, ['GET /debug', 'GET /debug', 'GET /debug', 'PUT /debug', 'DELETE /diagnostics', 'GET /debug'])
  } finally {
    scope.stop()
  }
})

test('debug edits survive a stale revision and a delayed save cannot undo newer status', async t => {
  const diagnostics = { records: 0, bytes: 0, maxBytes: 128 << 20, maxRecords: 256, retentionDays: 7 }
  const status = ref({ debugMode: false, debugRevision: 'a' })
  let remote = { enabled: false, revision: 'a', diagnostics }
  const writes: string[] = []
  let resolveSave!: (settings: DebugSettings) => void
  const response = new Promise<DebugSettings>(resolve => { resolveSave = resolve })
  const client = {
    async request(_path: string, init?: RequestInit) {
      if (init?.method !== 'PUT') return remote
      const { revision } = JSON.parse(String(init.body))
      writes.push(revision)
      if (revision !== remote.revision) throw new VistaAPIError('changed', 409)
      return response
    },
  } as VistaClient
  const scope = effectScope()
  t.after(() => scope.stop())
  const model = scope.run(() => useDebugSettings({ client, open: ref(true), status,
    stateSync: { subscribe: () => () => {} }, onSaved: () => assert.fail('stale response published'),
  }))!
  await nextTick()
  model.enabled.value = true
  remote = { ...remote, revision: 'b' }
  assert.equal(await model.save(), false)
  assert.equal(model.conflict.value, true)
  assert.equal(model.enabled.value, true)
  assert.equal(model.dirty.value, true)
  assert.equal(await model.save(), false)
  assert.deepEqual(writes, ['a'])
  await model.load()
  assert.equal(model.conflict.value, false)
  assert.equal(model.enabled.value, false)
  model.enabled.value = true
  const saving = model.save()
  status.value = { debugMode: true, debugRevision: 'c' }
  status.value = { debugMode: false, debugRevision: 'd' }
  resolveSave({ enabled: true, revision: 'c', diagnostics })
  await saving
  assert.deepEqual(writes, ['a', 'b'])
  assert.equal(model.enabled.value, false)
  assert.equal(model.settings.value?.revision, 'd')
})
