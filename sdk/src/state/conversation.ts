import type { Artifact, ConversationAnchor, ConversationMessageWindow, ConversationSnapshot, Job, Message, ModelDraft, ModelInfo, ModelResultView, OutputView, QueuedInput, RunClock, RunProgress, Session, StreamEvent } from '../types.js'
import { reduceMainOutputEvent, type MainOutputRecord } from './mainOutputs.js'
import { isInputQueueEvent, projectInputQueue, reduceInputQueue } from './inputQueue.js'
import { agentFailureReason, isTimelineEvent } from './events.js'
import { mergeSessionMetadata } from './workspace.js'

export function jobActive(job: Job) { return job.status === 'starting' || job.status === 'running' }

export type ReplyTraceSegment = {
  key: string
  runId: string
  anchorId?: string
  firstSequence?: number
  after: number
  through?: number
  hasReply?: boolean
  startedAt: string
  active: boolean
}

// One execution can publish several answers. Keep each answer's work on the
// user message that began it; additional steering before an answer stays in
// that segment. The key survives the arrival of the answer and virtualization.
export function replyTraceSegments(messages: readonly Message[], activeRunId = '', hasNewer = false): Map<string, ReplyTraceSegment> {
  const byRun = new Map<string, Message[]>()
  for (const message of messages) {
    if (!message.runId || message.contextSummary) continue
    const run = byRun.get(message.runId) || []
    run.push(message)
    byRun.set(message.runId, run)
  }
  const segments = new Map<string, ReplyTraceSegment>()
  for (const [runId, run] of byRun) {
    run.sort((a, b) => a.sequence - b.sequence)
    let after = 0
    let pending: Message[] = []
    function retain(reply?: Message, latest = false) {
      const anchor = pending.find(message => message.role === 'user') || pending[0]!
      // The server supplies the preceding reply even when it is off-page.
      const lower = reply?.resultsAfter ?? after
      const segment: ReplyTraceSegment = {
        key: `${runId}/${lower}`, runId, anchorId: anchor.id, after: lower,
        through: reply && (!latest || activeRunId === runId || hasNewer) ? reply.sequence : undefined,
        hasReply: !!reply,
        startedAt: anchor.role === 'user' ? anchor.createdAt : '',
        active: !reply && latest && activeRunId === runId,
      }
      for (const message of pending) segments.set(message.id, segment)
      pending = []
    }
    for (let index = 0; index < run.length; index++) {
      const message = run[index]!
      pending.push(message)
      if (message.role === 'assistant') {
        retain(message, index === run.length - 1)
        after = message.sequence
      }
    }
    if (pending.length) retain(undefined, true)
  }
  return segments
}

// Runtime continuations do not create user messages. Give activity beyond the
// last covered reply its own range, with the key the next reply will use.
export function trailingTraceSegment(segments: ReadonlyMap<string, ReplyTraceSegment>, runId: string, events: readonly StreamEvent[], active: boolean, startedAt = ''): ReplyTraceSegment | undefined {
  let after = 0
  for (const segment of segments.values()) {
    if (segment.runId !== runId) continue
    if (segment.through === undefined) return
    after = Math.max(after, segment.through)
  }
  const first = events.find(event => event.data?.runId === runId && event.sequence > after && (
    event.kind === 'agent_task' && !!event.data.task?.id && event.data.task.id !== 'main'
    || agentFailureReason(event)
    || event.kind === 'run_finished' && event.data.emptyReply
    || isTimelineEvent(event) && event.kind !== 'message'
      && (event.kind !== 'model_delta' || !!event.data.depth || !!event.data.taskId && event.data.taskId !== 'main')
  ))
  if (first) return { key: `${runId}/${after}`, runId, after, firstSequence: first.sequence, startedAt, active }
}

export type ConversationState = {
  selected: Session | null
  messages: Message[]
  messageLimit?: number
  anchors: ConversationAnchor[]
  processEvents: StreamEvent[]
  modelDrafts: ModelDraft[]
  mainOutputs: MainOutputRecord[]
  modelResults: ModelResultView[]
  modelOutput: Record<string, OutputView>
  queuedInputs: QueuedInput[]
  inputQueuePaused: boolean
  inputConfirmations: StreamEvent[]
  activeRunID: string
  activeRunSequence: number
  runProgress: RunProgress | null
  runClock: RunClock | null
  summaryStart: { runId: string; sequence: number; model?: ModelInfo } | null
  jobs: Job[]
  artifacts: Artifact[]
  modelByRun: Record<string, ModelInfo>
  lastEvent: number
  latestMessageSequence: number
  hasOlder: boolean
  hasNewer: boolean
  finishedRuns: Record<string, boolean>
}

export function createConversationState(selected: Session | null = null, messageLimit?: number): ConversationState {
  return {
    selected, messageLimit, messages: [], anchors: [], processEvents: [], modelDrafts: [], mainOutputs: [], modelResults: [], modelOutput: {},
    queuedInputs: [], inputQueuePaused: !!selected?.inputQueuePaused, inputConfirmations: [], activeRunID: '', activeRunSequence: 0,
    runProgress: null, runClock: null, summaryStart: null, jobs: [], artifacts: [], modelByRun: {},
    lastEvent: 0, latestMessageSequence: 0, hasOlder: false, hasNewer: false, finishedRuns: {},
  }
}

const maxAnchorPreviewRunes = 120
const quoteBlockHeaderPrefixes = ['引用', 'Quote ', 'Zitat ', 'Cita ', 'Citation ', '인용 ', 'Citação ', 'Цитата ']

function isQuoteBlockHeader(header: string) {
  return quoteBlockHeaderPrefixes.some(prefix => header.startsWith(prefix) && /^[1-9]\d*$/.test(header.slice(prefix.length)))
}

function stripLeadingQuoteBlocks(content: string) {
  let body = content.replace(/\r\n?/g, '\n')
  let stripped = false
  while (body) {
    const end = body.indexOf('\n\n')
    if (end < 0) break
    const lines = body.slice(0, end).split('\n')
    if (!lines.length) break
    const header = lines[0]!
    let quoted = lines
    if (!header.startsWith('> ')) {
      if (lines.length < 2 || !isQuoteBlockHeader(header)) break
      quoted = lines.slice(1)
    }
    if (!quoted.length || !quoted.every(line => line.startsWith('> '))) break
    body = body.slice(end + 2)
    stripped = true
  }
  return stripped ? body : content
}

export function formatAnchorPreview(content: string): string {
  const collapsed = stripLeadingQuoteBlocks(content).replace(/\s+/g, ' ').trim() || content.replace(/\s+/g, ' ').trim()
  const runes = Array.from(collapsed)
  return runes.length <= maxAnchorPreviewRunes ? collapsed : runes.slice(0, maxAnchorPreviewRunes).join('') + '…'
}

function upsertAnchor(anchors: readonly ConversationAnchor[], item: ConversationAnchor): ConversationAnchor[] {
  const existing = anchors.findIndex(anchor => anchor.id === item.id)
  if (existing >= 0) {
    const current = anchors[existing]!
    if (current.sequence === item.sequence && current.preview === item.preview && current.createdAt === item.createdAt) {
      return anchors as ConversationAnchor[]
    }
    return anchors.map((anchor, index) => index === existing ? item : anchor).sort((a, b) => a.sequence - b.sequence)
  }
  if (!anchors.length || anchors.at(-1)!.sequence < item.sequence) return [...anchors, item]
  return [...anchors, item].sort((a, b) => a.sequence - b.sequence)
}

function messageAnchor(message: Message): ConversationAnchor {
  return { id: message.id, sequence: message.sequence, preview: formatAnchorPreview(message.content), createdAt: message.createdAt }
}

// An explicit destination replaces the window. A directed page moves the
// window by its immediate neighbours, keeping the shared side by identity.
export function replaceConversationWindow(state: ConversationState, window: ConversationMessageWindow, direction?: 'before' | 'after'): ConversationState {
  const byId = new Map(window.messages.map(message => [message.id, message]))
  if (direction) for (const message of state.messages) byId.set(message.id, message)
  const messages = [...byId.values()].sort((a, b) => a.sequence - b.sequence).map(message => {
    if (message.role !== 'assistant' || message.modelResults?.length) return message
    const results = messageResults(message, state.modelResults)
    return results.length ? { ...message, modelResults: results } : message
  })
  let anchors = state.anchors
  for (const message of window.messages) {
    if (message.role === 'user' && !anchors.some(anchor => anchor.id === message.id)) anchors = upsertAnchor(anchors, messageAnchor(message))
  }
  const last = messages.at(-1)?.sequence || 0
  return pruneConversationWindow(boundMessages({
    ...state, messages, anchors,
    latestMessageSequence: Math.max(state.latestMessageSequence, last),
    hasOlder: direction === 'after' ? state.hasOlder : window.hasOlder,
    hasNewer: (direction === 'before' ? state.hasNewer : window.hasNewer) || last < state.latestMessageSequence,
  }, direction === 'before'))
}

function shouldBoundMessages(state: ConversationState): boolean {
  return !!state.messageLimit && state.anchors.length >= 2
}

function boundMessages(state: ConversationState, retainOlder = false): ConversationState {
  const { messageLimit, messages } = state
  if (!shouldBoundMessages(state) || !messageLimit || messages.length <= messageLimit) return state
  return retainOlder
    ? { ...state, messages: messages.slice(0, messageLimit), hasNewer: true }
    : { ...state, messages: messages.slice(-messageLimit), hasOlder: true }
}

// The database owns history. Keep loaded message indexes at both ends;
// virtual DOM lifetime and output-body cache retention are independent.
export function pruneConversationWindow(state: ConversationState): ConversationState {
  const runs = new Set(state.messages.map(message => message.runId))
  const messages = new Set(state.messages.map(message => message.id))
  const replies = new Set(state.messages.filter(message => message.outputTurn).map(message => `${message.runId}/${message.outputTurn}`))
  const first = state.hasOlder ? state.messages[0]?.sequence || 0 : 0
  const last = state.hasNewer ? state.messages.at(-1)?.sequence || 0 : Infinity
  const metadataRuns = new Set(runs)
  if (state.activeRunID) metadataRuns.add(state.activeRunID)
  const bounded = shouldBoundMessages(state)
  return { ...state,
    processEvents: bounded ? state.processEvents.filter(event => metadataRuns.has(event.data?.runId)
      || event.sequence >= first && event.sequence <= last) : state.processEvents,
    mainOutputs: state.mainOutputs.filter(output => metadataRuns.has(output.runId)).map(output =>
      output.sequence >= first && output.sequence <= last || replies.has(`${output.runId}/${output.turn}`)
        || bounded && output.runId === state.activeRunID && !output.complete
        ? output : { ...output, content: '', contentSequence: 0, loaded: false, deltas: [] }),
    modelOutput: Object.fromEntries(Object.entries(state.modelOutput).filter(([id]) => messages.has(id))),
    modelResults: state.modelResults.filter(result => metadataRuns.has(result.runId)),
    modelDrafts: state.modelDrafts.filter(draft => metadataRuns.has(draft.runId)),
    modelByRun: Object.fromEntries(Object.entries(state.modelByRun).filter(([id]) => metadataRuns.has(id))),
    finishedRuns: Object.fromEntries(Object.entries(state.finishedRuns).filter(([id]) => metadataRuns.has(id))),
  }
}

export function appendMessage(state: ConversationState, message: Message | null | undefined, followLatest = true): ConversationState {
  if (!message) return state
  const next = { ...state, latestMessageSequence: Math.max(state.latestMessageSequence, message.sequence) }
  if (message.role === 'user') next.anchors = upsertAnchor(next.anchors, messageAnchor(message))
  if (message.role === 'assistant' && !message.contextSummary && next.selected) next.selected = { ...next.selected,
    latestReplySequence: Math.max(next.selected.latestReplySequence || 0, message.sequence) }
  if (message.role === 'assistant' && message.outputTurn) {
    next.mainOutputs = next.mainOutputs.map(output => output.runId === message.runId && output.turn === message.outputTurn ? { ...output, complete: true } : output)
    next.modelDrafts = next.modelDrafts.filter(draft => !(draft.runId === message.runId && !draft.depth && draft.turn === message.outputTurn))
  }
  if (next.hasNewer || next.messages.some(item => item.id === message.id)) return next
  const results = messageResults(message, next.modelResults)
  const messages = [...next.messages, message.role === 'assistant' ? { ...message, modelResults: results } : message].sort((a, b) => a.sequence - b.sequence)
  return pruneConversationWindow(boundMessages({ ...next, messages }, !followLatest))
}

function applyReplyTiming(messages: Message[], runId: string, timing?: { sequence: number; durationMs: number }): Message[] {
  if (!timing || !Number.isSafeInteger(timing.sequence) || timing.sequence <= 0 || !Number.isSafeInteger(timing.durationMs) || timing.durationMs < 0) return messages
  const index = messages.findIndex(message => message.runId === runId && message.sequence === timing.sequence
    && message.role === 'assistant' && !message.contextSummary)
  if (index === -1 || messages[index].runDurationMs === timing.durationMs) return messages
  return messages.map((message, i) => i === index ? { ...message, runDurationMs: timing.durationMs } : message)
}

export function messageResults(message: Message, modelResults: readonly ModelResultView[]): ModelResultView[] {
  if (message.role !== 'assistant' || !message.runId) return []
  return runResults(message.runId, [message], modelResults)
    .filter(result => {
      const rootSummary = result.purpose === 'summary' && !result.depth && (!result.taskId || result.taskId === 'main')
      return !!message.contextSummary === rootSummary && result.sequence > (message.resultsAfter || 0) && result.sequence <= message.sequence
    })
}

export function runResults(runId: string, messages: readonly Message[], modelResults: readonly ModelResultView[]): ModelResultView[] {
  if (!runId) return []
  const results = new Map<number, ModelResultView>()
  for (const message of messages) for (const result of message.modelResults || []) if (result.runId === runId) results.set(result.sequence, result)
  for (const result of modelResults) if (result.runId === runId) results.set(result.sequence, result)
  return [...results.values()].sort((a, b) => a.sequence - b.sequence)
}

function requestModel(data: ModelInfo): ModelInfo {
  const { provider, id, modelName, providerName } = data
  return { key: data.key || '', provider, id, ...(modelName && { modelName }), ...(providerName && { providerName }) }
}

// Events are ordered by the server's sequence, independently of model turn/depth.
// Return the original object for duplicate replay, so callers can skip side effects too.
export function applyConversationEvent(state: ConversationState, event: StreamEvent, followLatest = true): ConversationState {
  if (event.sequence <= state.lastEvent) return state
  let next: ConversationState = { ...state, lastEvent: event.sequence }
  if (state.inputConfirmations[0] && state.inputConfirmations[0].sequence <= event.sequence) {
    next.inputConfirmations = state.inputConfirmations.filter(item => item.sequence > event.sequence)
  }
  const data = event.data
  if (event.kind === 'checklist' || event.kind === 'tool' && data?.tool?.name?.split('/').at(-1) === 'update_checklist') return next
  const runId: string | undefined = data?.runId
  const depth = data?.depth || 0
  next.mainOutputs = reduceMainOutputEvent(state.mainOutputs, event, runId ? state.modelByRun[runId] : undefined)
  if (['model_request', 'model_retry', 'model_delta', 'model_reasoning_delta', 'model_result', 'tool', 'source', 'agent_task', 'artifact', 'job', 'run_finished'].includes(event.kind) || agentFailureReason(event)) {
    next.processEvents = [...state.processEvents, event].slice(-1500)
  }
  if ((event.kind === 'message' && data?.role === 'user' || event.kind === 'run_started') && runId && event.sequence >= state.activeRunSequence) {
    next.activeRunID = runId
    next.activeRunSequence = event.sequence
    if (next.runClock?.id !== runId) next.runClock = { id: runId, startedAt: data.createdAt || event.createdAt || '' }
    next.runProgress = { runId, phase: 'starting' }
    if (next.selected) next.selected = { ...next.selected, pendingReply: undefined, executing: true, latestRunStatus: 'running' }
  } else if (runId && runId === next.activeRunID && !depth && !next.finishedRuns[runId]) {
    if (event.kind === 'run_background_wait' && (data.status === 'waiting' || data.status === 'resumed')) {
      next.runProgress = { runId, phase: data.status === 'waiting' ? 'waiting-background' : 'processing' }
    } else if (event.kind === 'model_request' && !data?.purpose) next.runProgress = { runId, phase: 'model' }
    else if (event.kind === 'model_retry' && data?.status === 'waiting' && data?.modelRetry) next.runProgress = { runId, phase: 'retry', retry: data.modelRetry }
    else if (event.kind === 'model_reasoning_delta') next.runProgress = { runId, phase: 'reasoning' }
    else if (event.kind === 'model_delta' && !data.purpose) next.runProgress = { runId, phase: 'response' }
    else if (event.kind === 'model_result') next.runProgress = { runId, phase: 'processing' }
    else if (event.kind === 'tool') next.runProgress = data?.status === 'started' ? { runId, phase: 'tool', tool: data?.tool?.name, summary: data?.tool?.input?.command || data?.tool?.summary } : { runId, phase: 'processing' }
  }
  if (runId && next.runClock?.id === runId && !data.purpose && ['tool', 'agent_task', 'model_request', 'model_retry', 'model_delta', 'model_reasoning_delta', 'model_result', 'run_finished'].includes(event.kind)) {
    const at = event.createdAt || data.createdAt
    if (at && (!next.runClock.lastActivityAt || Date.parse(at) > Date.parse(next.runClock.lastActivityAt))) next.runClock = { ...next.runClock, lastActivityAt: at }
  }
  // Child logs may still contain legacy title events. They advance replay,
  // but only the root log can change the group's current title.
  if ((event.kind === 'session_title' || event.kind === 'session_renamed') && typeof data?.title === 'string'
    && next.selected && !next.selected.branchRootId && event.sequence > (next.selected.titleThroughSequence ?? 0)) {
    const title = { ...next.selected, title: data.title }
    if (title.titleThroughSequence !== undefined) title.titleThroughSequence = event.sequence
    next.selected = title
  }
  if (event.kind === 'message') next = appendMessage(next, data as Message, followLatest)
  if (event.kind === 'run_finished' && runId) {
    next.finishedRuns = { ...next.finishedRuns, [runId]: true }
    if (runId === next.activeRunID) {
      next.runProgress = { runId, phase: 'finished' }
      if (next.selected) next.selected = { ...next.selected, pendingReply: data?.pendingReply || undefined, executing: false, latestRunStatus: data?.status }
    }
    next = appendMessage(next, data?.message as Message | null, followLatest)
    next.messages = applyReplyTiming(next.messages, runId, data.replyTiming)
    next.modelDrafts = next.modelDrafts.map(draft => draft.runId === runId ? { ...draft, finished: true } : draft)
  }
  if (event.kind === 'model_delta' && !data.purpose && runId && data?.turn > 0 && typeof data?.content === 'string' && !next.finishedRuns[runId]
    && (depth || !next.messages.some(message => message.role === 'assistant' && message.runId === runId && message.outputTurn === data.turn))) {
    const index = next.modelDrafts.findIndex(draft => draft.runId === runId && draft.turn === data.turn && draft.depth === depth)
    if (index >= 0) next.modelDrafts = next.modelDrafts.map((draft, i) => i === index ? { ...draft, content: (draft.content + data.content).slice(0, 8192) } : draft)
    else next.modelDrafts = [...next.modelDrafts, { runId, turn: data.turn, depth, sequence: event.sequence, content: data.content.slice(0, 8192), finished: false }].slice(-40)
  }
  if (event.kind === 'model_result' && data?.modelResult && runId) {
    const result = data.modelResult
    next.modelDrafts = next.modelDrafts.map(draft => draft.runId === runId && draft.turn === data.turn && draft.depth === depth ? { ...draft, finished: true } : draft)
    next.modelResults = [...next.modelResults, { sequence: event.sequence, runId, turn: data.turn, depth, createdAt: event.createdAt, ...(data.taskId ? { taskId: data.taskId, parentTaskId: data.parentTaskId } : {}), purpose: result.purpose, provider: result.provider, id: result.id, finishReason: result.finishReason, reasoningEffort: result.reasoningEffort, usage: result.usage, durationMs: result.durationMs, firstTokenMs: result.firstTokenMs, requestedProcessingTier: result.requestedProcessingTier, actualProcessingTier: result.actualProcessingTier, summary: result.summary }]
  }
  if (isInputQueueEvent(event)) {
    const queue = reduceInputQueue({ items: next.queuedInputs, paused: next.inputQueuePaused }, event)
    next.queuedInputs = queue.items
    next.inputQueuePaused = queue.paused
    const projected = projectInputQueue(next)
    if (next.selected) next.selected = { ...next.selected,
      inputQueuePaused: projected.paused, pendingInputCount: projected.items.length }
  }
  if (event.kind === 'context_status' && runId && !depth && data.phase === 'compacting') next.summaryStart = { runId, sequence: event.sequence }
  if (event.kind === 'model_request' && runId && !depth && (!data.taskId || data.taskId === 'main') && data.purpose === 'summary') {
    next.summaryStart = { runId, sequence: next.summaryStart?.runId === runId ? next.summaryStart.sequence : 0,
      model: requestModel(data) }
  }
  if (event.kind === 'context_notice' && !depth && typeof data.summary === 'string' && data.summary.trim()) {
    const model = next.summaryStart?.runId === runId ? next.summaryStart?.model : undefined
    next = appendMessage(next, {
      id: `context-summary/${event.sequence}`, runId: runId || '', sequence: event.sequence, createdAt: event.createdAt || '',
      role: 'assistant', content: data.summary, contextSummary: true, resultsAfter: next.summaryStart && next.summaryStart.runId === runId ? next.summaryStart.sequence : 0,
      ...(data.outputTurn > 0 && data.outputBytes > 0 ? { outputTurn: data.outputTurn, outputBytes: data.outputBytes } : {}),
      ...(model ? { modelKey: model.key, provider: model.provider, modelId: model.id,
        ...(model.modelName && { modelName: model.modelName }), ...(model.providerName && { providerName: model.providerName }) } : {}),
    }, followLatest)
    if (runId) next.summaryStart = { runId, sequence: event.sequence }
  }
  if (event.kind === 'job' && data?.id) next.jobs = [data as Job, ...next.jobs.filter(item => item.id !== data.id)].sort((a, b) => Number(jobActive(b)) - Number(jobActive(a))).slice(0, 200)
  if (event.kind === 'job_output' && data?.id && Number.isSafeInteger(data.bytes) && data.bytes >= 0) next.jobs = next.jobs.map(job => job.id === data.id ? { ...job, bytes: Math.max(job.bytes, data.bytes) } : job)
  if (event.kind === 'artifact' && data?.id) next.artifacts = [data as Artifact, ...next.artifacts.filter(item => item.id !== data.id)].slice(0, 200)
  if (event.kind === 'model_request' && runId && !depth && !data?.purpose) next.modelByRun = { ...next.modelByRun, [runId]: { ...requestModel(data), reasoningEffort: data.reasoningEffort } }
  return next.messages.length ? pruneConversationWindow(next) : next
}

export function reduceConversationEvent(state: ConversationState, event: StreamEvent): ConversationState {
  return applyConversationEvent(state, event)
}

// Rebuild the cached conversation at the server boundary without discarding
// a newer local send acknowledgement or the consumer's current history window.
export function restoreConversationSnapshot(old: ConversationState, snapshot: ConversationSnapshot, session = snapshot.session, preferLatest = false): ConversationState {
  if (snapshot.throughSequence < old.lastEvent) return old
  let next = createConversationState(session, old.messageLimit)
  next.messages = snapshot.messages
  const rollback = (snapshot.revertedSequence || 0) > old.lastEvent
  if (snapshot.anchors !== undefined) {
    next.anchors = [...snapshot.anchors]
  } else {
    let anchors = rollback ? [] : old.anchors.filter(anchor => anchor.sequence <= snapshot.throughSequence)
    for (const message of snapshot.messages) {
      if (message.role === 'user') anchors = upsertAnchor(anchors, messageAnchor(message))
    }
    next.anchors = anchors
  }
  const latestUser = snapshot.messages.filter(message => message.role === 'user').at(-1)
  next.activeRunID = snapshot.currentRun?.id || latestUser?.runId || snapshot.messages.at(-1)?.runId || ''
  next.activeRunSequence = latestUser?.sequence || 0
  next.runClock = snapshot.currentRun || (next.activeRunID ? { id: next.activeRunID, startedAt: snapshot.messages.find(message => message.role === 'user' && message.runId === next.activeRunID)?.createdAt || '' } : null)
  next.latestMessageSequence = snapshot.messages.at(-1)?.sequence || 0
  next.hasOlder = snapshot.hasOlder
  next.jobs = old.jobs; next.artifacts = old.artifacts
  for (const event of snapshot.events) next = reduceConversationEvent(next, event)
  // A complete opening run can prepare its visible output spans without
  // replaying display records as durable events or fetching the run index.
  for (const run of snapshot.openingRuns || []) {
    const outputs = run.events.reduce<MainOutputRecord[]>((records, event) => reduceMainOutputEvent(records, event), [])
    next.mainOutputs = [...next.mainOutputs.filter(output => output.runId !== run.runId), ...outputs]
  }
  next.lastEvent = snapshot.throughSequence
  // The transaction owns the queue at this boundary, including inputs whose
  // lifecycle records are outside the recent event window. Retain only HTTP
  // confirmations that this snapshot has not covered yet.
  next.queuedInputs = snapshot.queuedInputs
  next.inputQueuePaused = !!snapshot.session.inputQueuePaused
  next.inputConfirmations = old.inputConfirmations.filter(event => event.sequence > snapshot.throughSequence)
  const queue = projectInputQueue(next)
  // The database snapshot wins over older lifecycle records in its event window.
  next.selected = { ...mergeSessionMetadata(session, old.selected), inputQueuePaused: queue.paused, pendingInputCount: queue.items.length }
  if (!session.executing && next.activeRunID) {
    next.finishedRuns = { ...next.finishedRuns, [next.activeRunID]: true }
    next.runProgress = { runId: next.activeRunID, phase: 'finished' }
  }
  const snapshotLatest = next.latestMessageSequence
  if (old.messageLimit && !rollback) {
    const kept = old.messages.filter(message => message.sequence <= snapshot.throughSequence)
    if (kept.length && (old.hasNewer || !preferLatest)) {
      const recent = new Map(next.messages.map(message => [message.id, message]))
      const last = kept.at(-1)!
      // Keep a browsed slice, while filling available room if the snapshot
      // actually touches its end. Never join two disjoint intervals.
      next.messages = kept.map(message => recent.get(message.id) || message)
      if (recent.has(last.id)) next.messages.push(...[...recent.values()].filter(message => message.sequence > last.sequence))
      next.hasOlder = old.hasOlder
      next = boundMessages(next, true)
      next.hasNewer = next.hasNewer || (next.messages.at(-1)?.sequence || 0) < snapshotLatest
    }
  } else if (!old.messageLimit && old.hasNewer && !rollback) {
    const durations = new Map(next.messages.map(message => [message.id, message.runDurationMs]))
    next.messages = old.messages.map(message => {
      const runDurationMs = durations.get(message.id)
      return runDurationMs === undefined || runDurationMs === message.runDurationMs ? message : { ...message, runDurationMs }
    })
    next.hasOlder = old.hasOlder
    next.hasNewer = (next.messages.at(-1)?.sequence || 0) < next.latestMessageSequence
  } else if (!old.messageLimit && !rollback && !(preferLatest && snapshot.hasOlder &&
    (old.messages.at(-1)?.sequence || 0) < (snapshot.messages[0]?.sequence || 0))) {
    const window = new Map(old.messages.filter(message => message.sequence < (snapshot.messages[0]?.sequence || 0)).map(message => [message.id, message]))
    if (window.size) next.hasOlder = old.hasOlder
    for (const message of next.messages) window.set(message.id, message)
    next.messages = [...window.values()].sort((a, b) => a.sequence - b.sequence)
  }
  // A reply already saved before termination may still be in a retained window.
  if (!rollback && old.messages.length) for (const event of snapshot.events) {
    if (event.kind === 'run_finished' && event.data?.runId) next.messages = applyReplyTiming(next.messages, event.data.runId, event.data.replyTiming)
  }
  // A POST acknowledgement can finish after the snapshot's read boundary.
  for (const anchor of old.anchors.filter(item => item.sequence > snapshot.throughSequence)) next.anchors = upsertAnchor(next.anchors, anchor)
  for (const message of old.messages.filter(message => message.sequence > snapshot.throughSequence)) next = appendMessage(next, message, preferLatest || !old.messageLimit)
  if (old.messageLimit && !rollback) {
    next.latestMessageSequence = Math.max(next.latestMessageSequence, old.latestMessageSequence)
    next.hasNewer = next.hasNewer || (next.messages.at(-1)?.sequence || 0) < next.latestMessageSequence
  }
  if (old.activeRunSequence > snapshot.throughSequence) {
    next.activeRunID = old.activeRunID; next.activeRunSequence = old.activeRunSequence
    next.runProgress = old.runProgress
    next.runClock = old.runClock
    next.selected = { ...next.selected!, executing: old.selected?.executing || false }
  }
  const unchanged = new Set(next.messages.filter(message => old.messages.some(previous => previous.id === message.id
    && previous.content === message.content && previous.outputTurn === message.outputTurn && previous.outputBytes === message.outputBytes)).map(message => message.id))
  next.modelOutput = Object.fromEntries(Object.entries(old.modelOutput).filter(([id]) => unchanged.has(id)))
  return pruneConversationWindow(boundMessages(next))
}
