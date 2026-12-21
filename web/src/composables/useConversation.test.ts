import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { effectScope, nextTick, ref, watch } from 'vue'
import { useConversation, welcomeDraftStorageKey, type ConversationOptions } from './useConversation.ts'
import { useInteractionPreferences } from './useInteractionPreferences.ts'
import { useConversationHistory } from './useConversationHistory.ts'
import { displayBodyVersion, createVistaClient } from '@vista/client'
import type { VistaClient, EventStreamOptions, Artifact, Job, CompactionStatus, ConversationSnapshot, QueuedInput, Message, ModelCatalog, OutputView, PendingReply, Session, StreamEvent } from '@vista/client'
import { quoteStoragePrefix, sentMessageBody } from '../state/quotedReply.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (failure: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const session = (id: string): Session => ({ id, title: id, modelKey: 'example', open: true, running: true, executing: false, createdAt: '' })
const message = (id: string, sequence: number, runId: string, role = 'user'): Message => ({ id, sequence, runId, role, content: id, createdAt: '' })
const questionPending = (runId = 'question-run'): PendingReply => ({ runId, kind: 'question', content: 'Pick a choice', questions: [{ question: 'Pick a choice', options: [{ label: 'A' }, { label: 'B' }] }] })

function queueSnapshot(id: string, queuedInputs: QueuedInput[], throughSequence = 1): ConversationSnapshot {
  return { session: { ...session(id), pendingInputCount: queuedInputs.length, inputQueuePaused: queuedInputs.some(item => item.status === 'paused') },
    queuedInputs, throughSequence, messages: [], events: [], hasOlder: false, hasOlderEvents: false }
}


for (const first of ['confirmation', 'delivery']) {
  test(`queued send keeps immediate feedback without resurrection when ${first} arrives first`, async t => {
    const post = deferred<unknown>()
    const input = { id: 'pending', status: 'queued', content: 'Follow-up' }
    const event: StreamEvent = { sequence: 2, kind: 'input_queued', data: input }
    const { conversation, streams, busy } = fixture(t, (path, options) =>
      path.endsWith('/messages') && options?.method === 'POST' ? post.promise : undefined)
    await conversation.selectSession(session('a'))
    conversation.draft.value = input.content
    const sending = conversation.send()
    assert.equal(busy.value, true)
    if (first === 'confirmation') {
      post.resolve({ input, event }); await sending
      assert.equal(busy.value, false, 'HTTP completion must release the existing sender busy state')
      assert.equal(conversation.pendingInputs.value.length, 1, 'Accepted input appears without waiting for SSE')
      assert.equal(conversation.lastEvent.value, 1, 'An acknowledgement cannot skip stream records')
    }
    streams.get('a')!.onEvent(event)
    streams.get('a')!.onEvent({ sequence: 3, kind: 'message', data: { ...message('delivered', 3, 'run'), content: input.content } })
    streams.get('a')!.onEvent({ sequence: 4, kind: 'input_delivered', data: { id: input.id, runId: 'run' } })
    if (first === 'delivery') { post.resolve({ input, event }); await sending }
    assert.equal(conversation.pendingInputs.value.length, 0)
    assert.equal(conversation.messages.value.filter(item => item.id === 'delivered').length, 1)
    assert.equal(conversation.draft.value, '')
    assert.equal(busy.value, false)
  })
}

for (const action of ['edit', 'delete', 'withdraw'] as const) {
  test(`a confirmed queue ${action} cannot be undone by older SSE`, async t => {
    const input = { id: 'pending', status: 'queued', content: 'Original' }
    const updated = { ...input, content: 'Confirmed edit', status: action === 'edit' ? 'queued' : action === 'delete' ? 'deleted' : 'withdrawn' }
    const confirmed: StreamEvent = { sequence: 4, kind: action === 'edit' ? 'input_updated' : 'input_status', data: updated }
    const { conversation, streams } = fixture(t, (path, options) => {
      if (path.endsWith('/snapshot')) return Promise.resolve({ session: { ...session('a'), pendingInputCount: 1 }, queuedInputs: [input], throughSequence: 2,
        messages: [], events: [{ sequence: 2, kind: 'input_queued', data: input }], hasOlder: false, hasOlderEvents: false })
      if (path.includes('/inputs/pending') && options?.method) return Promise.resolve({ input: updated, event: confirmed, images: [] })
    })
    await conversation.selectSession(session('a'))
    const oldDraft = conversation.draft.value
    assert.equal(await conversation.mutateInput(input, action, { content: updated.content }), true)
    const assertConfirmed = () => assert.deepEqual(conversation.pendingInputs.value.map(item => item.content), action === 'edit' ? [updated.content] : [])
    assertConfirmed()
    assert.equal(conversation.lastEvent.value, 2)
    streams.get('a')!.onEvent({ sequence: 3, kind: 'input_updated', data: { ...input, content: 'Older remote edit' } })
    assertConfirmed()
    streams.get('a')!.onEvent(confirmed)
    assertConfirmed()
    if (action === 'withdraw') assert.equal(conversation.draft.value, `${oldDraft}\n\n${updated.content}`, 'SSE replay cannot restore a withdrawn draft twice')
  })
}

test('newer queue events preserve unrelated pending inputs from the transaction snapshot', async t => {
  const old = { id: 'old', status: 'queued', content: 'Old pending input' }
  const { conversation, streams } = fixture(t, path => path.endsWith('/snapshot') ? Promise.resolve({
    session: { ...session('a'), pendingInputCount: 1 }, queuedInputs: [old], throughSequence: 100,
    messages: [], events: [], hasOlder: false, hasOlderEvents: true,
  }) : undefined)
  await conversation.selectSession(session('a'))
  streams.get('a')!.onEvent({ sequence: 101, kind: 'input_queued', data: { id: 'new', status: 'queued', content: 'New input' } })
  assert.deepEqual(conversation.pendingInputs.value.map(item => item.id), ['old', 'new'])
})

test('continuing a failed task preserves drafts and history and sends only once', async t => {
  const pending = deferred<unknown>()
  const posts: { path: string; body: any }[] = []
  const f = fixture(t, (path, options) => {
    if (path.endsWith('/messages') && options?.method === 'POST') {
      posts.push({ path, body: JSON.parse(String(options.body)) })
      return pending.promise
    }
  })
  await f.conversation.selectSession(session('a'))
  const failed = { ...message('failure', 3, 'failed', 'assistant'), failure: true }
  f.conversation.messages.value = [message('original-task', 2, 'failed'), failed]
  f.conversation.activeRunID.value = 'failed'
  f.conversation.selected.value = { ...f.conversation.selected.value!, latestRunStatus: 'failed', executing: false }
  f.conversation.draft.value = 'Keep this unsent draft'
  const failure = { kind: 'execution' as const, runId: 'failed', error: 'HTTP 502' }
  assert.equal(f.conversation.canRetryFailure({ ...failure, runId: 'older' }), false)
  assert.equal(f.conversation.canRetryFailure(failure), true)
  const first = f.conversation.retryFailure(failure)
  await f.conversation.retryFailure(failure)
  assert.equal(posts.length, 1)
  assert.equal(posts[0]!.path, '/sessions/a/messages')
  assert.equal(posts[0]!.body.content, 'retryTaskPrompt')
  assert.equal(posts[0]!.body.replacesMessageId, undefined)
  pending.resolve({ runId: 'continued', message: message('continue', 4, 'continued') })
  await first
  assert.equal(f.conversation.draft.value, 'Keep this unsent draft')
  assert.deepEqual(f.conversation.messages.value.map(m => m.id), ['original-task', 'failure', 'continue'])
  assert.equal(f.conversation.activeRunID.value, 'continued')
  assert.equal(f.refreshes(), 0)
})

test('returning to an evicted window reloads indexes and ignores earlier in-flight bodies', async t => {
  const old = deferred<OutputView>(), fresh = deferred<OutputView>()
  let indexes = 0, bodies = 0
  const { conversation } = fixture(t, path => {
    if (path.includes('/runs/run-a/main-outputs')) { indexes++; return Promise.resolve([]) }
    if (path.includes('/runs/run-a/model-output?')) return ++bodies === 1 ? old.promise : fresh.promise
  })
  await conversation.selectSession(session('a'))
  const reply: Message = { ...message('reply-a', 2, 'run-a', 'assistant'), outputTurn: 1, outputBytes: 12000 }
  conversation.messages.value = [reply]
  await nextTick()
  await conversation.readOutputIndexes(['run-a'])
  const first = conversation.readModelOutput(reply)
  conversation.messages.value = [message('off-window', 3, 'elsewhere')]
  await nextTick()
  conversation.messages.value = [reply]
  await nextTick()
  await conversation.readOutputIndexes(['run-a'])
  const second = conversation.readModelOutput(reply)
  old.resolve({ content: 'stale', offset: 0, nextOffset: 5, availableBytes: 5 })
  await first
  assert.equal(conversation.modelOutput.value[reply.id], undefined)
  assert.equal(conversation.modelOutputLoading.value[reply.id], true)
  const text = 'complete body\n'.repeat(2000)
  fresh.resolve({ content: text, offset: 0, nextOffset: text.length, availableBytes: text.length })
  await second
  assert.equal(indexes, 2)
  assert.equal(bodies, 2)
  assert.equal(conversation.modelOutput.value[reply.id]?.content, text)
})

function fixture(t: TestContext, response?: (path: string, options?: RequestInit) => Promise<unknown> | undefined, onSessionStarted?: ConversationOptions['onSessionStarted']) {
  const saved = new Map([['vista-session-draft:a', 'draft A'], ['vista-session-draft:b', 'draft B']])
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const storage: Storage = {
    get length() { return saved.size },
    clear: () => saved.clear(),
    getItem: key => saved.get(key) ?? null,
    key: index => [...saved.keys()][index] ?? null,
    removeItem: key => { saved.delete(key) },
    setItem: (key, value) => { saved.set(key, value) },
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const sessions = ref([session('a'), session('b')])
  const modelCatalog = ref<ModelCatalog>({ default: 'example', models: [{ key: 'example', provider: 'openai-chat', recognized: true, id: 'model', reasoningOptions: ['low', 'high'] }] })
  const error = ref('')
  const busy = ref(false)
  let refreshes = 0
  const streams = new Map<string, EventStreamOptions>()
  const client: VistaClient = {
    ...createVistaClient({ fetch: async () => { throw new Error('Unexpected request') } }),
    async request<T>(path: string, options?: RequestInit): Promise<T> {
      // Match snapshots by endpoint; contract tests check the actual URL.
      if (path.includes('/snapshot?')) path = path.split('?')[0]!
      const custom = response?.(path, options)
      if (custom) return await custom as T
      if (path === '/sessions') return sessions.value as T
      if (path.endsWith('/snapshot')) {
        const base = path.slice(0, -'/snapshot'.length)
        const [messages, events] = await Promise.all([client.request<Message[]>(`${base}/messages`), client.request<StreamEvent[]>(`${base}/event-page`)])
        return { session: { ...conversation.selected.value, pendingInputCount: 0, inputQueuePaused: false, latestReplySequence: Math.max(0, ...messages.filter(message => message.role === 'assistant').map(message => message.sequence)) },
          throughSequence: Math.max(0, ...messages.map(message => message.sequence), ...events.map(event => event.sequence)),
          messages, events, hasOlder: messages.length === 100, queuedInputs: [], hasOlderEvents: events.length === 100 } as T
      }
      if (path.endsWith('/context')) return null as T
      if (path.endsWith('/messages')) return [message(path.split('/')[2] + '-history', 1, 'history', 'assistant')] as T
      return [] as T
    },
    async *requestStream() { throw new Error('Unexpected streamed request') },
    async image() { throw new Error('Images are not requested in this fixture') },
    async streamEvents(id, options) {
      streams.set(id, options)
      await options.beforeConnect?.()
      if (!options.signal.aborted) await options.onCheckpoint?.({ throughSequence: conversation.lastEvent.value, session: conversation.selected.value! })
    },
  }
  const scope = effectScope()
  const preferences = scope.run(() => useInteractionPreferences())!
  const conversation = scope.run(() => useConversation({ client, sessions, modelCatalog, error, busy, refresh: async () => { refreshes++ },
    translate: (key, values) => key === 'quoteNumber' ? `Quote ${values?.number}` : values?.job ? `${key}: ${values.job}` : key,
    interactionPreferences: preferences, onSessionStarted }))!
  t.after(() => scope.stop())
  return { conversation, sessions, modelCatalog, error, busy, saved, streams, preferences, client, refreshes: () => refreshes }
}

for (const grouped of [false, true]) {
  test(`a conversation checkpoint preserves ${grouped ? 'branch' : 'single-session'} sidebar waiting state`, async t => {
    const { conversation, sessions, streams } = fixture(t)
    const sidebarRow = { ...session('a'), executing: true, waitingForBackground: true,
      branchGroup: grouped ? { entryId: 'a', executingId: 'a', runningId: 'a', unreadId: 'b', waitingForBackground: true } : undefined }
    sessions.value[0] = sidebarRow
    await conversation.selectSession(sidebarRow)
    const applyDetail = () => streams.get('a')!.onCheckpoint!({
      throughSequence: conversation.lastEvent.value,
      session: { ...session('a'), executing: true, readSequence: 1 },
    })
    applyDetail()
    assert.equal(conversation.synchronization.value.phase, 'ready')
    assert.equal(conversation.selected.value?.readSequence, 1)
    assert.equal(sessions.value[0]!.waitingForBackground, true)
    assert.deepEqual(sessions.value[0]!.branchGroup, sidebarRow.branchGroup)

    // A new list update, not navigation, ends the wait shown by the sidebar.
    const resumed = { ...sidebarRow, waitingForBackground: undefined,
      branchGroup: sidebarRow.branchGroup ? { ...sidebarRow.branchGroup, waitingForBackground: undefined } : undefined }
    sessions.value[0] = resumed
    await nextTick()
    applyDetail()
    assert.equal(sessions.value[0]!.waitingForBackground, undefined)
    assert.deepEqual(sessions.value[0]!.branchGroup, resumed.branchGroup)
  })
}

test('omission from the open-only workspace list preserves the selected conversation and draft', async t => {
  const f = fixture(t)
  await f.conversation.selectSession(session('a'))
  f.conversation.draft.value = 'Keep this draft while another client closes the conversation'
  const messages = [...f.conversation.messages.value]
  f.sessions.value = []
  assert.equal(f.conversation.selected.value?.id, 'a')
  assert.equal(f.conversation.draft.value, 'Keep this draft while another client closes the conversation')
  assert.deepEqual(f.conversation.messages.value, messages)
  // The workspace owner supplies independently verified close/reopen state.
  f.conversation.selected.value = { ...f.conversation.selected.value!, open: false }
  f.sessions.value = [session('a')]
  assert.equal(f.conversation.selected.value?.open, true)
  assert.equal(f.conversation.draft.value, 'Keep this draft while another client closes the conversation')
})

test('a verified snapshot stays available through stream failure and resets before loading another session', async t => {
  const pending = deferred<unknown>()
  const f = fixture(t, path => path === '/sessions/b/snapshot' ? pending.promise : undefined)
  assert.equal(f.conversation.snapshotReady.value, false)
  await f.conversation.selectSession(session('a'))
  assert.equal(f.conversation.snapshotReady.value, true)
  f.streams.get('a')!.onError!(new Error('Stream unavailable'))
  assert.equal(f.conversation.synchronization.value.phase, 'error')
  assert.equal(f.conversation.snapshotReady.value, true)
  assert.equal(f.conversation.messages.value[0]?.content, 'a-history')
  const next = f.conversation.selectSession(session('b'))
  assert.equal(f.conversation.snapshotReady.value, false)
  assert.deepEqual(f.conversation.messages.value, [])
  pending.resolve({ session: session('b'), throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
  await next
  assert.equal(f.conversation.snapshotReady.value, true)
  f.conversation.clearSession()
  assert.equal(f.conversation.snapshotReady.value, false)
})

test('opening a conversation follows the Settings default without rewriting its saved selection', async t => {
  const persisted: Session = { ...session('a'), manualModelKey: 'other' }
  const f = fixture(t, path => path === '/sessions/a/snapshot' ? Promise.resolve({ session: persisted,
    throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false }) : undefined)
  f.modelCatalog.value.models.push({ key: 'other', id: 'other-model', provider: 'openai-chat', recognized: true })
  await f.conversation.selectSession({ ...session('a') })
  assert.equal(f.conversation.selectedModel.value, 'example')
  assert.equal(f.conversation.selected.value?.manualModelKey, 'other')
})

test('disabling a connection clears the unsent welcome choice without restoring it on enable', async t => {
  const { conversation, modelCatalog } = fixture(t)
  const other = { key: 'other', id: 'other-model', recognized: true, provider: 'openai-chat' }
  const before = { ...modelCatalog.value, models: [...modelCatalog.value.models, other], settingsRevision: 'epoch:1' }
  modelCatalog.value = before
  await conversation.chooseModelOverride(other.key)
  assert.equal(conversation.modelOverrideKey.value, other.key)
  // Discovery alone does not clear the choice.
  modelCatalog.value = { ...before, models: before.models.filter(row => row.key !== other.key) }
  assert.equal(conversation.modelOverrideKey.value, other.key)
  modelCatalog.value = before
  modelCatalog.value = { ...before, models: before.models.map(row => row.key === other.key ? { ...row, disabled: true } : row), settingsRevision: 'epoch:2' }
  assert.equal(conversation.modelOverrideKey.value, '')
  assert.equal(conversation.selectedModel.value, 'example')
  modelCatalog.value = { ...before, settingsRevision: 'epoch:3' }
  assert.equal(conversation.modelOverrideKey.value, '')
})

test('a scoped override survives changing defaults and does not fall back when unavailable', async t => {
  let saved: Session = { ...session('a'), modelOverrideKey: 'other', modelOverrideRevision: 1, manualModelKey: 'other' }
  const { conversation, modelCatalog } = fixture(t, (path, request) => {
    if (path === '/sessions/a/snapshot') return Promise.resolve({ session: saved, throughSequence: 0, messages: [], events: [],
      queuedInputs: [], hasOlder: false, hasOlderEvents: false })
    if (path === '/sessions/a/selection' && request?.method === 'PATCH') {
      assert.deepEqual(JSON.parse(String(request.body)), { modelOverrideKey: '' })
      saved = { ...saved, modelOverrideKey: undefined, modelOverrideRevision: 2, manualModelKey: 'example' }
      return Promise.resolve(saved)
    }
  })
  const second = { key: 'other', id: 'other-model', recognized: true, provider: 'openai-chat' }
  modelCatalog.value = { ...modelCatalog.value, models: [...modelCatalog.value.models, second] }
  await conversation.selectSession('a')
  assert.equal(conversation.selectedModel.value, second.key)
  modelCatalog.value = { ...modelCatalog.value, models: modelCatalog.value.models.filter(row => row.key !== second.key) }
  assert.equal(conversation.selectedModel.value, '')
  assert.equal(conversation.modelOverrideKey.value, second.key)
  const draft = conversation.draft.value
  await conversation.chooseModelOverride('')
  assert.equal(conversation.selectedModel.value, 'example')
  assert.equal(conversation.modelOverrideKey.value, '')
  assert.equal(conversation.draft.value, draft)
})

test('opening by ID restores the saved processing tier when the catalog arrives later', async t => {
  const saved: Session = { ...session('a'), manualModelKey: 'example', processingTier: 'fast' }
  const f = fixture(t, path => path === '/sessions/a/snapshot' ? Promise.resolve({ session: saved,
    throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false }) : undefined)
  const catalog = f.modelCatalog.value
  catalog.models[0]!.processingTiers = ['fast']
  f.modelCatalog.value = { default: '', models: [] }
  await f.conversation.selectSession('a')
  assert.equal(f.conversation.snapshotReady.value, true)
  assert.equal(f.conversation.selectedModel.value, '')
  f.modelCatalog.value = catalog
  assert.equal(f.conversation.selectedProcessingTier.value, 'fast')
})

test('a delayed opening snapshot does not overwrite a newly selected processing tier', async t => {
  const pending = deferred<unknown>()
  const f = fixture(t, path => path === '/sessions/a/snapshot' ? pending.promise : undefined)
  f.modelCatalog.value.models[0]!.processingTiers = ['standard', 'fast']
  const initial = { ...session('a'), manualModelKey: 'example', processingTier: 'standard' }
  const opening = f.conversation.selectSession(initial)
  f.conversation.chooseProcessingTier('fast')
  pending.resolve({ session: initial, throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
  await opening
  assert.equal(f.conversation.selectedProcessingTier.value, 'fast')
})

test('sending while the opening snapshot is pending preserves the submitted selection', async t => {
  const pending = deferred<unknown>()
  let submitted: Record<string, unknown> = {}
  const f = fixture(t, (path, options) => {
    if (path === '/sessions/a/snapshot') return pending.promise
    if (path === '/sessions/a/messages' && options?.method === 'POST') {
      submitted = JSON.parse(String(options.body))
      return Promise.resolve({ runId: 'new', message: message('new-user', 1, 'new') })
    }
  })
  const opening = f.conversation.selectSession({ ...session('a') })
  f.conversation.draft.value = 'Use the displayed choice'
  await f.conversation.send()
  pending.resolve({ session: { ...session('a') },
    throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
  await opening
})

for (const timing of ['before response', 'after response', 'failed response'] as const) {
  test(`structured answers retain the submitted model selection when the opening snapshot arrives ${timing}`, async t => {
    const snapshot = deferred<unknown>(), response = deferred<unknown>()
    const posted: Record<string, unknown>[] = []
    const accepted = { runId: 'continued', message: message('answer', 1, 'continued') }
    const f = fixture(t, (path, options) => {
      if (path === '/sessions/a/snapshot') return snapshot.promise
      if (path === '/sessions/a/messages' && options?.method === 'POST') {
        posted.push(JSON.parse(String(options.body)))
        return posted.length === 1 ? response.promise : Promise.resolve(accepted)
      }
    })
    f.modelCatalog.value.models.push({ key: 'other', provider: 'openai-chat', id: 'other-model', recognized: true, reasoningOptions: ['low', 'high'] })
    f.modelCatalog.value = { ...f.modelCatalog.value, conversationDefault: 'other' }
    const opening = f.conversation.selectSession({ ...session('a'),
      manualModelKey: 'other', pendingReply: questionPending() })
    const before = { model: f.conversation.selectedModel.value, reasoning: f.conversation.selectedReasoning.value }
    const answers = [{ options: ['B'] }]
    const submission = f.conversation.submitQuestion('question-run', answers)
    const resolveSnapshot = async () => {
      snapshot.resolve({ session: { ...session('a'), manualModelKey: 'example', pendingReply: questionPending() },
        throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
      await opening
    }
    if (timing === 'before response') await resolveSnapshot()
    if (timing === 'failed response') response.reject(new Error('temporarily unavailable'))
    else response.resolve(accepted)
    assert.equal(await submission, timing !== 'failed response')
    if (timing !== 'before response') await resolveSnapshot()
    assert.equal(f.conversation.selectedModel.value, before.model)
    assert.equal(f.conversation.selectedReasoning.value, before.reasoning)
    assert.equal(posted[0]!.modelKey, 'other')
    if (timing === 'failed response') {
      assert.equal(await f.conversation.submitQuestion('question-run', answers), true)
      assert.deepEqual(posted[1], posted[0])
    }
  })
}

test('successful sends apply acknowledgements without workspace reloads or skipping stream records', async t => {
  const sent = message('new-user', 2, 'new-run')
  const f = fixture(t, (path, options) => path.endsWith('/messages') && options?.method === 'POST'
    ? Promise.resolve({ runId: sent.runId, message: sent }) : undefined)
  await f.conversation.selectSession(session('a'))
  const cursor = f.conversation.lastEvent.value
  f.conversation.draft.value = 'New message'
  await f.conversation.send()
  assert.equal(f.conversation.messages.value.at(-1)?.id, sent.id)
  assert.equal(f.conversation.selected.value?.executing, true)
  assert.equal(f.conversation.lastEvent.value, cursor)
  assert.equal(f.refreshes(), 0)
  await f.streams.get('a')!.onEvent({ sequence: 2, kind: 'message', data: sent })
  await f.streams.get('a')!.onEvent({ sequence: 3, kind: 'run_finished', data: {
    runId: sent.runId, status: 'succeeded', message: message('answer', 3, sent.runId, 'assistant'),
  } })
  assert.deepEqual(f.conversation.messages.value.slice(-2).map(item => item.id), ['new-user', 'answer'])
  assert.equal(f.conversation.selected.value?.executing, false)
  assert.equal(f.refreshes(), 0)
})

test('reopening the selected conversation restores a stopped subscription without clearing its draft', async t => {
  const { conversation, sessions, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  const previous = streams.get('a')!
  const generation = conversation.syncDiagnostics.value?.scope
  previous.onCheckpoint!({ throughSequence: conversation.lastEvent.value, session: { ...conversation.selected.value!, open: false } })
  assert.equal(conversation.synchronization.value.phase, 'stopped')
  assert.equal(previous.signal.aborted, true)
  conversation.draft.value = 'Keep this draft after reopening'
  sessions.value = sessions.value.map(item => item.id === 'a' ? { ...item, open: true } : item)
  await new Promise(resolve => setImmediate(resolve))
  assert.notEqual(streams.get('a'), previous)
  assert.equal(streams.get('a')!.signal.aborted, false)
  assert.equal(conversation.synchronization.value.phase, 'ready')
  assert.equal(conversation.syncDiagnostics.value?.scope, generation)
  assert.equal(conversation.draft.value, 'Keep this draft after reopening')
})

test('quoted selections preserve the draft and become ordinary persisted user content on send', async t => {
  const sent: { content: string; mode: string }[] = []
  const { conversation, saved } = fixture(t, (path, options) => {
    if (options?.method !== 'POST' || !path.endsWith('/messages')) return
    sent.push(JSON.parse(String(options.body)))
    return Promise.resolve({ message: { ...message('quoted-question', 2, 'quote-run'), content: sent.at(-1)!.content } })
  })
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Explain this part.'
  conversation.quoteSelection({ text: 'First line\n第二行 café 🙂', role: 'assistant' })
  assert.equal(conversation.draft.value, 'Explain this part.')
  assert.deepEqual(JSON.parse(saved.get(quoteStoragePrefix + 'a')!).items, conversation.quotedTexts.value)
  await conversation.send()
  assert.deepEqual(sent, [{ content: 'Quote 1\n> First line\n> 第二行 café 🙂\n\nExplain this part.',
    modelKey: 'example', reasoningEffort: '', processingTier: '', images: [] }])
  assert.equal(conversation.messages.value.at(-1)?.content, sent[0]!.content)
  assert.equal(conversation.quotedTexts.value.length, 0)
  assert.equal(conversation.draft.value, '')
  assert.equal(saved.has(quoteStoragePrefix + 'a'), false)
})

test('sending a restored legacy quote preserves its full text and exposes the question in previews', async t => {
  const posted: { content: string }[] = []
  const { conversation, saved } = fixture(t, (path, options) => {
    if (path !== '/sessions/a/messages' || options?.method !== 'POST') return
    const input = JSON.parse(String(options.body))
    posted.push(input)
    return Promise.resolve({ message: { ...message('legacy-quoted-question', 2, 'quote-run'), content: input.content } })
  })
  saved.set(quoteStoragePrefix + 'a', JSON.stringify({ text: 'Old context\r\n\r\n第二段', role: 'assistant' }))
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Explain the new question.'
  await conversation.send()
  assert.equal(posted.length, 1)
  assert.equal(posted[0]!.content, 'Quote 1\n> Old context\n> \n> 第二段\n\nExplain the new question.')
  assert.equal(conversation.messages.value.at(-1)?.content, posted[0]!.content)
  assert.equal(sentMessageBody(posted[0]!.content), 'Explain the new question.')
  assert.equal(saved.has(quoteStoragePrefix + 'a'), false)
})

test('quotes survive session changes and failed sends, and removing a quote preserves the question', async t => {
  const posted: string[] = []
  const { conversation, saved, error } = fixture(t, (path, options) => {
    if (options?.method !== 'POST' || !path.endsWith('/messages')) return
    posted.push(JSON.parse(String(options.body)).content)
    return Promise.reject(new Error('Send failed'))
  })
  saved.set(quoteStoragePrefix + 'a', JSON.stringify({ text: 'Quote A', role: 'assistant' }))
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Question A'
  await conversation.selectSession(session('b'))
  assert.equal(conversation.quotedTexts.value.length, 0)
  conversation.quoteSelection({ text: 'Quote B', role: 'user' })
  await conversation.selectSession(session('a'))
  assert.deepEqual([...conversation.quotedTexts.value], [{ id: 1, text: 'Quote A', role: 'assistant' }])
  await conversation.send()
  assert.match(error.value, /Send failed/)
  assert.equal(conversation.quotedTexts.value[0]?.text, 'Quote A')
  assert.equal(conversation.draft.value, 'Question A')
  conversation.quoteSelection({ text: 'Another quote', role: 'user' })
  assert.deepEqual(conversation.quotedTexts.value.map(quote => quote.text), ['Quote A', 'Another quote'])
  conversation.removeQuote(1)
  assert.deepEqual(conversation.quotedTexts.value.map(quote => quote.id), [2])
  await conversation.send()
  assert.equal(posted.at(-1), 'Quote 1\n> Another quote\n\nQuestion A')
  assert.equal(conversation.quotedTexts.value[0]?.id, 2, 'Sending a failed draft does not change stable quote identity')
  conversation.removeQuote(2)
  assert.equal(conversation.draft.value, 'Question A')
  assert.deepEqual(JSON.parse(saved.get(quoteStoragePrefix + 'a')!), { items: [], nextId: 3 })
  assert.equal(JSON.parse(saved.get(quoteStoragePrefix + 'b')!).items[0].text, 'Quote B')
})

for (const failed of [false, true]) {
  test(`a late quoted send ${failed ? 'failure' : 'success'} cannot clear another session's quote`, async t => {
    const pending = deferred<unknown>(), started = deferred<void>()
    const { conversation, saved } = fixture(t, (path, options) => {
      if (path === '/sessions/a/messages' && options?.method === 'POST') { started.resolve(); return pending.promise }
    })
    await conversation.selectSession(session('a'))
    conversation.quoteSelection({ text: 'Quote A', role: 'assistant' })
    const sent = conversation.send()
    await started.promise
    await conversation.selectSession(session('b'))
    conversation.quoteSelection({ text: 'Quote B', role: 'user' })
    if (failed) pending.reject(new Error('Old send failed'))
    else pending.resolve({ message: message('old-a', 2, 'quote-a') })
    await sent
    assert.equal(conversation.selected.value?.id, 'b')
    assert.equal(conversation.quotedTexts.value[0]?.text, 'Quote B')
    assert.equal(JSON.parse(saved.get(quoteStoragePrefix + 'b')!).items[0].text, 'Quote B')
  })
}

test('attachments use server capabilities from the selected model without a protocol whitelist', t => {
  const { conversation, modelCatalog } = fixture(t)
  modelCatalog.value.models.push({ key: 'new-protocol', provider: 'future-protocol', recognized: true, id: 'vision', inputModalities: ['text', 'image'] })
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'new-protocol' }
  assert.equal(conversation.canAttachImage.value, true)
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'example' }
  assert.equal(conversation.canAttachImage.value, false)
  modelCatalog.value.models[1]!.inputModalities = ['text']
  assert.equal(conversation.canAttachImage.value, false)
})

for (const fail of [false, true]) {
  test(`late session load ${fail ? 'failure' : 'success'} cannot change the selected session`, async t => {
    const load = deferred<unknown>()
    const loading = deferred<void>()
    let signal: AbortSignal | null | undefined
    const { conversation, busy, error } = fixture(t, (path, options) => {
      if (path !== '/sessions/a/snapshot') return
      signal = options?.signal
      loading.resolve()
      return load.promise
    })
    const oldSelection = conversation.selectSession(session('a'))
    await loading.promise
    await conversation.selectSession(session('b'))
    conversation.draft.value = 'unsent B'
    error.value = 'current B error'
    busy.value = true
    assert.equal(signal?.aborted, true)
    if (fail) load.reject(new Error('old A failure'))
    else load.resolve(queueSnapshot('a', [{ id: 'old-a-input', status: 'queued', content: 'old' }]))
    await oldSelection
    assert.equal(conversation.selected.value?.id, 'b')
    assert.deepEqual(conversation.messages.value.map(item => item.id), ['b-history'])
    assert.equal(conversation.draft.value, 'unsent B')
    assert.deepEqual(conversation.queuedInputs.value, [])
    assert.equal(busy.value, true)
    assert.equal(error.value, 'current B error')
  })
}

for (const fail of [false, true]) {
  test(`late send ${fail ? 'failure' : 'success'} and finally cannot clear the next session draft or busy state`, async t => {
    const sentA = deferred<unknown>()
    const sentB = deferred<unknown>()
    const startedA = deferred<void>()
    const startedB = deferred<void>()
    let signalA: AbortSignal | null | undefined
    const { conversation, busy, error, streams, saved } = fixture(t, (path, options) => {
      if (options?.method !== 'POST') return
      if (path === '/sessions/a/messages') { signalA = options.signal; startedA.resolve(); return sentA.promise }
      if (path === '/sessions/b/messages') { startedB.resolve(); return sentB.promise }
    })
    await conversation.selectSession(session('a'))
    conversation.draft.value = 'send A'
    const oldSend = conversation.send()
    await startedA.promise
    const viewSignal = streams.get('a')!.signal
    await conversation.selectSession(session('b'))
    assert.equal(viewSignal.aborted, true)
    assert.equal(signalA?.aborted, false)
    conversation.draft.value = 'send B'
    const currentSend = conversation.send()
    await startedB.promise
    assert.equal(busy.value, true)
    error.value = 'current B error'
    // The old event stream and the surviving send both have late callbacks.
    streams.get('a')?.onEvent({ sequence: 100, kind: 'message', data: message('late-a-event', 100, 'run-a') })
    if (fail) sentA.reject(new Error('old A send failure'))
    else sentA.resolve({ runId: 'run-a', message: message('late-a-response', 2, 'run-a') })
    await oldSend
    assert.equal(saved.get('vista-session-draft:a'), fail ? 'send A' : undefined)
    assert.equal(conversation.selected.value?.id, 'b')
    assert.equal(conversation.draft.value, 'send B')
    assert.equal(saved.get('vista-session-draft:b'), 'send B')
    assert.deepEqual(conversation.messages.value.map(item => item.id), ['b-history'])
    assert.equal(conversation.activeRunID.value, 'history')
    assert.equal(busy.value, true)
    assert.equal(error.value, 'current B error')
    sentB.resolve({ runId: 'run-b', message: message('b-user', 2, 'run-b') })
    await currentSend
    assert.equal(busy.value, false)
    assert.equal(conversation.draft.value, '')
    assert.equal(conversation.activeRunID.value, 'run-b')
  })
}

test('an explicit stop prevents an originating send that is still preparing an attachment', async t => {
  const completing = deferred<void>(), uploaded = deferred<unknown>()
  const mutations: string[] = []
  const { conversation } = fixture(t, (path, options) => {
    if (path.endsWith('/uploads/file/complete')) { completing.resolve(); return uploaded.promise }
    if (path.includes('/uploads')) return Promise.resolve({ id: 'file', bytes: 3, chunkBytes: 3, offset: options?.method === 'PATCH' ? 3 : 0 })
    if (options?.method === 'POST') mutations.push(path)
  })
  const source = { ...session('a'), executing: true }
  await conversation.selectSession(source)
  conversation.draft.value = 'Keep the input if it has not been submitted'
  conversation.addImages([new File(['png'], 'send.png', { type: 'image/png' })])
  const sending = conversation.send()
  await completing.promise
  await conversation.selectSession(session('b'))
  await conversation.selectSession(source)
  await conversation.cancelExecution()
  uploaded.resolve({ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'send.png', bytes: 3 })
  await sending
  assert.deepEqual(mutations, ['/sessions/a/cancel'])
  assert.equal(conversation.draft.value, 'Keep the input if it has not been submitted')
})

test('run_finished before the POST response does not revive an already finished run', async t => {
  const posted = deferred<unknown>()
  const started = deferred<void>()
  const { conversation, busy, streams } = fixture(t, (path, options) => {
    if (path === '/sessions/a/messages' && options?.method === 'POST') { started.resolve(); return posted.promise }
  })
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Hi'
  const sending = conversation.send()
  await started.promise
  const emit = (event: StreamEvent) => streams.get('a')!.onEvent(event)
  const user = message('user-a', 2, 'run-a')
  emit({ sequence: 2, kind: 'message', data: user })
  emit({ sequence: 3, kind: 'model_delta', data: { runId: 'run-a', turn: 1, content: 'Hello' } })
  emit({ sequence: 4, kind: 'run_finished', data: { runId: 'run-a', status: 'succeeded', message: { ...message('reply-a', 4, 'run-a', 'assistant'), outputTurn: 1 } } })
  posted.resolve({ runId: 'run-a', message: user })
  await sending
  assert.deepEqual(conversation.runProgress.value, { runId: 'run-a', phase: 'finished' })
  assert.equal(conversation.selected.value?.executing, false)
  assert.equal(conversation.agentWorking.value, false)
  assert.deepEqual(conversation.modelDrafts.value, [])
  assert.deepEqual(conversation.messages.value.map(item => item.id), ['a-history', 'user-a', 'reply-a'])
  assert.equal(busy.value, false)
})


test('selecting the same session again still rejects the previous generation', async t => {
  const oldInputs = deferred<unknown>()
  const loading = deferred<void>()
  let requests = 0
  let oldSignal: AbortSignal | null | undefined
  const { conversation, busy, error } = fixture(t, (path, options) => {
    if (path !== '/sessions/a/snapshot' || ++requests !== 1) return
    oldSignal = options?.signal
    loading.resolve()
    return oldInputs.promise
  })
  const firstLoad = conversation.selectSession(session('a'))
  await loading.promise
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'new generation draft'
  busy.value = true
  error.value = 'current generation error'
  oldInputs.resolve(queueSnapshot('a', [{ id: 'old-generation-input', status: 'queued', content: 'old' }]))
  await firstLoad
  assert.equal(oldSignal?.aborted, true)
  assert.equal(conversation.draft.value, 'new generation draft')
  assert.deepEqual(conversation.queuedInputs.value, [])
  assert.equal(busy.value, true)
  assert.equal(error.value, 'current generation error')
})

test('initial load derives the active run from the latest user rather than a late older reply', async t => {
  const { conversation } = fixture(t, path => {
    if (path === '/sessions/a/messages') return Promise.resolve([
      message('old-user', 10, 'old-run'), message('new-user', 20, 'new-run'), message('late-old-reply', 30, 'old-run', 'assistant'),
    ])
  })
  await conversation.selectSession(session('a'))
  assert.equal(conversation.activeRunID.value, 'new-run')
  assert.equal(conversation.activeRunSequence.value, 20)
})

test('snapshot restores root execution while preserving recent child tokens and its live boundary', async t => {
  const rootModel: StreamEvent = { sequence: 2, kind: 'model_request', data: { runId: 'run-a', taskId: 'main', provider: 'openai-chat', key: 'example', id: 'model', reasoningEffort: 'high' } }
  const rootTool: StreamEvent = { sequence: 3, kind: 'tool', data: { runId: 'run-a', taskId: 'main', status: 'started', tool: { callId: 'child', name: 'delegate', summary: 'Inspect source' } } }
  const future: StreamEvent = { sequence: 110, kind: 'model_request', data: { ...rootModel.data, id: 'future-model' } }
  const child: StreamEvent = { sequence: 100, kind: 'model_delta', data: { runId: 'run-a', taskId: 'child', parentTaskId: 'main', depth: 1, turn: 2, content: 'Preserve recent tokens' } }
  const { conversation, sessions, streams } = fixture(t, path => {
    if (path === '/sessions/a/snapshot') return Promise.resolve({ session: { ...session('a'), executing: true }, throughSequence: 100,
      messages: [message('user-a', 1, 'run-a')], events: [rootModel, rootTool, child], hasOlder: false, queuedInputs: [], hasOlderEvents: true })
    if (path.endsWith('/runs/run-a/overview')) return Promise.resolve({ modelCalls: 50, throughSequence: 110, startedAt: '', events: [rootModel, rootTool, future] })
  })
  sessions.value[0]!.executing = true
  await conversation.selectSession(sessions.value[0]!)
  assert.deepEqual(conversation.runProgress.value, { runId: 'run-a', phase: 'tool', tool: 'delegate', summary: 'Inspect source' })
  assert.equal(conversation.modelByRun.value['run-a']?.id, 'model')
  assert.equal(conversation.lastEvent.value, 100)
  assert.equal(conversation.modelDrafts.value[0]?.content, 'Preserve recent tokens')
  streams.get('a')?.onEvent({ sequence: 101, kind: 'model_delta', data: { ...child.data, content: ' and live tokens' } })
  assert.equal(conversation.modelDrafts.value[0]?.content, 'Preserve recent tokens and live tokens')
})

test('an active run has a status through tool work, background waits and model activity', async t => {
  const { conversation, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  const stream = streams.get('a')!
  const runId = 'wait-run'
  let sequence = 1
  const emit = (kind: string, data: object = {}) => stream.onEvent({ sequence: ++sequence, kind, data: { runId, ...data } })
  const check = (label: string) => {
    assert.equal(conversation.agentWorking.value, true)
    assert.equal(conversation.agentStatus.value, label)
  }
  emit('run_started')
  check('agentStarting')
  emit('tool', { status: 'started', tool: { callId: 'search', name: 'search_messages', summary: '拖动滚动条' } })
  check('traceOpSearchMessages: 拖动滚动条')
  emit('tool', { status: 'succeeded', tool: { callId: 'search', name: 'search_messages' } })
  check('executing')
  emit('model_result')
  check('executing')
  emit('run_background_wait', { status: 'waiting' })
  check('waitingForProcessResult')
  emit('run_background_wait', { status: 'resumed' })
  check('executing')
  emit('model_request')
  check('agentWaitingModel')
  emit('model_retry', { status: 'waiting', modelRetry: { attempt: 2, maxRetries: 3, retryAt: '2026-01-01T00:00:01Z' } })
  check('modelRetryWaiting')
  emit('model_request')
  emit('model_reasoning_delta', { turn: 1, content: 'Checking the result' })
  check('agentReasoning')
  emit('model_delta', { turn: 1, content: 'The process has finished.' })
  check('agentResponding')
  emit('run_finished', { status: 'succeeded' })
  assert.equal(conversation.agentWorking.value, false)
})

test('active skill progress uses the skill name while canonical progress keeps the full path', async t => {
  const { conversation, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  const path = '/home/user/.config/vista/skills/ponytail/SKILL.md'
  const stream = streams.get('a')!
  stream.onEvent({ sequence: 2, kind: 'message', data: message('skill-user', 2, 'run-skill') })
  stream.onEvent({ sequence: 3, kind: 'tool', data: {
    runId: 'run-skill', taskId: 'main', status: 'started', tool: { callId: 'skill', name: 'read_skill', summary: path },
  } })
  assert.equal(conversation.agentStatus.value, 'traceOpReadSkill · ponytail')
  assert.equal(conversation.runProgress.value?.summary, path)
})

test('steering and a final reply keep execution details on the original user message', async t => {
  const { conversation, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  const stream = streams.get('a')!
  const first = message('first-user', 2, 'run-a')
  const steering = message('steering-user', 5, 'run-a')
  const answer = { ...message('final-answer', 6, 'run-a', 'assistant'), outputTurn: 1 }
  stream.onEvent({ sequence: 2, kind: 'message', data: first })
  stream.onEvent({ sequence: 3, kind: 'tool', data: { runId: 'run-a', status: 'started', tool: { callId: 'call', name: 'read_file' } } })
  stream.onEvent({ sequence: 4, kind: 'model_delta', data: { runId: 'run-a', turn: 1, content: 'Current response' } })
  stream.onEvent({ sequence: 5, kind: 'message', data: steering })
  assert.equal(conversation.runActivityAnchor(first), true)
  assert.equal(conversation.runActivityAnchor(steering), false)
  // A completed stage response remains anchored to the message that started
  // it; a later steering message must not make that draft jump underneath it.
  assert.equal(conversation.liveDrafts(first)[0]?.content, 'Current response')
  assert.equal(conversation.liveDrafts(steering).length, 0)
  assert.deepEqual(conversation.runReplyTurns('run-a'), [])
  stream.onEvent({ sequence: 6, kind: 'run_finished', data: { runId: 'run-a', status: 'succeeded', message: answer } })
  assert.equal(conversation.runActivityAnchor(first), true)
  assert.equal(conversation.runActivityAnchor(answer), false)
  assert.deepEqual(conversation.runReplyTurns('run-a'), [1])
  assert.deepEqual(conversation.runReplyTurns('other-run'), [])
})

test('a reply before a followup stays in the timeline while the same run continues and completes', async t => {
  const { conversation, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  const stream = streams.get('a')!
  const question = message('question', 2, 'run-a')
  const firstAnswer = { ...message('first-answer', 5, 'run-a', 'assistant'), outputTurn: 1 }
  const followup = message('followup', 6, 'run-a')
  const finalAnswer = { ...message('final-answer', 11, 'run-a', 'assistant'), outputTurn: 3, resultsAfter: 5 }
  stream.onEvent({ sequence: 2, kind: 'message', data: question })
  stream.onEvent({ sequence: 3, kind: 'model_delta', data: { runId: 'run-a', turn: 1, content: 'First answer' } })
  stream.onEvent({ sequence: 4, kind: 'model_result', data: { runId: 'run-a', turn: 1, modelResult: { provider: 'openai-chat', id: 'model', finishReason: 'stop' } } })
  stream.onEvent({ sequence: 5, kind: 'message', data: firstAnswer })
  assert.equal(conversation.agentWorking.value, true)
  assert.deepEqual(conversation.runReplyTurns('run-a'), [1])
  assert.equal(conversation.modelDrafts.value.length, 0)
  assert.equal(conversation.traceSegment(question).through, 5)
  assert.equal(conversation.traceSegment(question).active, false)
  stream.onEvent({ sequence: 6, kind: 'message', data: followup })
  stream.onEvent({ sequence: 7, kind: 'model_result', data: { runId: 'run-a', turn: 2, modelResult: { provider: 'openai-chat', id: 'model', finishReason: 'tool_calls' } } })
  stream.onEvent({ sequence: 8, kind: 'model_delta', data: { runId: 'run-a', turn: 3, content: 'Followup answer' } })
  assert.deepEqual(conversation.liveDrafts(question), [])
  assert.deepEqual(conversation.liveDrafts(firstAnswer), [])
  assert.equal(conversation.liveDrafts(followup)[0]?.content, 'Followup answer')
  assert.deepEqual(conversation.resultsForMessage(firstAnswer).map(result => result.turn), [1])
  assert.equal(conversation.runActivityAnchor(followup), true)
  assert.equal(conversation.traceSegment(followup).active, true)
  assert.equal(conversation.traceSegment(followup).after, 5)
  assert.deepEqual(conversation.resultsForTrace(conversation.traceSegment(question)).map(result => result.turn), [1])
  assert.deepEqual(conversation.resultsForTrace(conversation.traceSegment(followup)).map(result => result.turn), [2])
  stream.onEvent({ sequence: 10, kind: 'model_result', data: { runId: 'run-a', turn: 3, modelResult: { provider: 'openai-chat', id: 'model', finishReason: 'stop' } } })
  stream.onEvent({ sequence: 11, kind: 'run_finished', data: { runId: 'run-a', status: 'succeeded', message: finalAnswer } })
  assert.deepEqual(conversation.messages.value.filter(item => item.runId === 'run-a').map(item => item.id), ['question', 'first-answer', 'followup', 'final-answer'])
  assert.deepEqual(conversation.runReplyTurns('run-a'), [1, 3])
  assert.deepEqual(conversation.resultsForMessage(firstAnswer).map(result => result.turn), [1])
  assert.deepEqual(conversation.resultsForMessage(finalAnswer).map(result => result.turn), [2, 3])
  assert.deepEqual(conversation.resultsForRun('run-a').map(result => result.turn), [1, 2, 3])
  assert.equal(conversation.runActivityAnchor(question), true)
  assert.equal(conversation.runActivityAnchor(followup), true)
  assert.equal(conversation.runActivityAnchor(finalAnswer), false)
  assert.deepEqual(conversation.resultsForTrace(conversation.traceSegment(followup)).map(result => result.turn), [2, 3])
  assert.equal(conversation.traceSegment(question).through, 5)
  assert.equal(conversation.traceSegment(followup).through, undefined)
  assert.equal(conversation.agentWorking.value, false)
})


test('runtime-only execution keeps its recent trace when ending without text', async t => {
  const { conversation, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  const stream = streams.get('a')!
  stream.onEvent({ sequence: 2, kind: 'run_started', data: { runId: 'continuation', runtime: true } })
  stream.onEvent({ sequence: 3, kind: 'model_reasoning_delta', data: { runId: 'continuation', turn: 1, content: 'Checking' } })
  const tail = conversation.trailingTrace.value
  assert.equal(tail?.key, 'continuation/0')
  assert.equal(tail?.active, true)
  stream.onEvent({ sequence: 4, kind: 'run_finished', data: { runId: 'continuation', status: 'succeeded', emptyReply: true, message: null } })
  assert.equal(conversation.trailingTrace.value?.key, tail?.key)
  assert.equal(conversation.trailingTrace.value?.active, false)
  assert.ok(!conversation.messages.value.some(item => item.runId === 'continuation'))
})

test('title synchronization preserves the execution and pending question just updated by SSE', async t => {
  const { conversation, sessions, streams } = fixture(t)
  const staleSession = { ...session('a'), pendingReply: questionPending('old-run') }
  sessions.value = [staleSession, session('b')]
  await conversation.selectSession(staleSession)
  const emit = (event: StreamEvent) => streams.get('a')!.onEvent(event)
  emit({ sequence: 2, kind: 'message', data: message('user-a', 2, 'run-a') })
  assert.equal(conversation.selected.value?.executing, true)
  assert.equal(conversation.selected.value?.pendingReply, undefined)
  // Sidebar reminders follow SSE without waiting for a status poll.
  assert.equal(sessions.value[0].executing, true)
  assert.equal(sessions.value[0].pendingReply, undefined)
  emit({ sequence: 3, kind: 'session_title', data: { title: 'New task title' } })
  assert.equal(conversation.selected.value?.title, 'New task title')
  assert.equal(conversation.selected.value?.executing, true)
  assert.equal(conversation.selected.value?.pendingReply, undefined)
  assert.equal(conversation.agentWorking.value, true)
  assert.equal(sessions.value[0].title, 'New task title')
  assert.equal(sessions.value[0].executing, true)
  assert.equal(sessions.value[0].pendingReply, undefined)
})

test('read receipts preserve newer replies and remain monotonic when responses arrive out of order', async t => {
  const first = deferred<{ readSequence: number }>(), second = deferred<{ readSequence: number }>()
  const reads: number[] = []
  const { conversation, sessions, streams } = fixture(t, (path, options) => {
    if (!path.endsWith('/read')) return
    reads.push(JSON.parse(String(options?.body)).sequence)
    return reads.length === 1 ? first.promise : second.promise
  })
  await conversation.selectSession(session('a'))
  const emit = (event: StreamEvent) => streams.get('a')!.onEvent(event)
  emit({ sequence: 2, kind: 'message', data: message('reply-1', 2, 'run-a', 'assistant') })
  const earlier = conversation.markRead(2)
  await conversation.markRead(2)
  emit({ sequence: 3, kind: 'message', data: message('reply-2', 3, 'run-a', 'assistant') })
  assert.equal(sessions.value[0].latestReplySequence, 3)
  assert.equal(sessions.value[0].readSequence || 0, 0)
  const later = conversation.markRead(3)
  second.resolve({ readSequence: 3 })
  await later
  first.resolve({ readSequence: 2 })
  await earlier
  assert.deepEqual(reads, [2, 3])
  assert.equal(sessions.value[0].readSequence, 3)
  assert.equal(conversation.selected.value?.readSequence, 3)
  // Duplicate SSE replay cannot resurrect unread or older metadata.
  emit({ sequence: 2, kind: 'message', data: message('reply-1', 2, 'run-a', 'assistant') })
  assert.equal(sessions.value[0].latestReplySequence, 3)
})

test('a late read receipt cannot mark the next selected conversation read', async t => {
  const receipt = deferred<{ readSequence: number }>()
  let signal: AbortSignal | null | undefined
  const { conversation, sessions } = fixture(t, (path, options) => {
    if (!path.endsWith('/read')) return
    signal = options?.signal
    return receipt.promise
  })
  await conversation.selectSession(session('a'))
  const oldRead = conversation.markRead(10)
  await conversation.selectSession(session('b'))
  assert.equal(signal?.aborted, true)
  receipt.resolve({ readSequence: 10 })
  await oldRead
  assert.equal(conversation.selected.value?.id, 'b')
  assert.equal(conversation.selected.value?.readSequence || 0, 0)
  assert.equal(sessions.value.find(item => item.id === 'b')?.readSequence || 0, 0)
})



test('hiding an active unknown choice also excludes restored choices without switching models', async t => {
  const { conversation, modelCatalog, streams } = fixture(t)
  modelCatalog.value = { ...modelCatalog.value, showUnrecognizedModels: true, models: [
    ...modelCatalog.value.models,
    { key: 'unknown', id: 'private-id', provider: 'openai-chat', recognized: false },
  ] }
  await conversation.selectSession({ ...session('a'), modelKey: 'unknown', manualModelKey: 'unknown' })
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'unknown' }
  conversation.draft.value = 'Keep this draft'
  assert.equal(conversation.selectedModel.value, 'unknown')

  modelCatalog.value = { ...modelCatalog.value, showUnrecognizedModels: false }
  assert.equal(conversation.selectedModel.value, '')
  assert.equal(conversation.selected.value?.modelKey, 'unknown')
  assert.equal(conversation.draft.value, 'Keep this draft')
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'unknown' }
  assert.equal(conversation.selectedModel.value, '')
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'example' }
  assert.equal(conversation.selectedModel.value, 'example')
})

test('hiding the only selected model clears selection without switching on reopen', async t => {
  const { conversation, modelCatalog } = fixture(t)
  const old = { ...session('a'), modelKey: 'unknown', manualModelKey: 'unknown' }
  modelCatalog.value = { default: 'unknown', showUnrecognizedModels: true, models: [
    { key: 'unknown', id: 'private-id', provider: 'openai-chat', recognized: false },
  ] }
  await conversation.selectSession(old)
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'unknown' }
  assert.equal(conversation.selectedModel.value, 'unknown')
  modelCatalog.value = { ...modelCatalog.value, showUnrecognizedModels: false }
  assert.equal(conversation.selectedModel.value, '')
  assert.equal(conversation.canAttachImage.value, false)
  assert.equal(conversation.selectedModel.value, '')
  await conversation.selectSession(old)
  assert.equal(conversation.selectedModel.value, '')
})

test('queued inputs are not clipped and withdrawing appends to the existing draft', async t => {
  const { conversation } = fixture(t, (path, options) => {
    if (path.endsWith('/snapshot')) return Promise.resolve(queueSnapshot('a', Array.from({ length: 30 }, (_, index) => ({ id: 'pending-' + index, status: 'queued', content: 'Pending ' + index }))))
    if (path.endsWith('/withdraw') && options?.method === 'POST') return Promise.resolve({ input: { id: 'pending-0', status: 'withdrawn', content: 'Restored note' }, event: { sequence: 2, kind: 'input_status', data: { id: 'pending-0', status: 'withdrawn' } }, images: [] })
  })
  await conversation.selectSession(session('a'))
  assert.equal(conversation.pendingInputs.value.length, 30)
  conversation.draft.value = 'Unsent note'
  assert.equal(await conversation.mutateInput(conversation.pendingInputs.value[0], 'withdraw'), true)
  assert.equal(conversation.draft.value, 'Unsent note\n\nRestored note')
  assert.equal(conversation.pendingInputs.value.length, 29)
})

test('withdrawing a multi-image input retains all images alongside an existing attachment draft', async t => {
  const input = { id: 'pictures', status: 'queued', content: '', imageCount: 4 }
  const { conversation, error, client } = fixture(t, (path, options) => {
    if (path === '/sessions/a/snapshot') return Promise.resolve(queueSnapshot('a', [input]))
    if (path.endsWith('/withdraw') && options?.method === 'POST') return Promise.resolve({
      input: { ...input, status: 'withdrawn' }, event: { sequence: 2, kind: 'input_status', data: { id: input.id, status: 'withdrawn' } },
      images: Array.from({ length: 4 }, (_, index) => ({ mediaType: 'image/png', hash: String(index).repeat(64), name: `original-${index}.png` })),
    })
  })
  client.image = async path => new Blob(['image-' + path.split('/').at(-1)![0]], { type: 'image/png' })
  await conversation.selectSession(session('a'))
  const draftFiles = Array.from({ length: 3 }, (_, index) => new File(['draft-' + index], `draft-${index}.png`, { type: 'image/png' }))
  conversation.addImages(draftFiles)
  assert.equal(error.value, '')
  assert.equal(conversation.attachedImages.value.length, 3)
  assert.equal(await conversation.mutateInput(input, 'withdraw'), true)
  assert.equal(conversation.attachedImages.value.length, 7)
  assert.deepEqual(conversation.attachedImages.value.slice(0, 3), draftFiles)
  assert.deepEqual(await Promise.all(conversation.attachedImages.value.slice(3).map(file => file.text())), ['image-0', 'image-1', 'image-2', 'image-3'])
  assert.deepEqual(conversation.attachedImages.value.slice(3).map(file => file.name), ['original-0.png', 'original-1.png', 'original-2.png', 'original-3.png'])
  assert.equal(conversation.pendingInputs.value.length, 0)
  conversation.addImages([new File([new Uint8Array(50 * 1048576 + 1)], 'oversized.png', { type: 'image/png' })])
  assert.equal(error.value, '')
  assert.equal(conversation.attachedImages.value.length, 8)
  assert.equal(conversation.attachedPreviewURLs.value[7], '')
  conversation.addImages(Array.from({ length: 25 }, () => new File([], 'excess')))
  assert.equal(error.value, 'imageLimit')
  assert.equal(conversation.attachedImages.value.length, 8)
})

for (const fail of [false, true]) {
  test(`a late withdrawn resource ${fail ? 'failure' : 'success'} cannot affect the next session`, async t => {
    const image = deferred<Blob>(), started = deferred<void>()
    const input = { id: 'pictures', status: 'queued', content: 'Image note', imageCount: 1 }
    const { conversation, client, error } = fixture(t, (path, options) => {
      if (path === '/sessions/a/snapshot') return Promise.resolve(queueSnapshot('a', [input]))
      if (path.endsWith('/withdraw') && options?.method === 'POST') return Promise.resolve({
        input: { ...input, status: 'withdrawn' }, event: { sequence: 2, kind: 'input_status', data: { id: input.id, status: 'withdrawn' } }, images: [{ mediaType: 'image/png', hash: 'a'.repeat(64), name: 'original.png' }],
      })
    })
    let signal: AbortSignal | undefined
    client.image = async (_path, abort) => { signal = abort; started.resolve(); return image.promise }
    await conversation.selectSession(session('a'))
    const withdrawing = conversation.mutateInput(input, 'withdraw')
    await started.promise
    await conversation.selectSession(session('b'))
    error.value = 'Current error'
    assert.equal(signal?.aborted, true)
    if (fail) image.reject(new Error('Old image failure'))
    else image.resolve(new Blob(['image'], { type: 'image/png' }))
    assert.equal(await withdrawing, false)
    assert.equal(conversation.draft.value, 'draft B')
    assert.equal(error.value, 'Current error')
    assert.equal(conversation.attachedImages.value.length, 0)
  })
}



test('opening side reads wait for the current conversation checkpoint, including after a rebuild', async t => {
  const reads: string[] = []
  const opened = new Map<string, ReturnType<typeof deferred<void>>>()
  const { conversation, client, streams } = fixture(t, path => {
    if (/\/(jobs|artifacts|context|context-usage)$/.test(path)) reads.push(path)
    return undefined
  })
  client.streamEvents = async (id, options) => {
    streams.set(id, options)
    await options.beforeConnect?.()
    opened.get(id)?.resolve()
  }
  await conversation.selectSession(session('a'))
  assert.equal(conversation.messages.value.at(-1)?.content, 'a-history')
  assert.deepEqual(reads, [], 'opening the event stream must not queue side requests')
  const stale = streams.get('a')!

  await conversation.selectSession(session('b'))
  assert.equal(stale.signal.aborted, true)
  await stale.onCheckpoint?.({ throughSequence: 1, session: session('a') })
  assert.deepEqual(reads, [], 'a stale stream cannot release the new conversation reads')
  const current = streams.get('b')!
  const point = { throughSequence: 1, session: session('b') }
  await current.onCheckpoint?.(point)
  await current.onCheckpoint?.(point)
  const once = ['artifacts', 'context', 'context-usage', 'jobs'].map(endpoint => `/sessions/b/${endpoint}`)
  assert.deepEqual([...reads].sort(), once, 'heartbeat checkpoints do not repeat initialization reads')

  reads.length = 0
  const rebuilt = deferred<void>()
  opened.set('b', rebuilt)
  conversation.resynchronize()
  await rebuilt.promise
  assert.deepEqual(reads, [], 'snapshot recovery also gives the replacement stream priority')
  await streams.get('b')!.onCheckpoint?.(point)
  assert.deepEqual([...reads].sort(), once)
})

test('auxiliary refresh never reads or replaces the transaction-owned input queue', async t => {
  const queued = { id: 'pending', status: 'queued', content: 'Deliver once' }
  let reads = 0
  const { conversation, streams } = fixture(t, path => {
    if (path.endsWith('/snapshot')) return Promise.resolve(queueSnapshot('a', [queued]))
    if (path.endsWith('/inputs')) { reads++; throw new Error('Queue must come from the transaction snapshot') }
  })
  await conversation.selectSession(session('a'))
  assert.equal(conversation.pendingInputs.value.length, 1)
  const refresh = conversation.refreshConversation()
  streams.get('a')!.onEvent({ sequence: 2, kind: 'input_delivered', data: { id: 'pending', runId: 'run' } })
  await refresh
  assert.equal(reads, 0)
  assert.equal(conversation.pendingInputs.value.length, 0)
})

const compactStatus = (phase: CompactionStatus['phase'], sequence: number, manual = true): CompactionStatus => ({ runId: 'compact-a', phase, sequence, manual })

test('context totals follow runtime and compaction, reject stale snapshots, and reset on session change', async t => {
  const first = deferred<unknown>()
  const { conversation, streams } = fixture(t, path => {
    if (path === '/sessions/a/context-usage') return first.promise
    if (path === '/sessions/b/context-usage') return Promise.resolve({ tokens: 600, sequence: 1 })
  })
  await conversation.selectSession(session('a'))
  const old = streams.get('a')!
  old.onEvent({ sequence: 2, kind: 'context_usage', data: { tokens: 14000 } })
  old.onEvent({ sequence: 3, kind: 'context_usage', data: { tokens: 21000 } })
  old.onEvent({ sequence: 4, kind: 'context_notice', data: { depth: 0, contextUsage: { tokens: 8000 } } })
  old.onEvent({ sequence: 4, kind: 'context_usage', data: { tokens: 21000 } })
  first.resolve({ tokens: 12000, sequence: 1 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(conversation.contextUsage.value?.tokens, 8000)
  old.onEvent({ sequence: 5, kind: 'context_notice', data: { depth: 1, contextUsage: { tokens: 1 } } })
  assert.equal(conversation.contextUsage.value?.tokens, 8000)
  await conversation.selectSession(session('b'))
  await new Promise(resolve => setImmediate(resolve))
  old.onEvent({ sequence: 6, kind: 'context_usage', data: { tokens: 50000 } })
  assert.equal(conversation.contextUsage.value?.tokens, 600)
})

test('manual compaction is idle-only, survives early SSE, and Continue only fills a draft', async t => {
  const post = deferred<unknown>()
  let posts = 0
  let cancels = 0
  const { conversation, streams } = fixture(t, (path, options) => {
    if (path.endsWith('/cancel')) { cancels++; return Promise.resolve({}) }
    if (path.endsWith('/compact')) { posts++; return post.promise }
    if (path.endsWith('/messages') && options?.method !== 'POST') return Promise.resolve([message('u', 1, 'old'), message('a', 2, 'old', 'assistant')])
  })
  await conversation.selectSession(session('a'))
  conversation.draft.value = ''
  const pending = conversation.compactSession()
  await conversation.compactSession()
  assert.equal(posts, 1)
  const stream = streams.get('a')!
  stream.onEvent({ sequence: 3, kind: 'context_status', data: compactStatus('compacting', 3) })
  assert.equal(conversation.manualCompacting.value, true)
  assert.equal(conversation.compacting.value, true)
  assert.equal(conversation.agentWorking.value, false)
  assert.equal(conversation.agentStatus.value, 'contextCompacting')
  await conversation.cancelExecution()
  assert.equal(cancels, 0)
  assert.equal(conversation.canCompact.value, false)
  stream.onEvent({ sequence: 4, kind: 'context_notice', data: { depth: 0, context: compactStatus('compacted', 4) } })
  assert.equal(conversation.manualCompacting.value, true)
  stream.onEvent({ sequence: 5, kind: 'context_status', data: compactStatus('compacting', 5) })
  assert.equal(conversation.manualCompacting.value, true)
  stream.onEvent({ sequence: 6, kind: 'context_status', data: compactStatus('compacted', 6) })
  stream.onEvent({ sequence: 6, kind: 'context_status', data: compactStatus('compacted', 6) })
  stream.onEvent({ sequence: 7, kind: 'context_status', data: compactStatus('interrupted', 7) })
  post.resolve({ runId: 'compact-a', event: { sequence: 3, kind: 'context_status', data: compactStatus('compacting', 3) } })
  await pending
  assert.equal(conversation.compaction.value?.phase, 'compacted')
  assert.equal(conversation.selected.value?.executing, false)
  assert.equal(conversation.continueAfterCompaction.value, true)
  assert.equal(conversation.fillContinueDraft(), true)
  assert.equal(conversation.draft.value, 'continueConversation')
  assert.equal(conversation.continueAfterCompaction.value, false)
  assert.equal(posts, 1)
  assert.equal(conversation.messages.value.length, 2)
})

test('manual success restores after refresh and protects existing text and attachments', async t => {
  const { conversation } = fixture(t, path => {
    if (path.endsWith('/context')) return Promise.resolve(compactStatus('compacted', 9))
  })
  const restored = deferred<void>()
  const stop = watch(conversation.compaction, value => { if (value?.phase === 'compacted') restored.resolve() })
  t.after(stop)
  await conversation.selectSession(session('a'))
  await restored.promise
  assert.equal(conversation.fillContinueDraft(), false)
  assert.equal(conversation.draft.value, 'draft A')
  conversation.draft.value = ''
  conversation.attachedImages.value = [new File(['image'], 'image.png', { type: 'image/png' })]
  assert.equal(conversation.fillContinueDraft(), false)
  conversation.attachedImages.value = []
  assert.equal(conversation.continueAfterCompaction.value, true)
  await conversation.selectSession(session('b'))
  assert.equal(conversation.draft.value, 'draft B')
})

test('automatic compaction failure remains visible and never offers manual Continue', async t => {
  const { conversation, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  conversation.draft.value = ''
  const stream = streams.get('a')!
  stream.onEvent({ sequence: 2, kind: 'message', data: message('u', 2, 'run') })
  stream.onEvent({ sequence: 3, kind: 'context_status', data: { ...compactStatus('compacting', 3, false), runId: 'run' } })
  assert.equal(conversation.agentStatus.value, 'contextCompacting')
  assert.equal(conversation.compacting.value, true)
  stream.onEvent({ sequence: 4, kind: 'context_notice', data: { depth: 0, context: { ...compactStatus('compacted', 4, false), runId: 'run' } } })
  assert.equal(conversation.compacting.value, false)
  stream.onEvent({ sequence: 5, kind: 'context_status', data: { ...compactStatus('compacting', 5, false), runId: 'run' } })
  assert.equal(conversation.compacting.value, true)
  stream.onEvent({ sequence: 6, kind: 'run_finished', data: { runId: 'run', status: 'failed', message: { ...message('f', 6, 'run', 'assistant'), content: 'overflow recovery failed', failure: true } } })
  assert.equal(conversation.compaction.value?.phase, 'failed')
  assert.equal(conversation.compaction.value?.error, 'overflow recovery failed')
  assert.equal(conversation.compactionResult.value?.phase, 'failed')
  assert.equal(conversation.agentWorking.value, false)
  assert.equal(conversation.continueAfterCompaction.value, false)
  stream.onEvent({ sequence: 7, kind: 'message', data: message('next', 7, 'new-run') })
  assert.equal(Boolean(conversation.compactionResult.value), false)
  assert.equal(conversation.compacting.value, false)
  assert.notEqual(conversation.agentStatus.value, 'contextCompacting')
  stream.onEvent({ sequence: 8, kind: 'context_status', data: { ...compactStatus('compacting', 8, false), runId: 'new-run' } })
  stream.onEvent({ sequence: 9, kind: 'run_finished', data: { runId: 'new-run', status: 'interrupted', reason: 'Worker exited' } })
  assert.equal(conversation.compactionResult.value?.phase, 'interrupted')
  assert.equal(conversation.compactionResult.value?.error, 'Worker exited')
  assert.equal(conversation.compacting.value, false)
})

test('a late compaction POST or SSE cannot modify a different session', async t => {
  const post = deferred<unknown>()
  const { conversation, streams } = fixture(t, path => {
    if (path.endsWith('/compact')) return post.promise
    if (path.endsWith('/messages')) return Promise.resolve([message('u', 1, 'old'), message('a', 2, 'old', 'assistant')])
  })
  await conversation.selectSession(session('a'))
  const pending = conversation.compactSession()
  const old = streams.get('a')!
  await conversation.selectSession(session('b'))
  old.onEvent({ sequence: 4, kind: 'context_status', data: compactStatus('compacted', 4) })
  post.resolve({ runId: 'compact-a', event: { sequence: 3, kind: 'context_status', data: compactStatus('compacting', 3) } })
  await pending
  assert.equal(conversation.compaction.value, null)
  assert.equal(conversation.compactionRequestPending.value, false)
  assert.equal(conversation.draft.value, 'draft B')
})

test('successful send dismisses Continue, while failed send preserves the draft and suggestion', async t => {
  let fail = true
  const { conversation } = fixture(t, (path, options) => {
    if (path.endsWith('/context')) return Promise.resolve(compactStatus('compacted', 9))
    if (path.endsWith('/messages') && options?.method === 'POST') return fail ? Promise.reject(new Error('offline')) : Promise.resolve({ runId: 'new', message: message('u', 10, 'new') })
  })
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'continue'
  await conversation.send()
  assert.equal(conversation.draft.value, 'continue')
  conversation.draft.value = ''
  assert.equal(conversation.continueAfterCompaction.value, true)
  conversation.fillContinueDraft()
  fail = false
  await conversation.send()
  assert.equal(conversation.continueAfterCompaction.value, false)
  assert.equal(conversation.draft.value, '')
})

test('welcome view follows the configured model without copying its default effort', t => {
  const { conversation, preferences, modelCatalog } = fixture(t)
  preferences.ready.value = false
  modelCatalog.value = { default: '', models: [] }
  preferences.rememberedModel.value = { key: 'other' }
  modelCatalog.value = { default: 'example', models: [
    { key: 'example', id: 'model', provider: 'openai-chat', recognized: true },
    { key: 'other', id: 'other-id', provider: 'openai-chat', recognized: true, reasoningOptions: ['low', 'high'], defaultReasoningEffort: 'high' },
  ] }
  preferences.ready.value = true
  assert.equal(conversation.selected.value, null)
  assert.equal(conversation.selectedModel.value, 'example')
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'other' }
  assert.equal(conversation.selectedModel.value, 'other')
  assert.equal(conversation.selectedReasoning.value, '')
  assert.equal(conversation.selectedModelInfo.value?.defaultReasoningEffort, 'high')
})

test('budget and toggle overrides stay in one conversation, including when returning home', async t => {
  let requestBody: Record<string, unknown> = {}
  const { conversation, modelCatalog, saved } = fixture(t, (path, options) => {
    if (path.endsWith('/messages') && options?.method === 'POST') {
      requestBody = JSON.parse(String(options.body))
      return Promise.resolve({ message: message('reply', 2, 'run') })
    }
  })
  modelCatalog.value.models[0]!.reasoningOptions = ['off', 'on', 'budget:1024', 'budget:8192']
  modelCatalog.value.models[0]!.defaultReasoningEffort = 'on'
  assert.equal(conversation.selectedReasoning.value, '')
  assert.deepEqual(conversation.reasoningChoices.value.map(option => option.label), [
    'reasoningOff', 'reasoningOn', 'reasoningBudget', 'reasoningBudget',
  ])
  await conversation.selectSession(session('a'))
  conversation.selectedReasoning.value = 'budget:8192'
  assert.equal(saved.has('vista-reasoning-by-model'), false)
  assert.equal(conversation.selectedReasoning.value, 'budget:8192')
  conversation.draft.value = 'Use this budget'
  await conversation.send()
  assert.equal(requestBody.reasoningEffort, 'budget:8192')
  conversation.selectedReasoning.value = 'off'
  assert.equal(conversation.selectedModelInfo.value?.defaultReasoningEffort, 'on')
  conversation.draft.value = 'Disable thinking'
  await conversation.send()
  assert.equal(requestBody.reasoningEffort, 'off')
  conversation.clearSession()
  assert.equal(conversation.selectedReasoning.value, '')
  await conversation.selectSession(session('b'))
  assert.equal(conversation.selectedReasoning.value, '')
})

test('new conversation preparation creates no record and preserves the welcome text and attachments across sessions', async t => {
  let posts = 0
  const { conversation, saved } = fixture(t, (_, options) => {
    if (options?.method === 'POST') posts++
    return undefined
  })
  conversation.draft.value = 'Unsent welcome question'
  const image = new File(['png'], 'welcome.png', { type: 'image/png' })
  conversation.addImages([image])
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Session A draft'
  conversation.clearSession()
  assert.equal(posts, 0)
  assert.equal(conversation.selected.value, null)
  assert.equal(conversation.draft.value, 'Unsent welcome question')
  assert.equal(saved.get(welcomeDraftStorageKey), 'Unsent welcome question')
  assert.equal(saved.get('vista-session-draft:a'), 'Session A draft')
  assert.equal(conversation.attachedImages.value[0], image)
  // Reopening home or its settings does not clear the prepared draft.
  conversation.clearSession()
  assert.equal(conversation.draft.value, 'Unsent welcome question')
  assert.equal(conversation.attachedImages.value[0], image)
})

test('the first welcome send creates one session and sends the exact chosen model, effort, text and attachment once', async t => {
  const creating = deferred<unknown>()
  const requested = deferred<void>()
  const posts: Array<{ path: string; body: unknown }> = []
  const destinations: string[] = []
  const created = { ...session('first'), modelKey: 'second', manualModelKey: 'second' }
  const { conversation, modelCatalog, saved, busy } = fixture(t, (path, options) => {
    if (path.includes('/uploads')) {
      posts.push({ path, body: path.endsWith('/uploads') ? JSON.parse(String(options?.body)) : options?.body })
      if (path.endsWith('/complete')) return Promise.resolve({ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'welcome.png', bytes: 3 })
      return Promise.resolve({ id: 'upload', bytes: 3, chunkBytes: 3, offset: options?.method === 'PATCH' ? 3 : 0 })
    }
    if (options?.method !== 'POST') return
    posts.push({ path, body: JSON.parse(String(options.body)) })
    if (path === '/sessions') { requested.resolve(); return creating.promise }
    if (path === '/sessions/first/messages') return Promise.resolve({ runId: 'first-run', message: message('first-user', 1, 'first-run') })
  }, async item => { destinations.push(item.id) })
  modelCatalog.value.models.push({ key: 'second', id: 'model-second', provider: 'openai-chat', recognized: true, reasoningOptions: ['low', 'high'], inputModalities: ['text', 'image'] })
  modelCatalog.value = { ...modelCatalog.value, conversationDefault: 'second' }
  conversation.selectedReasoning.value = 'high'
  conversation.draft.value = 'Exact first message'
  conversation.addImages([new File(['png'], 'welcome.png', { type: 'image/png' })])
  const sending = conversation.send()
  await requested.promise
  assert.equal(busy.value, true)
  await conversation.send()
  assert.equal(posts.length, 1)
  creating.resolve(created)
  await sending
  assert.deepEqual(posts.map(item => item.path), ['/sessions', '/sessions/first/uploads', '/sessions/first/uploads/upload?offset=0', '/sessions/first/uploads/upload/complete', '/sessions/first/messages'])
  assert.deepEqual(posts[1].body, { name: 'welcome.png', bytes: 3, sha256: '8f8cbb7dcf46e0bc7d53265749a6c17d116093a6ba95e442764060c76fd4a86c' })
  assert.equal(await (posts[2].body as Blob).text(), 'png')
  assert.deepEqual(posts[4].body, {
    content: 'Exact first message', images: [{ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'welcome.png', bytes: 3, referenceOnly: true }],
    modelKey: 'second', reasoningEffort: 'high', processingTier: '',
  })
  assert.deepEqual(destinations, ['first'])
  assert.equal(conversation.selected.value?.id, 'first')
  assert.equal(conversation.activeRunID.value, 'first-run')
  assert.equal(conversation.draft.value, '')
  assert.equal(conversation.attachedImages.value.length, 0)
  assert.equal(saved.has(welcomeDraftStorageKey), false)
  assert.equal(busy.value, false)
})

test('a failed first session creation preserves the welcome draft and attachment for retry', async t => {
  let creates = 0
  const { conversation, error, busy } = fixture(t, (path, options) => {
    if (path === '/sessions' && options?.method === 'POST') { creates++; return Promise.reject(new Error('creation failed')) }
  })
  conversation.draft.value = 'Keep this question'
  const image = new File(['png'], 'keep.png', { type: 'image/png' })
  conversation.addImages([image])
  await conversation.send()
  assert.equal(creates, 1)
  assert.equal(conversation.selected.value, null)
  assert.equal(conversation.draft.value, 'Keep this question')
  assert.equal(conversation.attachedImages.value[0], image)
  assert.equal(busy.value, false)
  assert.match(error.value, /creation failed/)
})

test('failure analysis sends once into a new conversation with the current selection and preserves source drafts', async t => {
  const creating = deferred<Session>()
  const requested = deferred<void>()
  const posts: { path: string; body: Record<string, unknown> }[] = []
  const destinations: string[] = []
  const f = fixture(t, (path, options) => {
    if (options?.method !== 'POST') return
    posts.push({ path, body: JSON.parse(String(options.body)) })
    if (path === '/sessions') { requested.resolve(); return creating.promise }
    if (path === '/sessions/analysis/messages') return Promise.resolve({ runId: 'analysis-run', message: message('analysis-user', 1, 'analysis-run') })
  }, async item => { destinations.push(item.id) })
  f.conversation.draft.value = 'Unsent home draft'
  await f.conversation.selectSession(session('a'))
  f.conversation.draft.value = 'Keep my source draft'
  f.conversation.quoteSelection({ text: 'Original quote', role: 'assistant' })
  const attachment = new File(['png'], 'unsent.png', { type: 'image/png' })
  f.conversation.addImages([attachment])
  f.conversation.selectedReasoning.value = 'high'
  const sourceMessages = [message('source-question', 2, 'failed-run'),
    { ...message('source-error', 3, 'failed-run', 'assistant'), failure: true, content: 'HTTP 400 <|start|>' }]
  f.conversation.messages.value = sourceMessages
  const failure = { kind: 'execution' as const, runId: 'failed-run', sequence: 3, error: sourceMessages[1]!.content }
  const opening = f.conversation.analyzeFailure(failure)
  await requested.promise
  await f.conversation.analyzeFailure(failure)
  assert.equal(posts.length, 1)
  assert.equal(f.conversation.selected.value?.id, 'a')
  assert.equal(f.conversation.draft.value, 'Keep my source draft')
  creating.resolve(session('analysis'))
  await opening
  assert.deepEqual(posts.map(item => item.path), ['/sessions', '/sessions/analysis/messages'])
  assert.deepEqual({ ...posts[1]!.body, content: undefined }, {
    content: undefined, images: [], modelKey: 'example', reasoningEffort: 'high', processingTier: '',
  })
  assert.ok(String(posts[1]!.body.content).startsWith('failureAnalysisPrompt'))
  assert.ok(!String(posts[1]!.body.content).includes('<|start|>'))
  assert.deepEqual(destinations, ['analysis'])
  assert.equal(f.conversation.selected.value?.id, 'analysis')
  assert.equal(f.saved.get('vista-session-draft:a'), 'Keep my source draft')
  assert.equal(f.saved.get(welcomeDraftStorageKey), 'Unsent home draft')
  assert.equal(JSON.parse(f.saved.get(quoteStoragePrefix + 'a')!).items[0].text, 'Original quote')
  assert.equal(f.refreshes(), 0)
  assert.equal(f.busy.value, false)
  assert.equal(f.conversation.analyzingFailure.value, '')
  assert.equal(f.conversation.attachedImages.value.length, 0)
  await f.conversation.selectSession(session('a'))
  assert.equal(f.conversation.draft.value, 'Keep my source draft')
  assert.equal(f.conversation.attachedImages.value[0], attachment)
  assert.equal(f.conversation.quotedTexts.value[0]?.text, 'Original quote')
})


test('failure analysis restores persisted selection when routing uses the earlier creation summary', async t => {
  const created: Session = { ...session('analysis') }
  const persisted: Session = { ...created }
  let submitted: Record<string, unknown> = {}
  const f = fixture(t, (path, options) => {
    if (path === '/sessions/analysis/snapshot') return Promise.resolve({ session: persisted,
      throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
    if (options?.method !== 'POST') return
    if (path === '/sessions') return Promise.resolve(created)
    if (path === '/sessions/analysis/messages') {
      submitted = JSON.parse(String(options.body))
      // A shared-state response from creation arrives before navigation,
      // while the first message has already persisted auto/quality.
      f.sessions.value = [...f.sessions.value.filter(item => item.id !== created.id), created]
      return Promise.resolve({})
    }
  }, async item => { await f.conversation.selectSession(f.sessions.value.find(entry => entry.id === item.id)!) })
  await f.conversation.selectSession({ ...session('a') })
  await f.conversation.analyzeFailure({ kind: 'compaction', runId: 'compact-run', error: 'Failed to compact' })
  assert.equal(submitted.modelKey, 'example')
  assert.equal(f.conversation.selected.value?.id, 'analysis')
})

test('a rejected diagnostic first message keeps its retry choice despite the empty saved snapshot', async t => {
  const created: Session = { ...session('analysis') }
  const f = fixture(t, (path, options) => {
    if (path === '/sessions/analysis/snapshot') return Promise.resolve({ session: created,
      throughSequence: 0, messages: [], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
    if (options?.method !== 'POST') return
    if (path === '/sessions') return Promise.resolve(created)
    if (path === '/sessions/analysis/messages') return Promise.reject(new Error('capacity unavailable'))
  })
  await f.conversation.selectSession({ ...session('a') })
  await f.conversation.analyzeFailure({ kind: 'compaction', runId: 'compact-run', error: 'Failed to compact' })
  assert.equal(f.conversation.selected.value?.id, created.id)
  assert.match(f.conversation.draft.value, /Failed to compact/)
  assert.match(f.error.value, /capacity unavailable/)
})

test('failed diagnostic creation leaves the source intact and a rejected first send keeps a retry draft', async t => {
  let creates = 0
  const f = fixture(t, (path, options) => {
    if (options?.method !== 'POST') return
    if (path === '/sessions') return ++creates === 1 ? Promise.reject(new Error('creation failed')) : Promise.resolve(session('analysis'))
    if (path === '/sessions/analysis/messages') return Promise.reject(new Error('capacity unavailable'))
  })
  await f.conversation.selectSession(session('a'))
  f.conversation.draft.value = 'Keep my source draft'
  const failure = { kind: 'execution' as const, runId: 'failed-run', error: 'Original error' }
  await f.conversation.analyzeFailure(failure)
  assert.equal(f.conversation.selected.value?.id, 'a')
  assert.equal(f.conversation.draft.value, 'Keep my source draft')
  assert.match(f.error.value, /creation failed/)
  await f.conversation.analyzeFailure(failure)
  assert.equal(f.conversation.selected.value?.id, 'analysis')
  assert.match(f.conversation.draft.value, /Original error/)
  assert.match(f.saved.get('vista-session-draft:analysis')!, /Original error/)
  assert.equal(f.saved.get('vista-session-draft:a'), 'Keep my source draft')
  assert.match(f.error.value, /capacity unavailable/)
  assert.equal(f.busy.value, false)
})

test('navigating away during diagnostic creation prevents a late response from sending or changing the active view', async t => {
  const creating = deferred<Session>(), requested = deferred<void>()
  let sends = 0
  const f = fixture(t, (path, options) => {
    if (options?.method !== 'POST') return
    if (path === '/sessions') { requested.resolve(); return creating.promise }
    if (path.endsWith('/messages')) { sends++; return Promise.resolve({}) }
  })
  await f.conversation.selectSession(session('a'))
  const opening = f.conversation.analyzeFailure({ kind: 'execution', runId: 'failed-run', error: 'Failed' })
  await requested.promise
  await f.conversation.selectSession(session('b'))
  creating.resolve(session('analysis'))
  await opening
  assert.equal(sends, 0)
  assert.equal(f.conversation.selected.value?.id, 'b')
  assert.equal(f.conversation.draft.value, 'draft B')
  assert.equal(f.busy.value, false)
})

test('a failed first message keeps the created session and retry sends without creating another record', async t => {
  let creates = 0
  let sends = 0
  const { conversation, error, saved } = fixture(t, (path, options) => {
    if (path.endsWith('/complete')) return Promise.resolve({ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'keep.png', bytes: 3 })
    if (path.includes('/uploads')) return Promise.resolve({ id: 'upload', bytes: 3, chunkBytes: 3, offset: options?.method === 'PATCH' ? 3 : 0 })
    if (options?.method !== 'POST') return
    if (path === '/sessions') { creates++; return Promise.resolve(session('first')) }
    if (path === '/sessions/first/messages') {
      if (++sends === 1) return Promise.reject(new Error('message rejected'))
      return Promise.resolve({ runId: 'first-run', message: message('first-user', 1, 'first-run') })
    }
  })
  conversation.draft.value = 'Retry this exact text'
  const image = new File(['png'], 'keep.png', { type: 'image/png' })
  conversation.addImages([image])
  await conversation.send()
  assert.equal(conversation.selected.value?.id, 'first')
  assert.equal(conversation.draft.value, 'Retry this exact text')
  assert.equal(saved.get('vista-session-draft:first'), 'Retry this exact text')
  assert.equal(conversation.attachedImages.value[0], image)
  assert.match(error.value, /message rejected/)
  await conversation.send()
  assert.equal(creates, 1)
  assert.equal(sends, 2)
  assert.equal(conversation.draft.value, '')
})


test('leaving home during first creation rejects its late result and preserves the new session draft', async t => {
  const creation = deferred<unknown>()
  const requested = deferred<void>()
  let sent = false
  const { conversation } = fixture(t, (path, options) => {
    if (options?.method !== 'POST') return
    if (path === '/sessions') { requested.resolve(); return creation.promise }
    sent = true
    return Promise.resolve({})
  })
  conversation.draft.value = 'Home question'
  const sending = conversation.send()
  await requested.promise
  await conversation.selectSession(session('b'))
  conversation.draft.value = 'Keep B'
  creation.resolve(session('first'))
  await sending
  assert.equal(conversation.selected.value?.id, 'b')
  assert.equal(conversation.draft.value, 'Keep B')
  assert.equal(sent, false)
})

test('full reply reads deduplicate and copying prepared text needs no second body cache', async t => {
  const loading = deferred<OutputView>()
  const paths: string[] = []
  const full = '# Report\n\n' + '完整正文🙂\n'.repeat(1200) + '\nEnd of report'
  const reply: Message = { ...message('long-reply', 2, 'run-a', 'assistant'), content: full.slice(0, 100), outputTurn: 7, outputBytes: Buffer.byteLength(full) }
  const { conversation } = fixture(t, path => {
    if (path.includes('/model-output?')) { paths.push(path); return loading.promise }
  })
  await conversation.selectSession(session('a'))
  conversation.messages.value = [reply]
  const read = conversation.readModelOutput(reply)
  const copy = conversation.fullMessageText(reply)
  assert.deepEqual(paths, ['/sessions/a/runs/run-a/model-output?turn=7&full=1'])
  assert.equal(conversation.modelOutputLoading.value[reply.id], true)
  loading.resolve({ content: full, offset: 0, nextOffset: reply.outputBytes!, availableBytes: reply.outputBytes! })
  await read
  assert.equal(await copy, full)
  assert.equal(conversation.modelOutput.value[reply.id], undefined)
  assert.equal(conversation.modelOutputLoading.value[reply.id], false)
  assert.equal(await conversation.fullMessageText({ ...reply, content: full }), full)
  assert.equal(paths.length, 1)
})

test('copying a small final fragment returns the whole canonical reply without a body request', async t => {
  let reads = 0
  const { conversation, streams } = fixture(t, path => {
    if (path.includes('/model-output?')) { reads++; return Promise.reject(new Error('Unnecessary body read')) }
  })
  await conversation.selectSession(session('a'))
  const emit = (sequence: number, kind: string, data: object) => streams.get('a')!.onEvent({ sequence, kind, data: { runId: 'history', taskId: 'main', turn: 1, ...data } })
  emit(2, 'model_delta', { offset: 0, content: 'Opening🙂' })
  emit(3, 'model_reasoning_delta', { content: 'Reasoning' })
  emit(4, 'model_delta', { offset: Buffer.byteLength('Opening🙂'), content: 'Answer' })
  emit(5, 'model_result', {})
  emit(6, 'run_finished', { status: 'succeeded', message: { ...message('reply', 6, 'history', 'assistant'),
    content: 'Opening🙂Answer', outputTurn: 1, outputBytes: Buffer.byteLength('Opening🙂Answer') } })
  const final = conversation.displayMessages.value.find(row => row.id === 'reply')!
  assert.equal(final.content, 'Answer')
  assert.equal(await conversation.fullMessageText(final), 'Opening🙂Answer')
  conversation.releaseDisplayOutput(final)
  assert.equal(await conversation.fullMessageText(final), 'Opening🙂Answer')
  assert.equal(reads, 0)
})

test('split output snapshots retain the terminal reply version and complete history bodies', async t => {
  const opening = 'Opening🙂', answer = 'Answer', full = opening + answer
  let reads = 0
  const { conversation, streams } = fixture(t, path => {
    if (path.includes('/model-output?')) {
      reads++
      return Promise.resolve({ content: full, offset: 0, nextOffset: Buffer.byteLength(full), availableBytes: Buffer.byteLength(full), lastSequence: 4 })
    }
  })
  await conversation.selectSession(session('a'))
  const emit = (sequence: number, kind: string, data: object) => streams.get('a')!.onEvent({ sequence, kind, data: { runId: 'history', taskId: 'main', turn: 1, ...data } })
  emit(2, 'model_delta', { offset: 0, content: opening })
  emit(3, 'model_reasoning_delta', { content: 'Reasoning' })
  emit(4, 'model_delta', { offset: Buffer.byteLength(opening), content: answer })
  emit(5, 'model_result', {})
  emit(6, 'run_finished', { status: 'succeeded', message: { ...message('reply', 6, 'history', 'assistant'), content: full, outputTurn: 1, outputBytes: Buffer.byteLength(full) } })
  const rows = conversation.displayMessages.value.filter(row => row.outputTurn === 1)
  for (const evicted of [false, true]) {
    if (evicted) conversation.releaseDisplayOutput(rows[0]!)
    const bodies = await conversation.readDisplayOutput(rows[0]!)
    for (const row of rows) {
      assert.equal(bodies?.get(row.displayKey)?.version, displayBodyVersion(row))
      assert.equal(bodies?.get(row.displayKey)?.text, row.progress ? opening : answer)
    }
  }
  const scope = effectScope()
  t.after(() => scope.stop())
  const history = scope.run(() => useConversationHistory({
    items: conversation.displayMessages, session: () => conversation.selected.value?.id, revision: conversation.viewRevision,
    synchronized: () => conversation.snapshotReady.value, paused: () => false,
    output: conversation.readDisplayOutput,
    text: row => row.content, release: conversation.releaseDisplayOutput,
    hasOlder: () => false, older: async () => {},
  }))!
  history.setVisible(conversation.displayMessages.value.map(row => row.displayKey))
  await nextTick(); await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(history.items.value.filter(row => row.outputTurn === 1).map(row => row.content), [opening, answer])
  assert.equal(history.missing.value.size, 0)
  assert.equal(await conversation.fullMessageText(rows[1]!), full)
  assert.equal(reads, 1)
})

test('a late full reply cannot replace output or errors in a new session', async t => {
  const loading = deferred<OutputView>()
  let signal: AbortSignal | null | undefined
  const { conversation } = fixture(t, (path, options) => {
    if (path.includes('/model-output?')) { signal = options?.signal; return loading.promise }
  })
  const reply: Message = { ...message('long-reply', 2, 'run-a', 'assistant'), outputTurn: 1, outputBytes: 12000 }
  await conversation.selectSession(session('a'))
  const read = conversation.readModelOutput(reply)
  await conversation.selectSession(session('b'))
  assert.equal(signal?.aborted, true)
  loading.resolve({ content: 'old session text', offset: 0, nextOffset: 12000, availableBytes: 12000 })
  await read
  assert.deepEqual(conversation.modelOutput.value, {})
  assert.deepEqual(conversation.modelOutputLoading.value, {})
  assert.deepEqual(conversation.modelOutputFailure.value, {})
})

test('a failed full reply keeps its preview and retries only when requested', async t => {
  let attempts = 0
  const { conversation } = fixture(t, path => {
    if (!path.includes('/model-output?')) return
    if (++attempts === 1) return Promise.reject(new Error('temporarily unavailable'))
    return Promise.resolve({ content: 'recovered full report', offset: 0, nextOffset: 12000, availableBytes: 12000 })
  })
  const reply: Message = { ...message('long-reply', 2, 'run-a', 'assistant'), content: 'saved preview', outputTurn: 1, outputBytes: 12000 }
  await conversation.selectSession(session('a'))
  conversation.messages.value = [reply]
  await conversation.readModelOutput(reply)
  assert.equal(conversation.modelOutput.value[reply.id], undefined)
  assert.match(conversation.modelOutputFailure.value[reply.id], /temporarily unavailable/)
  await conversation.readModelOutput(reply)
  assert.equal(attempts, 1)
  await conversation.readModelOutput(reply, true)
  assert.equal(attempts, 2)
  assert.equal(conversation.modelOutputFailure.value[reply.id], '')
  assert.equal(conversation.modelOutput.value[reply.id].content, 'recovered full report')
})

for (const failures of [1, 2]) test(`summary history recovers its full body after ${failures} failed reads`, async t => {
  const full = '<>'.repeat(3600)
  const preview = full.slice(0, 2048)
  const bytes = Buffer.byteLength(full)
  let attempts = 0
  const { conversation } = fixture(t, path => {
    if (!path.includes('/model-output?')) return
    if (++attempts <= failures) return Promise.reject(new Error('temporarily unavailable'))
    return Promise.resolve({ content: full, offset: 0, nextOffset: bytes, availableBytes: bytes })
  })
  await conversation.selectSession(session('a'))
  const reply: Message = { ...message('summary', 2, 'run-a', 'assistant'), contextSummary: true,
    content: preview, outputTurn: 1, outputBytes: bytes }
  conversation.messages.value = [reply]
  const scope = effectScope()
  t.after(() => scope.stop())
  const history = scope.run(() => useConversationHistory({
    items: conversation.displayMessages, session: () => conversation.selected.value?.id, revision: conversation.viewRevision,
    synchronized: () => conversation.snapshotReady.value, paused: () => false,
    output: conversation.readDisplayOutput,
    text: row => row.mainOutput ? row.content : conversation.modelOutput.value[row.id]?.content ?? row.content,
    release: conversation.releaseDisplayOutput, hasOlder: () => false, older: async () => {},
  }))!
  history.setVisible(conversation.displayMessages.value.map(row => row.displayKey))
  const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)) }
  await settle()
  assert.equal(history.prepared.value, true)
  assert.equal(history.items.value[0]!.content, preview)
  assert.match(conversation.modelOutputFailure.value[reply.id], /temporarily unavailable/)
  assert.equal(history.missing.value.size, 0, 'A failed row shows its preview and Retry instead of a loading placeholder')
  history.setVisible([reply.id])
  await history.prepare()
  await settle()
  assert.equal(attempts, 1, 'Rendering a failed row does not automatically retry')
  for (let retry = 1; retry < failures; retry++) {
    await history.retry(history.items.value[0]!)
    await settle()
    assert.equal(history.items.value[0]!.content, preview)
    assert.match(conversation.modelOutputFailure.value[reply.id], /temporarily unavailable/)
  }
  const row = history.items.value[0]!
  await Promise.all([history.retry(row), history.retry(row)])
  await settle()
  assert.equal(attempts, failures + 1)
  assert.equal(conversation.modelOutputFailure.value[reply.id], '')
  assert.equal(history.items.value[0]!.content, full)
  assert.equal(conversation.modelOutput.value[reply.id], undefined, 'Prepared history owns the text after releasing its source buffer')
  assert.equal(await conversation.fullMessageText(history.items.value[0]!), full)
  await history.prepare()
  await settle()
  assert.equal(history.items.value[0]!.content, full)
  assert.equal(attempts, failures + 1, 'Preparing and copying recovered text do not reread it')
})

test('recalling from an older history window finds the latest user behind a full assistant page without replacing history', async t => {
  const paths: string[] = []
  let latestRequests = 0
  const olderWindow = [message('older question', 10, 'old-run'), message('older reply', 20, 'old-run', 'assistant')]
  const { conversation, saved } = fixture(t, path => {
    if (path === '/sessions/a/messages') {
      paths.push(path)
      return Promise.resolve(++latestRequests === 1 ? olderWindow
        : Array.from({ length: 100 }, (_, index) => message(`latest reply ${index}`, 201 + index, 'latest-run', 'assistant')))
    }
    if (path === '/sessions/a/messages?before=201') {
      paths.push(path)
      return Promise.resolve([message('latest question', 150, 'latest-run'), message('first reply', 200, 'latest-run', 'assistant')])
    }
  })
  await conversation.selectSession(session('a'))
  conversation.hasNewer.value = true
  conversation.draft.value = ''
  const displayedHistory = conversation.messages.value

  assert.equal(await conversation.recallLastUserMessage(), true)
  assert.equal(conversation.draft.value, 'latest question')
  assert.equal(saved.get('vista-session-draft:a'), 'latest question')
  assert.equal(conversation.messages.value, displayedHistory)
  assert.deepEqual(conversation.messages.value, olderWindow)
  assert.equal(conversation.hasNewer.value, true)
  assert.deepEqual(paths, ['/sessions/a/messages', '/sessions/a/messages', '/sessions/a/messages?before=201'])
})

test('recall can page before a compact snapshot with no user message', async t => {
  const latest = message('latest reply', 30, 'reply', 'assistant')
  const question = message('previous question', 5, 'earlier')
  let olderReads = 0
  const { conversation } = fixture(t, path => {
    if (path === '/sessions/a/snapshot') return Promise.resolve({ session: session('a'), throughSequence: 30,
      messages: [latest], events: [], hasOlder: true, queuedInputs: [], hasOlderEvents: true })
    if (path === '/sessions/a/messages?before=30') { olderReads++; return Promise.resolve([question]) }
  })
  await conversation.selectSession(session('a'))
  conversation.draft.value = ''
  assert.equal(await conversation.recallLastUserMessage(), true)
  assert.equal(conversation.draft.value, question.content)
  assert.equal(olderReads, 1)
  assert.deepEqual(conversation.messages.value, [latest])
})

test('a pending recall cannot restore text after the user edits and clears the draft', async t => {
  const latest = deferred<Message[]>()
  let recalling = false
  const { conversation, saved } = fixture(t, path => {
    if (recalling && path === '/sessions/a/messages') return latest.promise
  })
  await conversation.selectSession(session('a'))
  conversation.hasNewer.value = true
  conversation.draft.value = ''
  recalling = true
  const recall = conversation.recallLastUserMessage()
  conversation.draft.value = 'new draft entered while loading'
  conversation.draft.value = ''
  latest.resolve([message('previous question', 100, 'latest-run')])

  assert.equal(await recall, false)
  assert.equal(conversation.draft.value, '')
  assert.equal(saved.has('vista-session-draft:a'), false)
  assert.deepEqual(conversation.messages.value.map(item => item.id), ['a-history'])
})

test('a pending recall cannot overwrite the next session draft', async t => {
  const latest = deferred<Message[]>()
  let recalling = false
  let signal: AbortSignal | null | undefined
  const { conversation, saved } = fixture(t, (path, options) => {
    if (recalling && path === '/sessions/a/messages') { signal = options?.signal; return latest.promise }
  })
  await conversation.selectSession(session('a'))
  conversation.hasNewer.value = true
  conversation.draft.value = ''
  recalling = true
  const recall = conversation.recallLastUserMessage()
  await conversation.selectSession(session('b'))
  assert.equal(signal?.aborted, true)
  latest.resolve([message('previous A question', 100, 'run-a')])

  assert.equal(await recall, false)
  assert.equal(conversation.selected.value?.id, 'b')
  assert.equal(conversation.draft.value, 'draft B')
  assert.equal(saved.get('vista-session-draft:b'), 'draft B')
  assert.deepEqual(conversation.messages.value.map(item => item.id), ['b-history'])
})

test('structured question submission uses the pending run and selected model without consuming composer draft', async t => {
  const sent = deferred<unknown>()
  let requestBody: Record<string, any> | undefined
  let posts = 0
  const { conversation, sessions, busy } = fixture(t, (path, options) => {
    if (path === '/sessions/a/messages' && options?.method === 'POST') {
      posts++
      requestBody = JSON.parse(String(options.body))
      return sent.promise
    }
  })
  sessions.value[0] = { ...session('a'), pendingReply: questionPending() }
  await conversation.selectSession(sessions.value[0])
  conversation.selectedReasoning.value = 'high'
  conversation.draft.value = 'unsent separate message'
  const submission = conversation.submitQuestion('question-run', [{ options: ['B'] }])
  assert.equal(busy.value, true)
  assert.equal(await conversation.submitQuestion('question-run', [{ options: ['A'] }]), false)
  assert.equal(posts, 1)
  assert.deepEqual(requestBody, { questionReply: { runId: 'question-run', answers: [{ options: ['B'] }] }, modelKey: 'example', reasoningEffort: 'high', processingTier: '' })
  assert.equal(conversation.draft.value, 'unsent separate message')
  sent.resolve({ runId: 'continuation', message: message('answer B', 5, 'continuation') })
  assert.equal(await submission, true)
  assert.equal(busy.value, false)
  assert.equal(conversation.draft.value, 'unsent separate message')
  assert.equal(conversation.selected.value?.pendingReply, undefined)
  assert.equal(conversation.selected.value?.executing, true)
  assert.equal(conversation.activeRunID.value, 'continuation')
  assert.equal(conversation.messages.value.at(-1)?.content, 'answer B')
  assert.equal(await conversation.submitQuestion('question-run', [{ options: ['B'] }]), false)
  assert.equal(posts, 1)
})

test('question answers for an outdated run or an already answered question are not posted', async t => {
  let posts = 0
  const { conversation, sessions } = fixture(t, (_path, options) => {
    if (options?.method === 'POST') { posts++; return Promise.resolve({}) }
  })
  sessions.value[0] = { ...session('a'), pendingReply: questionPending() }
  await conversation.selectSession(sessions.value[0])
  assert.equal(await conversation.submitQuestion('old-question', [{ options: ['A'] }]), false)
  assert.equal(await conversation.submitQuestion('question-run', []), false)
  conversation.selected.value = { ...conversation.selected.value!, pendingReply: undefined }
  assert.equal(await conversation.submitQuestion('question-run', [{ options: ['A'] }]), false)
  assert.equal(posts, 0)
})

for (const failure of [false, true]) {
  test(`late question ${failure ? 'failure' : 'success'} cannot change the next session`, async t => {
    const sent = deferred<unknown>()
    let signal: AbortSignal | null | undefined
    const { conversation, sessions, busy, error } = fixture(t, (path, options) => {
      if (path === '/sessions/a/messages' && options?.method === 'POST') { signal = options.signal; return sent.promise }
    })
    sessions.value[0] = { ...session('a'), pendingReply: questionPending() }
    await conversation.selectSession(sessions.value[0])
    const submission = conversation.submitQuestion('question-run', [{ options: ['A'] }])
    await conversation.selectSession(session('b'))
    assert.equal(signal?.aborted, true)
    conversation.draft.value = 'keep B draft'
    busy.value = true
    error.value = 'B error'
    if (failure) sent.reject(new Error('old question failed'))
    else sent.resolve({ runId: 'continuation-a', message: message('answer A', 5, 'continuation-a') })
    assert.equal(await submission, false)
    assert.equal(conversation.selected.value?.id, 'b')
    assert.equal(conversation.draft.value, 'keep B draft')
    assert.equal(error.value, 'B error')
    assert.equal(busy.value, true)
    assert.deepEqual(conversation.messages.value.map(item => item.id), ['b-history'])
  })
}

test('failed question submission leaves the pending question and draft available for retry', async t => {
  let posts = 0
  const { conversation, sessions, busy, error } = fixture(t, (path, options) => {
    if (path === '/sessions/a/messages' && options?.method === 'POST') {
      if (++posts === 1) return Promise.reject(new Error('temporarily unavailable'))
      return Promise.resolve({ runId: 'continued', message: message('accepted', 5, 'continued') })
    }
  })
  sessions.value[0] = { ...session('a'), pendingReply: questionPending() }
  await conversation.selectSession(sessions.value[0])
  const answers = [{ options: [], text: 'my own answer' }]
  assert.equal(await conversation.submitQuestion('question-run', answers), false)
  assert.equal(conversation.selected.value?.pendingReply?.runId, 'question-run')
  assert.equal(conversation.draft.value, 'draft A')
  assert.equal(busy.value, false)
  assert.match(error.value, /temporarily unavailable/)
  assert.equal(await conversation.submitQuestion('question-run', answers), true)
  assert.equal(posts, 2)
  assert.equal(error.value, '')
})

for (const fail of [false, true]) {
  test(`main output index auto-pages and ignores late ${fail ? 'failure' : 'success'} after switching sessions`, async t => {
    const loading = deferred<unknown>()
    let signal: AbortSignal | null | undefined
    const paths: string[] = []
    const index = Array.from({ length: 100 }, (_, i) => ({ kind: 'text', runId: 'history', taskId: 'main', turn: i + 5, sequence: i + 5, lastSequence: i + 5, createdAt: '', bytes: 20, complete: true }))
    const { conversation, error } = fixture(t, (path, options) => {
      if (path.endsWith('/main-outputs') && path.includes('/sessions/a/')) { paths.push(path); return Promise.resolve(index) }
      if (path.includes('/main-outputs?before=5')) { signal = options?.signal; paths.push(path); return loading.promise }
    })
    await conversation.selectSession(session('a'))
    assert.equal(paths.length, 0, 'Only the visible consumer starts the read')
    void conversation.readOutputIndexes([conversation.messages.value[0]!.runId])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(paths.length, 2)
    assert.equal(conversation.mainOutputs.value.length, 0, 'A partial index must not insert history rows before all index pages arrive')
    await conversation.selectSession(session('b'))
    error.value = 'B error'
    assert.equal(signal?.aborted, true)
    if (fail) loading.reject(new Error('A index failed'))
    else loading.resolve([{ ...index[0], turn: 1, sequence: 1 }])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(conversation.mainOutputs.value.length, 0)
    assert.equal(error.value, 'B error')
  })
}

test('loading the latest evicted window catches up messages received during its read', async t => {
  const latest = deferred<unknown>()
  let loading = false, calls = 0
  const reads: string[] = []
  const { conversation, streams } = fixture(t, path => {
    if (!loading) return
    if (path === '/sessions/a/message-window?latest=1&limit=10') {
      reads.push(path)
      return ++calls === 1 ? latest.promise : Promise.resolve({
        messages: [message('latest-page', 10, 'new-run', 'assistant'), message('newest', 12, 'new-run', 'assistant')],
        hasOlder: true, hasNewer: false, revertedSequence: 0,
      })
    }
  })
  await conversation.selectSession(session('a'))
  conversation.hasNewer.value = true
  loading = true
  const request = conversation.loadLatest()
  streams.get('a')!.onEvent({ sequence: 12, kind: 'message', data: message('newest', 12, 'new-run', 'assistant') })
  latest.resolve({ messages: [message('latest-page', 10, 'new-run', 'assistant')], hasOlder: true, hasNewer: false, revertedSequence: 0 })
  assert.equal(await request, true)
  assert.deepEqual(reads, ['/sessions/a/message-window?latest=1&limit=10', '/sessions/a/message-window?latest=1&limit=10'])
  assert.equal(conversation.messages.value.at(-1)?.id, 'newest')
  assert.equal(conversation.hasNewer.value, false)
})

test('a late latest-window read cannot replace another selected conversation', async t => {
  const latest = deferred<unknown>()
  let loading = false
  const { conversation } = fixture(t, path => loading && path === '/sessions/a/message-window?latest=1&limit=10' ? latest.promise : undefined)
  await conversation.selectSession(session('a'))
  loading = true
  const request = conversation.loadLatest()
  await conversation.selectSession(session('b'))
  latest.resolve({ messages: [message('obsolete', 10, 'old-run', 'assistant')], hasOlder: false, hasNewer: false, revertedSequence: 0 })
  assert.equal(await request, false)
  assert.equal(conversation.selected.value?.id, 'b')
  assert.deepEqual(conversation.messages.value.map(message => message.id), ['b-history'])
})

test('visible main output hydration keeps SSE received during a read and cancels on session switch', async t => {
  const loading = deferred<OutputView>()
  let signal: AbortSignal | null | undefined
  const { conversation, streams } = fixture(t, (path, options) => {
    if (path.includes('/model-output?')) { signal = options?.signal; return loading.promise }
  })
  await conversation.selectSession(session('a'))
  const emit = (sequence: number, content: string) => streams.get('a')!.onEvent({ sequence, kind: 'model_delta', data: { runId: 'history', turn: 1, content } })
  emit(2, 'prefix')
  const row = conversation.displayMessages.value.find(row => row.progress)!
  const pending = conversation.readDisplayOutput(row)
  emit(3, 'tail')
  loading.resolve({ content: 'prefix', offset: 0, nextOffset: 6, availableBytes: 6, lastSequence: 2 })
  await pending
  assert.equal(conversation.displayMessages.value.find(row => row.progress)?.content, 'prefixtail')
  await conversation.selectSession(session('b'))
  assert.equal(signal?.aborted, true)
  assert.equal(conversation.mainOutputs.value.length, 0)
})

test('reasoning remains in the process through final reply and resets on session switch', async t => {
  const { conversation, streams } = fixture(t)
  await conversation.selectSession(session('a'))
  const reasoning = { sequence: 2, kind: 'model_reasoning_delta', data: { runId: 'history', turn: 1, content: 'Checking sources' } }
  streams.get('a')!.onEvent(reasoning)
  streams.get('a')!.onEvent(reasoning)
  assert.equal(conversation.mainOutputs.value.length, 0)
  assert.equal(conversation.processEvents.value.filter(event => event.kind === 'model_reasoning_delta').length, 1)
  streams.get('a')!.onEvent({ sequence: 3, kind: 'model_result', data: { runId: 'history', turn: 1, modelResult: { provider: 'test', id: 'model' } } })
  streams.get('a')!.onEvent({ sequence: 4, kind: 'message', data: { ...message('final', 4, 'history', 'assistant'), outputTurn: 1 } })
  assert.equal(conversation.processEvents.value.find(event => event.kind === 'model_reasoning_delta')?.data.content, 'Checking sources')
  assert.equal(conversation.displayMessages.value.filter(row => row.progress).length, 0)
  await conversation.selectSession(session('b'))
  assert.equal(conversation.processEvents.value.some(event => event.kind === 'model_reasoning_delta'), false)
})

for (const fail of [false, true]) {
  test(`late main body ${fail ? 'failure' : 'success'} cannot alter another session`, async t => {
    const loading = deferred<OutputView>()
    let signal: AbortSignal | null | undefined
    const { conversation, streams, error } = fixture(t, (path, options) => {
      if (path.includes('/model-output?')) { signal = options?.signal; return loading.promise }
    })
    await conversation.selectSession(session('a'))
    streams.get('a')!.onEvent({ sequence: 2, kind: 'model_delta', data: { runId: 'history', turn: 1, content: 'Old body' } })
    const pending = conversation.readDisplayOutput(conversation.displayMessages.value.find(row => row.progress)!)
    await conversation.selectSession(session('b'))
    error.value = 'current session error'
    assert.equal(signal?.aborted, true)
    if (fail) loading.reject(new Error('late body error'))
    else loading.resolve({ content: 'Old body', offset: 0, nextOffset: 8, availableBytes: 8, lastSequence: 2 })
    await pending
    assert.equal(conversation.mainOutputs.value.length, 0)
    assert.deepEqual(conversation.modelOutputFailure.value, {})
    assert.deepEqual(conversation.modelOutputLoading.value, {})
    assert.equal(error.value, 'current session error')
  })
}

test('entering edit only prepares a draft and cancel restores the previous draft', async t => {
  const original = { ...message('original', 2, 'run'), content: 'Original question' }
  const methods: string[] = []
  const { conversation } = fixture(t, (path, options) => {
    if (path.endsWith('/original/draft')) { methods.push(options?.method || 'GET'); return Promise.resolve({ message: original, images: [] }) }
  })
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Unsent draft'
  conversation.quoteSelection({ text: 'Saved quote', role: 'assistant' })
  const before = [...conversation.messages.value]
  assert.equal(await conversation.beginEditMessage(original), true)
  assert.deepEqual(methods, ['GET'])
  assert.deepEqual(conversation.messages.value, before)
  assert.equal(conversation.draft.value, original.content)
  assert.equal(conversation.editingMessage.value?.id, original.id)
  conversation.cancelEditMessage()
  assert.equal(conversation.draft.value, 'Unsent draft')
  assert.equal(conversation.quotedTexts.value[0]?.text, 'Saved quote')
  assert.equal(conversation.editingMessage.value, null)
})

const withdrawalJobs = [{ id: 'job-a', command: 'sleep 120' }, { id: 'job-b', command: 'sleep 240' }]

test('in-place editing sends one versioned replacement and preserves the unrelated draft', async t => {
  const original = { ...message('original', 2, 'run'), content: 'Original question' }
  const replacement = { ...message('replacement', 20, 'new-run'), content: 'Edited question' }
  const historyChange = { branching: false, throughSequence: 8 }
  const sent: Record<string, unknown>[] = []
  let replaced = false
  const { conversation } = fixture(t, (path, options) => {
    if (path.endsWith('/original/draft')) return Promise.resolve({ message: original, images: [], ...historyChange, jobsToStop: withdrawalJobs })
    if (path.endsWith('/messages') && options?.method === 'POST') {
      sent.push(JSON.parse(String(options.body))); replaced = true
      return Promise.resolve({ runId: replacement.runId, message: replacement })
    }
    if (path.endsWith('/messages')) return Promise.resolve(replaced ? [replacement] : [original])
  })
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Unsent continuation'
  await conversation.beginEditMessage(original)
  conversation.draft.value = 'Edited question'
  await conversation.send()
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.replacesMessageId, original.id)
  assert.deepEqual(sent[0]!.historyChange, historyChange)
  assert.equal('mode' in sent[0]!, false)
  assert.equal(conversation.editingMessage.value, null)
  assert.equal(conversation.messages.value[0]?.id, replacement.id)
  assert.equal(conversation.draft.value, 'Unsent continuation')
})

test('withdrawal returns the original attachments and leaves an idle draft', async t => {
  const original = { ...message('original', 2, 'run'), content: 'Original question', imageCount: 1 }
  const draft = { message: original, branching: false, throughSequence: 8, jobsToStop: withdrawalJobs,
    images: [{ name: 'source.png', mediaType: 'image/png', hash: 'a'.repeat(64), bytes: 20 }] }
  let withdrawn = false
  let revertBody: unknown
  const order: string[] = []
  const { conversation, client } = fixture(t, (path, options) => {
    if (path.endsWith('/original/draft')) { order.push('draft'); return Promise.resolve(draft) }
    if (path.endsWith('/original/revert') && options?.method === 'POST') {
      order.push('revert')
      revertBody = JSON.parse(String(options.body))
      withdrawn = true
      return Promise.resolve({ message: original, images: draft.images })
    }
    if (path.endsWith('/messages')) return Promise.resolve(withdrawn ? [] : [original])
  })
  client.image = async () => {
    assert.equal(withdrawn, false, 'Discarded originals must be downloaded before ownership is released')
    order.push('image')
    return new Blob(['original image bytes'], { type: 'image/png' })
  }
  await conversation.selectSession(session('a'))
  const preview = await conversation.previewWithdrawal(original)
  assert.ok(preview)
  assert.deepEqual(preview.jobsToStop, withdrawalJobs)
  assert.deepEqual(order, ['draft'], 'Previewing does not withdraw the message')
  assert.equal(await conversation.withdrawMessage(original, preview), true)
  assert.deepEqual(revertBody, { branching: false, throughSequence: 8, stopJobs: true })
  assert.equal(conversation.messages.value.length, 0)
  assert.equal(conversation.draft.value, original.content)
  assert.equal(conversation.attachedImages.value[0]?.name, 'source.png')
  assert.equal(await conversation.attachedImages.value[0]?.text(), 'original image bytes')
  assert.equal(conversation.agentWorking.value, false)
  assert.deepEqual(order, ['draft', 'image', 'revert'])
})

for (const { label, branching, jobsToStop } of [
  { label: 'an in-place withdrawal without jobs', branching: false },
  { label: 'an empty list', branching: false, jobsToStop: [] },
  { label: 'a branch', branching: true },
]) {
  test(`withdrawal confirmation omits stopJobs for ${label}`, async t => {
    const original = message('original', 2, 'run')
    const draft = { message: original, images: [], branching, throughSequence: 8, ...(jobsToStop ? { jobsToStop } : {}) }
    const requests: Array<{ method: string; body?: unknown }> = []
    const { conversation } = fixture(t, (path, options) => {
      if (path.endsWith('/original/draft')) {
        requests.push({ method: options?.method || 'GET' })
        return Promise.resolve(draft)
      }
      if (path.endsWith('/original/revert')) {
        requests.push({ method: options?.method || 'GET', body: JSON.parse(String(options?.body)) })
        return Promise.resolve({ message: original, images: [], session: branching ? session('b') : undefined })
      }
    })
    await conversation.selectSession(session('a'))
    const preview = await conversation.previewWithdrawal(original)
    assert.ok(preview)
    assert.equal(await conversation.withdrawMessage(original, preview), true)
    assert.deepEqual(requests, [{ method: 'GET' }, { method: 'POST', body: { branching, throughSequence: 8 } }])
    assert.equal(conversation.selected.value?.id, branching ? 'b' : 'a')
    assert.equal(conversation.draft.value, original.content)
  })
}

for (const [problem, localized] of [
  [{ code: 'withdrawal_jobs_changed' }, 'withdrawalJobsChanged'],
  [{ code: 'withdrawal_job_stop_failed', details: { jobId: 'job-b' } }, 'withdrawalJobStopFailed: sleep 240'],
  [{ code: 'withdrawal_job_stop_failed', details: { jobId: 'unlisted' } }, 'withdrawalJobStopFailed: unlisted'],
] as const) {
  test(`withdrawal requires a new review after ${localized}`, async t => {
    const original = message('original', 2, 'run')
    const bodies: unknown[] = []
    let previews = 0
    const api = createVistaClient({ fetch: async (_path, options) => {
      bodies.push(JSON.parse(String(options?.body)))
      return bodies.length === 1
        ? Response.json({ ...problem, message: 'Raw diagnostic text' }, { status: 409 })
        : Response.json({ message: original, images: [] })
    } })
    const { conversation, busy, error, refreshes } = fixture(t, (path, options) => {
      if (path.endsWith('/original/draft')) return Promise.resolve({ message: original, images: [], branching: false,
        ...(++previews === 1 ? { throughSequence: 8, jobsToStop: withdrawalJobs } : { throughSequence: 9 }) })
      if (path.endsWith('/original/revert')) return api.request(path, options)
      if (path.endsWith('/messages')) return Promise.resolve(bodies.length > 1 ? [] : [original])
    })
    await conversation.selectSession(session('a'))
    conversation.draft.value = 'Keep the existing draft'
    const preview = await conversation.previewWithdrawal(original)
    assert.ok(preview)
    assert.equal(await conversation.withdrawMessage(original, preview), false)
    assert.deepEqual(conversation.rollbackFailure.value, { message: localized, reviewRequired: true })
    assert.equal(conversation.messages.value[0]?.id, original.id)
    assert.equal(conversation.draft.value, 'Keep the existing draft')
    assert.equal(busy.value, false)
    assert.equal(error.value, '')
    assert.equal(refreshes(), 0)
    assert.equal(previews, 1)
    assert.equal(await conversation.withdrawMessage(original, preview), false, 'Do not submit the failed preview again')
    const confirmed = { branching: false, throughSequence: 8, stopJobs: true }
    assert.deepEqual(bodies, [confirmed])

    const latest = await conversation.previewWithdrawal(original)
    assert.ok(latest)
    assert.equal(conversation.rollbackFailure.value, undefined)
    assert.equal(previews, 2)
    assert.deepEqual(bodies, [confirmed], 'Reopening the preview must not retry the mutation')
    assert.equal(await conversation.withdrawMessage(original, latest), true)
    assert.deepEqual(bodies, [confirmed, { branching: false, throughSequence: 9 }])
  })
}

test('failed attachment recovery leaves sent history and the current draft intact', async t => {
  const original = { ...message('original', 2, 'run'), imageCount: 1 }
  let mutations = 0
  const { conversation, client } = fixture(t, (path, options) => {
    if (path.endsWith('/original/draft')) return Promise.resolve({ message: original, images: [{ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'original.png', bytes: 5 }] })
    if (options?.method === 'POST') mutations++
    if (path.endsWith('/messages')) return Promise.resolve([original])
  })
  client.image = async () => { throw new Error('Original download interrupted') }
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'Keep my current draft'
  assert.equal(await conversation.withdrawMessage(original), false)
  assert.equal(mutations, 0)
  assert.equal(conversation.messages.value[0]?.id, original.id)
  assert.equal(conversation.draft.value, 'Keep my current draft')
  assert.match(conversation.rollbackFailure.value?.message ?? '', /Original download interrupted/)
})

test('switching conversations during attachment recovery cannot withdraw the previous message', async t => {
  const original = { ...message('original', 2, 'run'), imageCount: 1 }
  const download = deferred<Blob>(), started = deferred<void>()
  let mutations = 0
  const { conversation, client } = fixture(t, (path, options) => {
    if (path.endsWith('/original/draft')) return Promise.resolve({ message: original, images: [{ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'original.png', bytes: 5 }] })
    if (options?.method === 'POST') mutations++
  })
  client.image = async () => { started.resolve(); return download.promise }
  await conversation.selectSession(session('a'))
  const pending = conversation.withdrawMessage(original)
  await started.promise
  await conversation.selectSession(session('b'))
  download.resolve(new Blob(['image']))
  assert.equal(await pending, false)
  assert.equal(mutations, 0)
  assert.equal(conversation.draft.value, 'draft B')
})

test('late edit loading cannot replace another session draft', async t => {
  const original = { ...message('original', 2, 'run') }
  const delayed = deferred<unknown>()
  const { conversation } = fixture(t, path => path.endsWith('/original/draft') ? delayed.promise : undefined)
  await conversation.selectSession(session('a'))
  const pending = conversation.beginEditMessage(original)
  await conversation.selectSession(session('b'))
  delayed.resolve({ message: original, images: [] })
  assert.equal(await pending, false)
  assert.equal(conversation.draft.value, 'draft B')
  assert.equal(conversation.editingMessage.value, null)
})

test('a remote rollback reloads history while preserving the current draft', async t => {
  let reverted = false
  const original = { ...message('original', 2, 'run') }
  const { conversation, streams } = fixture(t, path => path.endsWith('/snapshot') ? Promise.resolve({ session: session('a'),
    throughSequence: reverted ? 30 : 2, revertedSequence: reverted ? 30 : 0, messages: reverted ? [] : [original], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false }) : undefined)
  await conversation.selectSession(session('a'))
  conversation.draft.value = 'My draft'
  const oldStream = streams.get('a')!
  reverted = true
  oldStream.onEvent({ sequence: 30, kind: 'conversation_reverted', data: { beforeSequence: 2 } })
  for (let index = 0; index < 20 && conversation.draft.value !== 'My draft'; index++) await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(conversation.messages.value.length, 0)
  assert.equal(conversation.draft.value, 'My draft')
  oldStream.onEvent({ sequence: 31, kind: 'message', data: original })
  assert.equal(conversation.messages.value.length, 0)
})

test('snapshot recovery preserves composer state and a send acknowledgement newer than its boundary', async t => {
  const rebuilding = deferred<unknown>(), started = deferred<void>()
  const original = [message('u', 1, 'old'), message('a', 2, 'old', 'assistant')]
  let reads = 0, indexes = 0
  const { conversation, streams } = fixture(t, (path, options) => {
    if (path.endsWith('/snapshot')) {
      if (++reads === 2) { started.resolve(); return rebuilding.promise }
      return Promise.resolve({ session: session('a'), throughSequence: 2, messages: original, events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
    }
    if (path.endsWith('/messages') && options?.method === 'POST') return Promise.resolve({ runId: 'new', message: message('new-user', 10, 'new') })
    if (path.includes('/runs/old/main-outputs')) { indexes++; return Promise.resolve([]) }
  })
  await conversation.selectSession(session('a'))
  await nextTick()
  await conversation.readOutputIndexes(['old'])
  const previousStream = streams.get('a')!
  conversation.resynchronize()
  await started.promise
  conversation.draft.value = 'Send during repair'
  await conversation.send()
  conversation.draft.value = 'Keep this draft'
  conversation.quoteSelection({ text: 'Keep this quote', role: 'assistant' })
  const image = new File(['image'], 'draft.png', { type: 'image/png' })
  conversation.attachedImages.value = [image]
  conversation.selectedReasoning.value = 'high'
  rebuilding.resolve({ session: session('a'), throughSequence: 2, messages: original, events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
  await streams.get('a')!.beforeConnect!()
  await nextTick()
  assert.deepEqual(conversation.messages.value.map(item => item.id), ['u', 'a', 'new-user'])
  assert.equal(conversation.activeRunID.value, 'new')
  assert.equal(conversation.selected.value?.executing, true)
  assert.equal(conversation.draft.value, 'Keep this draft')
  assert.equal(conversation.quotedTexts.value[0]?.text, 'Keep this quote')
  assert.equal(conversation.attachedImages.value[0], image)
  assert.equal(conversation.selectedReasoning.value, 'high')
  await conversation.readOutputIndexes(['old'])
  assert.equal(indexes, 2)
  assert.equal(previousStream.signal.aborted, true)
  assert.equal(conversation.lastEvent.value, 2, 'A POST acknowledgement cannot skip missing records')
})

test('a late recovery snapshot cannot modify another conversation or the same conversation in a new scope', async t => {
  for (const nextID of ['b', 'a']) {
    const pending = deferred<unknown>(), started = deferred<void>()
    let reads = 0
    const { conversation, streams } = fixture(t, path => {
      if (path === '/sessions/a/snapshot' && ++reads === 2) { started.resolve(); return pending.promise }
    })
    await conversation.selectSession(session('a'))
    conversation.resynchronize()
    await started.promise
    const old = streams.get('a')!
    const repairing = old.beforeConnect!()
    await conversation.selectSession(session(nextID))
    conversation.draft.value = 'Current draft'
    pending.resolve({ session: session('a'), throughSequence: 99, messages: [message('stale', 99, 'stale')], events: [], hasOlder: false, queuedInputs: [], hasOlderEvents: false })
    await repairing
    assert.equal(conversation.selected.value?.id, nextID)
    assert.equal(conversation.draft.value, 'Current draft')
    assert.equal(conversation.messages.value.some(item => item.id === 'stale'), false)
  }
})

test('recovery retains browsed history and the latest tail without acknowledging unseen replies', async t => {
  let reads = 0, receipts = 0
  const all = Array.from({ length: 24 }, (_, i) => message(`msg-${i + 1}`, i + 1, `r-${Math.floor(i / 2) + 1}`, i % 2 ? 'assistant' : 'user'))
  const anchors = all.filter(item => item.role === 'user').map(item => ({ id: item.id, sequence: item.sequence, preview: item.content, createdAt: item.createdAt }))
  const { conversation, streams } = fixture(t, (path, options) => {
    if (path.endsWith('/snapshot')) {
      const second = reads++ > 0
      const slice = second ? all.slice(-10) : all.slice(10, 20)
      const through = slice.at(-1)!.sequence
      return Promise.resolve({
        session: { ...session('a'), latestReplySequence: through }, throughSequence: through,
        messages: slice, anchors: anchors.filter(anchor => anchor.sequence <= through),
        events: [], hasOlder: true, queuedInputs: [], hasOlderEvents: false,
      })
    }
    const match = /\/message-window\?before=(\d+)&limit=(\d+)$/.exec(path)
    if (match) {
      const before = Number(match[1]), limit = Number(match[2])
      const older = all.filter(item => item.sequence < before)
      const page = older.slice(-limit)
      return Promise.resolve({ messages: page, hasOlder: older.length > limit, hasNewer: true, revertedSequence: 0 })
    }
    if (path.endsWith('/read') && options?.method === 'POST') { receipts++; return Promise.resolve({ readSequence: 500 }) }
  })
  await conversation.selectSession(session('a'))
  assert.equal(await conversation.loadOlder(), true)
  assert.equal(await conversation.loadOlder(), true)
  assert.equal(conversation.messages.value.length, 10)
  assert.equal(conversation.hasNewer.value, true)
  const window = conversation.messages.value.map(item => item.id)
  conversation.resynchronize()
  await streams.get('a')!.beforeConnect!()
  assert.deepEqual(conversation.messages.value.map(item => item.id), window)
  assert.equal(conversation.hasNewer.value, true)
  assert.equal(conversation.latestMessageSequence.value, 24)
  assert.equal(receipts, 0)
})

test('failed recovery survives a successful send and an application error cannot advance the cursor', async t => {
  let failSnapshot = false
  const { conversation, streams } = fixture(t, (path, options) => {
    if (path.endsWith('/snapshot') && failSnapshot) return Promise.reject(new Error('snapshot unavailable'))
    if (path.endsWith('/messages') && options?.method === 'POST') return Promise.resolve({ runId: 'r', message: message('accepted', 10, 'r') })
  })
  await conversation.selectSession(session('a'))
  const stream = streams.get('a')!
  assert.throws(() => stream.onEvent({ sequence: 2, kind: 'message', data: null }), /Invalid conversation event/)
  assert.equal(conversation.lastEvent.value, 1)
  failSnapshot = true
  stream.onError!(new Error('apply failed'))
  await assert.rejects(stream.beforeConnect!(), /snapshot unavailable/)
  stream.onError!(new Error('snapshot unavailable'))
  conversation.draft.value = 'Send accepted'
  await conversation.send()
  assert.equal(conversation.synchronization.value.phase, 'error')
  assert.equal(conversation.lastEvent.value, 1)
})

test('late auxiliary snapshots cannot replace newer process and artifact events', async t => {
  let delay = false
  const jobs = deferred<Job[]>(), artifacts = deferred<Artifact[]>()
  const { conversation, streams } = fixture(t, path => {
    if (delay && path.endsWith('/jobs')) return jobs.promise
    if (delay && path.endsWith('/artifacts')) return artifacts.promise
  })
  await conversation.selectSession(session('a'))
  await nextTick()
  conversation.jobs.value = [{ id: 'unchanged', status: 'running', bytes: 0 } as Job]
  delay = true
  const pending = conversation.refreshConversation()
  const stream = streams.get('a')!
  await stream.onEvent({ sequence: 2, kind: 'job', data: { id: 'job', status: 'succeeded', bytes: 100, command: 'done' } })
  await stream.onEvent({ sequence: 3, kind: 'artifact', data: { id: 'artifact', status: 'succeeded', bytes: 100 } })
  jobs.resolve([{ id: 'job', status: 'running', bytes: 0 }, { id: 'unchanged', status: 'succeeded', bytes: 10 },
    { id: 'historical-job', status: 'succeeded', bytes: 20 }] as Job[])
  artifacts.resolve([{ id: 'artifact', status: 'started', bytes: 0 }, { id: 'historical-artifact', status: 'succeeded', bytes: 20 }] as Artifact[])
  await pending
  assert.equal(conversation.jobs.value[0].status, 'succeeded')
  assert.equal(conversation.artifacts.value[0].status, 'succeeded')
  assert.equal(conversation.jobs.value.find(job => job.id === 'unchanged')?.status, 'succeeded')
  assert.ok(conversation.jobs.value.some(job => job.id === 'historical-job'))
  assert.ok(conversation.artifacts.value.some(artifact => artifact.id === 'historical-artifact'))
})

test('manual body retry racing model_result preserves the complete projection', async t => {
  const full = 'x'.repeat(13000), preview = full.slice(-2048)
  const pending = deferred<OutputView>()
  let attempts = 0, releases = 0
  const { conversation, streams } = fixture(t, path => {
    if (!path.includes('/model-output?')) return
    if (++attempts === 1) return Promise.reject(new Error('initial read failed'))
    return pending.promise
  })
  await conversation.selectSession(session('a'))
  conversation.activeRunID.value = 'race-run'
  const emit = (sequence: number, kind: string, data: object) => streams.get('a')!.onEvent({
    sequence, kind, data: { runId: 'race-run', taskId: 'main', turn: 1, ...data },
  })
  emit(2, 'model_delta', { offset: full.length - preview.length, content: preview })
  const scope = effectScope()
  t.after(() => scope.stop())
  const history = scope.run(() => useConversationHistory({
    items: conversation.displayMessages, session: () => conversation.selected.value?.id, revision: conversation.viewRevision,
    synchronized: () => conversation.snapshotReady.value, paused: () => false,
    output: conversation.readDisplayOutput,
    text: row => row.mainOutput ? row.content : conversation.modelOutput.value[row.id]?.content ?? row.content,
    release: row => { releases++; conversation.releaseDisplayOutput(row) },
    hasOlder: () => false, older: async () => {},
  }))!
  history.setVisible(conversation.displayMessages.value.map(row => row.displayKey))
  const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)) }
  await settle()
  assert.equal(attempts, 1)
  const retry = history.retry(history.items.value.find(row => row.runId === 'race-run')!)
  emit(3, 'model_result', {})
  await settle()
  assert.equal(attempts, 2, 'HTTP retry remains deduplicated')
  pending.resolve({ content: full, offset: 0, nextOffset: full.length, availableBytes: full.length, lastSequence: 2 })
  await retry
  await settle()
  const row = history.items.value.find(row => row.runId === 'race-run')!
  assert.equal(Buffer.byteLength(row.content), full.length)
  assert.equal(releases, 1)
  assert.equal(conversation.modelOutputFailure.value['output/race-run/main/1'], '')
})

for (const mode of ['retry-only', 'retry-then-copy', 'copy-then-retry'] as const) {
  test(`summary retry and copy retain the complete history body: ${mode}`, async t => {
    const full = '<>'.repeat(3600), preview = full.slice(0, 2048), bytes = Buffer.byteLength(full)
    const loading = deferred<OutputView>()
    let attempts = 0
    const { conversation } = fixture(t, path => {
      if (!path.includes('/model-output?')) return
      return ++attempts === 1 ? Promise.reject(new Error('temporarily unavailable')) : loading.promise
    })
    await conversation.selectSession(session('a'))
    const reply: Message = { ...message('summary', 2, 'run-a', 'assistant'), contextSummary: true,
      content: preview, outputTurn: 1, outputBytes: bytes }
    conversation.messages.value = [reply]
    const scope = effectScope()
    t.after(() => scope.stop())
    const history = scope.run(() => useConversationHistory({
      items: conversation.displayMessages, session: () => conversation.selected.value?.id, revision: conversation.viewRevision,
      synchronized: () => conversation.snapshotReady.value, paused: () => false,
      output: conversation.readDisplayOutput,
      text: row => row.mainOutput ? row.content : conversation.modelOutput.value[row.id]?.content ?? row.content,
      release: conversation.releaseDisplayOutput, hasOlder: () => false, older: async () => {},
    }))!
    history.setVisible(conversation.displayMessages.value.map(row => row.displayKey))
    const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)) }
    await settle()
    assert.equal(history.items.value[0]?.content, preview)
    assert.match(conversation.modelOutputFailure.value[reply.id], /temporarily unavailable/)
    const row = history.items.value[0]!
    let retry: Promise<void>, copy: Promise<string> | undefined
    if (mode === 'copy-then-retry') { copy = conversation.fullMessageText(row); retry = history.retry(row) }
    else { retry = history.retry(row); if (mode === 'retry-then-copy') copy = conversation.fullMessageText(row) }
    assert.equal(attempts, 2)
    loading.resolve({ content: full, offset: 0, nextOffset: bytes, availableBytes: bytes })
    const [, copied] = await Promise.all([retry!, copy])
    await settle()
    const observed = { mode, fullCharacters: full.length, displayedCharacters: history.items.value[0]!.content.length,
      copiedCharacters: copied?.length, requests: attempts, error: conversation.modelOutputFailure.value[reply.id],
      missingBodies: history.missing.value.size }
    assert.equal(observed.displayedCharacters, full.length)
    assert.equal(history.items.value[0]!.content, full)
    if (copy) assert.equal(copied, full)
    assert.equal(conversation.modelOutputFailure.value[reply.id], '')
    assert.equal(history.missing.value.size, 0)
  })
}


test('a split output read in flight uses the reply committed while it was pending', async t => {
  const loading = deferred<OutputView>()
  const { conversation, streams } = fixture(t, path => path.includes('/model-output?') ? loading.promise : undefined)
  await conversation.selectSession(session('a'))
  const runId = 'interleaved', first = 'Opening. ', tail = 'Final answer.', full = first + tail
  conversation.activeRunID.value = runId
  const emit = (sequence: number, kind: string, data: object) => streams.get('a')!.onEvent({
    sequence, kind, data: { runId, taskId: 'main', turn: 1, ...data },
  })
  emit(2, 'model_delta', { content: first, offset: 0 })
  emit(3, 'model_reasoning_delta', { content: 'Checking.' })
  emit(4, 'model_delta', { content: tail, offset: first.length })
  const part = conversation.displayMessages.value.find(row => row.mainOutput?.runId === runId)!
  const pending = conversation.readDisplayOutput(part)
  emit(5, 'model_result', {})
  emit(6, 'run_finished', { status: 'succeeded', message: {
    ...message('the-saved-reply', 6, runId, 'assistant'), content: full, outputTurn: 1, outputBytes: full.length,
  } })
  loading.resolve({ content: full, offset: 0, nextOffset: full.length, availableBytes: full.length, lastSequence: 4, complete: true })
  const hydrated = await pending
  const terminal = conversation.displayMessages.value.find(row => row.id === 'the-saved-reply')!
  assert.equal(terminal.content, tail)
  assert.deepEqual(hydrated?.get(terminal.displayKey), { version: displayBodyVersion(terminal), text: tail })
})

test('body hydration cannot label an older snapshot with a later completed SSE version', async t => {
  const prefix = 'x'.repeat(10000), tail = '尾部🚀-complete'
  const full = prefix + tail
  let reads = 0, injectTail = true
  const { conversation, streams } = fixture(t, path => {
    if (path.includes('/model-output?')) {
      reads++
      return Promise.resolve({ content: prefix, offset: 0, nextOffset: prefix.length, availableBytes: prefix.length, lastSequence: 2 })
    }
  })
  await conversation.selectSession(session('a'))
  conversation.activeRunID.value = 'tail-race'
  const emit = (sequence: number, kind: string, data: object, turn = 1) => streams.get('a')!.onEvent({
    sequence, kind, data: { runId: 'tail-race', taskId: 'main', turn, ...data },
  })
  emit(2, 'model_delta', { offset: 7952, content: prefix.slice(7952) })
  const scope = effectScope()
  t.after(() => scope.stop())
  const history = scope.run(() => useConversationHistory({
    items: conversation.displayMessages, session: () => conversation.selected.value?.id, revision: conversation.viewRevision,
    synchronized: () => conversation.snapshotReady.value, paused: () => false,
    output: async row => {
      const body = await conversation.readDisplayOutput(row)
      if (injectTail) {
        injectTail = false
        emit(3, 'model_delta', { offset: prefix.length, content: tail })
        emit(4, 'model_result', {})
      }
      return body
    },
    text: row => row.mainOutput ? row.content : conversation.modelOutput.value[row.id]?.content ?? row.content,
    release: conversation.releaseDisplayOutput, hasOlder: () => false, older: async () => {},
  }))!
  history.setVisible(conversation.displayMessages.value.map(row => row.displayKey))
  const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)) }
  await settle()
  assert.equal(Buffer.byteLength(history.items.value.find(row => row.runId === 'tail-race' && row.outputTurn === 1)?.content ?? ''), Buffer.byteLength(full))
  assert.equal(history.missing.value.size, 0)
  assert.equal(reads, 1, 'newer retained SSE completes the body without another HTTP read')
  emit(5, 'model_delta', { offset: 0, content: 'next turn' }, 2)
  emit(6, 'model_result', {}, 2)
  await settle()
  assert.equal(Buffer.byteLength(history.items.value.find(row => row.runId === 'tail-race' && row.outputTurn === 1)?.content ?? ''), Buffer.byteLength(full))
})

for (const action of ['edit', 'delete', 'withdraw'] as const) {
  test(`queue ${action} confirmation survives an older recovery snapshot and retires at stream coverage`, async t => {
    const input = { id: 'pending', status: 'queued', content: 'Original' }
    const result = { ...input, content: 'Confirmed', status: action === 'edit' ? 'queued' : action === 'delete' ? 'deleted' : 'withdrawn' }
    const event: StreamEvent = { sequence: 4, kind: action === 'edit' ? 'input_updated' : 'input_status', data: result }
    const rebuilding = deferred<unknown>(), started = deferred<void>()
    let reads = 0
    const { conversation, streams } = fixture(t, (path, options) => {
      if (path.endsWith('/snapshot')) {
        if (++reads === 1) return Promise.resolve(queueSnapshot('a', [input], 2))
        started.resolve(); return rebuilding.promise
      }
      if (path.includes('/inputs/pending') && options?.method) return Promise.resolve({ input: result, event, images: [] })
    })
    await conversation.selectSession(session('a'))
    conversation.resynchronize(); await started.promise
    assert.equal(await conversation.mutateInput(input, action, { content: result.content }), true)
    const assertConfirmed = () => assert.deepEqual(conversation.pendingInputs.value.map(item => item.content), action === 'edit' ? [result.content] : [])
    assertConfirmed()
    const draft = conversation.draft.value
    rebuilding.resolve(queueSnapshot('a', [input], 2))
    await streams.get('a')!.beforeConnect!()
    assertConfirmed()
    assert.equal(conversation.inputConfirmations.value.length, 1)
    streams.get('a')!.onCheckpoint!({ throughSequence: 2, session: queueSnapshot('a', [input], 2).session })
    assert.equal(conversation.synchronization.value.phase, 'ready', 'Do not compare a future HTTP projection with an older checkpoint')
    streams.get('a')!.onEvent({ sequence: 3, kind: 'input_updated', data: { ...input, content: 'Older remote edit' } })
    assertConfirmed()
    streams.get('a')!.onEvent(event)
    assertConfirmed()
    assert.deepEqual(conversation.inputConfirmations.value, [])
    assert.equal(conversation.draft.value, draft)
    await conversation.selectSession(session('b'))
    assert.deepEqual(conversation.inputConfirmations.value, [])
    assert.deepEqual(conversation.pendingInputs.value, [])
  })
}

for (const later of ['content', 'pause'] as const) {
  test(`late edit acknowledgement cannot overwrite newer ${later}`, async t => {
    const input = { id: 'pending', status: 'queued', content: 'Original' }
    const edited = { ...input, content: 'My edit' }
    const response = deferred<unknown>()
    const { conversation, streams } = fixture(t, (path, options) => {
      if (path.endsWith('/snapshot')) return Promise.resolve(queueSnapshot('a', [input]))
      if (options?.method === 'PATCH') return response.promise
    })
    await conversation.selectSession(session('a'))
    const editing = conversation.mutateInput(input, 'edit', { content: edited.content })
    streams.get('a')!.onEvent({ sequence: 2, kind: 'input_updated', data: edited })
    streams.get('a')!.onEvent({ sequence: 3, kind: later === 'content' ? 'input_updated' : 'input_status',
      data: later === 'content' ? { ...input, content: 'New remote edit' } : { id: input.id, status: 'paused' } })
    response.resolve({ input: edited, event: { sequence: 2, kind: 'input_updated', data: edited } })
    assert.equal(await editing, true)
    assert.equal(conversation.pendingInputs.value[0]!.content, later === 'content' ? 'New remote edit' : edited.content)
    assert.equal(conversation.pendingInputs.value[0]!.status, later === 'pause' ? 'paused' : 'queued')
    assert.deepEqual(conversation.inputConfirmations.value, [])
  })
}

test('a covered input acknowledgement does not overwrite a newer workspace summary', async t => {
  const post = deferred<unknown>()
  const input = { id: 'pending', status: 'queued', content: 'Already consumed' }
  const event: StreamEvent = { sequence: 2, kind: 'input_queued', data: input }
  const { conversation, sessions, streams } = fixture(t, (path, options) =>
    path.endsWith('/messages') && options?.method === 'POST' ? post.promise : undefined)
  await conversation.selectSession(session('a'))
  conversation.draft.value = input.content
  const sending = conversation.send()
  streams.get('a')!.onEvent(event)
  streams.get('a')!.onEvent({ sequence: 3, kind: 'input_delivered', data: { id: input.id } })
  sessions.value = sessions.value.map(item => item.id === 'a' ? { ...item, pendingInputCount: 1, inputQueuePaused: true } : item)
  post.resolve({ input, event }); await sending
  assert.equal(sessions.value.find(item => item.id === 'a')!.pendingInputCount, 1)
  assert.equal(conversation.selected.value!.inputQueuePaused, true)
  assert.deepEqual(conversation.pendingInputs.value, [])
})

test('queued text is fetched only for editing and never replaces the queue preview', async t => {
  const full = '  \t' + '界🙂'.repeat(10000) + '\r\nend  '
  const item = { id: 'long', status: 'paused', content: 'preview', imageCount: 1, messageText: true }
  const short = { id: 'short', status: 'paused', content: 'inline', imageCount: 1 }
  const reads: string[] = []
  const { conversation, streams } = fixture(t, path => {
    if (path.endsWith('/snapshot')) return Promise.resolve(queueSnapshot('a', [item, short]))
    if (path.includes('/inputs/')) {
      reads.push(path)
      return Promise.resolve({ input: { ...item, content: full }, images: [] })
    }
  })
  await conversation.selectSession(session('a'))
  const [long, inline] = conversation.pendingInputs.value
  assert.equal(long!.imageCount, 0)
  assert.equal(inline!.imageCount, 1)
  assert.equal(await conversation.mutateInput(inline!, 'draft'), short.content)
  assert.deepEqual(reads, [])
  assert.equal(await conversation.mutateInput(long!, 'draft'), full)
  assert.deepEqual(reads, ['/sessions/a/inputs/long/draft'])
  assert.equal(conversation.pendingInputs.value[0]!.content, 'preview')
  const reading = conversation.mutateInput(long!, 'draft')
  streams.get('a')!.onEvent({ sequence: 2, kind: 'input_delivered', data: { id: item.id } })
  assert.equal(await reading, false)
  assert.equal(conversation.pendingBusy.value[item.id], false)
})

test('loadAround replaces the loaded window with a bounded anchor slice and supersedes stale older reads', async t => {
  const older = deferred<unknown>()
  const reads: string[] = []
  const { conversation } = fixture(t, path => {
    if (path.startsWith('/sessions/a/message-window?before=')) { reads.push(path); return older.promise }
    if (path === '/sessions/a/message-window?around=5&limit=10') {
      reads.push(path)
      return Promise.resolve({
        messages: [
          message('u-2', 3, 'r-2', 'user'),
          message('a-2', 4, 'r-2', 'assistant'),
          message('u-3', 5, 'r-3', 'user'),
          message('a-3', 6, 'r-3', 'assistant'),
        ],
        hasOlder: true,
        hasNewer: true,
      })
    }
  })
  await conversation.selectSession(session('a'))
  conversation.hasOlder.value = true
  const staleOlder = conversation.loadOlder()
  const jumped = await conversation.loadAround(5)
  assert.equal(jumped, true)
  older.resolve({ messages: [message('stale', 1, 'r-1', 'user')], hasOlder: false, hasNewer: true, revertedSequence: 0 })
  assert.equal(await staleOlder, false)
  assert.deepEqual(reads, ['/sessions/a/message-window?before=1&limit=3', '/sessions/a/message-window?around=5&limit=10'])
  assert.deepEqual(conversation.messages.value.map(item => item.id), ['u-2', 'a-2', 'u-3', 'a-3'])
  assert.equal(conversation.hasOlder.value, true)
  assert.equal(conversation.hasNewer.value, true)
})

test('loadLatest replaces a disjoint anchor window instead of joining a missing gap', async t => {
  const latestPage = Array.from({ length: 10 }, (_, i) => message(`m-${191 + i}`, 191 + i, `r-${191 + i}`, i % 2 ? 'assistant' : 'user'))
  let jumping = false
  const { conversation } = fixture(t, path => {
    if (!jumping) return
    if (path === '/sessions/a/message-window?around=5&limit=10') {
      return Promise.resolve({ messages: [message('u-3', 5, 'r-3', 'user'), message('a-3', 6, 'r-3', 'assistant')], hasOlder: true, hasNewer: true })
    }
    if (path === '/sessions/a/message-window?latest=1&limit=10') {
      return Promise.resolve({ messages: latestPage, hasOlder: true, hasNewer: false, revertedSequence: 0 })
    }
  })
  await conversation.selectSession(session('a'))
  jumping = true
  assert.equal(await conversation.loadAround(5), true)
  assert.equal(await conversation.loadLatest(), true)
  assert.equal(conversation.messages.value.length, 10)
  assert.equal(conversation.messages.value[0]?.id, 'm-191')
  assert.equal(conversation.messages.value.at(-1)?.id, 'm-200')
  assert.equal(conversation.hasOlder.value, true)
  assert.equal(conversation.hasNewer.value, false)
})

test('bidirectional paging uses bounded 3-message neighbour reads, evicts opposite ends, and cancels on direction reversal or rollback', async t => {
  const all = Array.from({ length: 24 }, (_, i) => message(`m-${i + 1}`, i + 1, `r-${Math.floor(i / 2) + 1}`, i % 2 ? 'assistant' : 'user'))
  const anchors = all.filter(item => item.role === 'user').map(item => ({ id: item.id, sequence: item.sequence, preview: item.content, createdAt: item.createdAt }))
  const reads: string[] = []
  let heldOlder: ReturnType<typeof deferred<unknown>> | undefined
  let windowRevertedSequence = 0
  let snapshotCount = 0
  const { conversation, streams, error } = fixture(t, path => {
    if (path.endsWith('/snapshot')) {
      snapshotCount++
      return Promise.resolve({
        session: session('a'), throughSequence: 24 + windowRevertedSequence, revertedSequence: windowRevertedSequence,
        messages: all.slice(-10), anchors, events: [], queuedInputs: [], hasOlder: true, hasOlderEvents: true,
      })
    }
    if (path.startsWith('/sessions/a/message-window?')) {
      reads.push(path)
      const params = new URLSearchParams(path.split('?')[1])
      const limit = Number(params.get('limit'))
      if (params.has('before')) {
        const before = Number(params.get('before'))
        if (heldOlder) return heldOlder.promise
        const older = all.filter(item => item.sequence < before)
        const page = older.slice(-limit)
        return Promise.resolve({ messages: page, hasOlder: older.length > limit, hasNewer: true, revertedSequence: windowRevertedSequence })
      }
      if (params.has('after')) {
        const after = Number(params.get('after'))
        const newer = all.filter(item => item.sequence > after)
        const page = newer.slice(0, limit)
        return Promise.resolve({ messages: page, hasOlder: true, hasNewer: newer.length > limit, revertedSequence: windowRevertedSequence })
      }
    }
  })
  await conversation.selectSession(session('a'))
  assert.equal(conversation.messages.value.length, 10)
  assert.equal(conversation.messages.value[0]?.id, 'm-15')
  assert.equal(conversation.messages.value.at(-1)?.id, 'm-24')

  // Two older steps pull 3 messages each and evict 3 from the tail each time.
  assert.equal(await conversation.loadOlder(), true)
  assert.equal(conversation.messages.value.length, 10)
  assert.deepEqual([conversation.messages.value[0]?.id, conversation.messages.value.at(-1)?.id], ['m-12', 'm-21'])
  assert.equal(conversation.hasOlder.value, true)
  assert.equal(conversation.hasNewer.value, true)

  assert.equal(await conversation.loadOlder(), true)
  assert.equal(conversation.messages.value.length, 10)
  assert.deepEqual([conversation.messages.value[0]?.id, conversation.messages.value.at(-1)?.id], ['m-9', 'm-18'])

  // Abort an in-flight older read via intent signal (direction reversal) and immediately page newer without error.
  heldOlder = deferred<unknown>()
  const abort = new AbortController()
  const cancelled = conversation.loadOlder(abort.signal)
  abort.abort()
  const forward = await conversation.loadNewer()
  heldOlder.resolve({ messages: all.slice(5, 8), hasOlder: true, hasNewer: true, revertedSequence: 0 })
  heldOlder = undefined
  assert.equal(await cancelled, false)
  assert.equal(forward, true)
  assert.equal(error.value, '')
  assert.equal(conversation.messages.value.length, 10)
  assert.deepEqual([conversation.messages.value[0]?.id, conversation.messages.value.at(-1)?.id], ['m-12', 'm-21'])

  assert.equal(await conversation.loadNewer(), true)
  assert.equal(conversation.messages.value.length, 10)
  assert.deepEqual([conversation.messages.value[0]?.id, conversation.messages.value.at(-1)?.id], ['m-15', 'm-24'])
  assert.equal(conversation.hasOlder.value, true)
  assert.equal(conversation.hasNewer.value, false)
  assert.deepEqual(reads, [
    '/sessions/a/message-window?before=15&limit=3',
    '/sessions/a/message-window?before=12&limit=3',
    '/sessions/a/message-window?before=9&limit=3',
    '/sessions/a/message-window?after=18&limit=3',
    '/sessions/a/message-window?after=21&limit=3',
  ])

  // A higher revertedSequence rejects the stale window splice and triggers reconnect recovery.
  windowRevertedSequence = 5
  assert.equal(await conversation.loadOlder(), false)
  await streams.get('a')!.beforeConnect!()
  assert.equal(snapshotCount, 2)
  assert.equal(conversation.messages.value.length, 10)
})
