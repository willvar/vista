import { workspaceStorageKey } from '../client/workspaceScope.ts'
import { attachmentPaths, nativeAttachment, nativeAttachmentPath, previewImage, serviceDrafts, type DraftInput } from './serviceDrafts.ts'
import { computed, onScopeDispose, reactive, ref, shallowRef, toRefs, watch, type Ref } from 'vue'
import { attachmentUploads, UploadInterrupted } from './attachmentUploads.ts'
import { messageBecomesFile, VistaAPIError, mergeSessionMetadata, restoreConversationSnapshot, createConversationSync, appendMessage, createConversationState, messageResults, replaceConversationWindow, runResults, pruneConversationWindow, reduceConversationEvent, replyTraceSegments, trailingTraceSegment, conversationItems, displayBodyVersion, displayOutputKey, hydrateMainOutput, mainOutputKey, mainOutputText, mergeMainOutputs, confirmInputEvent, projectInputQueue, jobActive } from '@vista/client'
import type { VistaClient, MessageDraft, HistoryChange, ImageRef, ConversationMessageWindow, ConversationSyncStatus, ConversationSyncDiagnostics, Artifact, ConversationSnapshot, CompactionStatus, ContextUsage, Job, MainOutput, Message, ModelCatalog, OutputView, QuestionAnswer, QueuedInput, SendMessageResult, Session, SessionActionPreview, StreamEvent, ReplyTraceSegment, ConversationItem, MainOutputRecord } from '@vista/client'
import { toolOperationLabelKey, compactTraceText, toolSummaryText } from '../state/runTrace.ts'
import { useInteractionPreferences, type InteractionPreferences } from './useInteractionPreferences.ts'
import { formatQuotedReply, quoteStoragePrefix, readQuotedReply, type QuotedReply, type QuotedText } from '../state/quotedReply.ts'
import { reasoningChoiceLabel } from '../ui/reasoning.ts'
import { notifyResult } from '../ui/resultToast.ts'
import { configuredConversationModel, visibleModels } from '../state/modelVisibility.ts'
import { failureAnalysisPrompt, type FailureContext } from '../state/failureAnalysis.ts'
import { readReplyCopy } from '../state/replyCopy.ts'

export type ConversationOptions = {
  client: VistaClient
  sessions: Ref<Session[]>
  modelCatalog: Ref<ModelCatalog>
  error: Ref<string>
  busy: Ref<boolean>
  refresh: () => Promise<void>
  translate: (key: string, params?: Record<string, unknown>) => string
  interactionPreferences?: InteractionPreferences
  serverDrafts?: boolean
  workspaceId?: string
  acceptResolvedSession?: (session: Session) => boolean
  onSessionStarted?: (session: Session) => Promise<void>
}
type Scope = {
  id: string; generation: number; controller: AbortController; initialSelectionVersion?: number; sync?: ReturnType<typeof createConversationSync>
  pendingAuxiliary?: { usageRequested?: boolean }
}
export const draftStoragePrefix = 'vista-session-draft:'
export const welcomeDraftStorageKey = 'vista-home-draft'

function mergeOutputSnapshot<T extends { id: string }>(snapshot: T[], current: T[], before: Map<string, T>): T[] {
  const newer = current.filter(item => before.get(item.id) !== item)
  const newerIDs = new Set(newer.map(item => item.id))
  return [...newer, ...snapshot.filter(item => !newerIDs.has(item.id))]
}

export function useConversation({ client, sessions, modelCatalog, error, busy, refresh, translate: t, workspaceId = 'default', interactionPreferences = useInteractionPreferences(undefined, undefined, workspaceId), serverDrafts = false, acceptResolvedSession, onSessionStarted }: ConversationOptions) {
  const { rememberedModel } = interactionPreferences
  const draftPrefix = workspaceStorageKey(draftStoragePrefix, workspaceId)
  const welcomeKey = workspaceStorageKey(welcomeDraftStorageKey, workspaceId)
  const quotePrefix = workspaceStorageKey(quoteStoragePrefix, workspaceId)
  function readDraft(id: string) {
    try { return localStorage.getItem(draftPrefix + id) || '' } catch { return '' }
  }
  const state = reactive(createConversationState())
  const synchronization = ref<ConversationSyncStatus>({ phase: 'ready' })
  const syncDiagnostics = ref<ConversationSyncDiagnostics | null>(null)
  const snapshotReady = ref(false)
  const openingRuns = shallowRef<NonNullable<ConversationSnapshot['openingRuns']>>([])
  const openingSessionId = ref('')
  const viewRevision = ref(0)
  let acknowledgedReplySequence = 0
  const refs = toRefs(state)
  const { selected, messages, processEvents, modelDrafts, modelResults, activeRunID, runProgress, jobs, artifacts } = refs
  const olderActivity = ref<StreamEvent[]>([])
  const hasOlderActivity = ref(false)
  const activityPaging = ref(false)
  const paging = ref(false)
  const welcomeModelOverrideKey = ref('')
  const modelOverrideKey = computed(() => selected.value ? selected.value.modelOverrideKey || '' : welcomeModelOverrideKey.value)
  function chosenModel(override: string) {
    if (!override) return configuredConversationModel(modelCatalog.value)
    return visibleModels(modelCatalog.value).some(model => model.key === override) ? override : ''
  }
  const selectedModel = computed(() => chosenModel(modelOverrideKey.value))
  const selectedModelInfo = computed(() => visibleModels(modelCatalog.value).find(model => model.key === selectedModel.value))
  watch(modelCatalog, (catalog, previous) => {
    const key = welcomeModelOverrideKey.value
    if (!key || !catalog.settingsRevision || catalog.settingsRevision === previous.settingsRevision) return
    if (previous.models.some(model => model.key === key) && !catalog.models.some(model => model.key === key && !model.disabled)) {
      welcomeModelOverrideKey.value = ''
    }
  }, { flush: 'sync' })
  const pendingBusy = ref<Record<string, boolean>>({})
  const compaction = ref<CompactionStatus | null>(null)
  const contextUsage = ref<ContextUsage | null>(null)
  let contextUsageRequest = 0
  const compactionRequestPending = ref(false)
  const manualCompacting = computed(() => !!selected.value?.executing && !!compaction.value?.manual
    && (compaction.value.phase === 'compacting' || maintenanceRunID === compaction.value.runId))
  let maintenanceRunID = ''
  const continueAfterCompaction = computed(() => !!selected.value?.open && !selected.value.executing && !busy.value
    && !draft.value && !quotedTexts.value.length && !attachedImages.value.length && compaction.value?.manual && compaction.value.phase === 'compacted'
    && (compaction.value.sequence || 0) > latestUserSequence.value)
  const latestUserSequence = ref(0)
  const canCompact = computed(() => !!selected.value?.open && !selected.value.executing && !busy.value
    && !compactionRequestPending.value && messages.value.length > 1 && !!selectedModel.value)
  const modelOutputLoading = ref<Record<string, boolean>>({})
  const modelOutputFailure = ref<Record<string, string>>({})
  const modelOutputRequests = new Map<string, Promise<OutputView>>()
  const mainOutputRequests = new Map<string, Promise<MainOutputRecord>>()
  const indexedRuns = new Map<string, { request: Promise<boolean> }>()
  const displayMessages = computed(() => conversationItems(messages.value, state.mainOutputs, state.hasOlder, state.hasNewer))
  const inputQueue = computed(() => projectInputQueue(state))
  // The generated text resource isn't an attachment the user can keep
  // when clearing the text in the queue editor.
  const pendingInputs = computed(() => inputQueue.value.items.map(input => input.messageText
    ? { ...input, imageCount: Math.max(0, (input.imageCount ?? 0) - 1) } : input))
  const inputQueuePaused = computed(() => inputQueue.value.paused)
  // A session snapshot restores the selected effort, but a delayed list
  // projection must not undo a newer local keyboard or pointer change.
  const localReasoning = ref<{ modelKey: string; effort: string }>()
  const selectedReasoning = computed({
    get: () => {
      const choice = localReasoning.value
      return choice?.modelKey === selectedModel.value && selectedModelInfo.value?.reasoningOptions?.includes(choice.effort) ? choice.effort : ''
    },
    set: (effort: string) => {
      const model = selectedModelInfo.value
      if (!model || effort === selectedReasoning.value || (effort && !model.reasoningOptions?.includes(effort))) return
      localReasoning.value = { modelKey: model.key, effort }
      void saveSelection({ manualModelKey: model.key, manualReasoningEffort: effort })
    },
  })
  const reasoningChoices = computed(() => (selectedModelInfo.value?.reasoningOptions || []).map(value => ({ label: reasoningChoiceLabel(value, t), value })))
  const canAttachImage = computed(() => !!selectedModelInfo.value?.inputModalities?.includes('image'))
  const attachedImages = ref<File[]>([])
  const attachedPreviewURLs = ref<string[]>([])
  const draft = ref(readWelcomeDraft())
  const quotedReply = ref<QuotedReply | null>(null)
  const draftPaths = computed(() => attachmentPaths(attachedImages.value))
  const formattedDraft = computed(() => formatQuotedReply(draft.value, quotedReply.value, t, draftPaths.value))
  const longMessage = computed(() => messageBecomesFile(formattedDraft.value.content, draftPaths.value))
  const quotedTexts = computed(() => formattedDraft.value.items)
  const editingMessage = ref<Message | null>(null)
  const editingHistory = ref<HistoryChange>()
  const rollbackFailure = ref<{ message: string; reviewRequired?: true }>()
  const analyzingFailure = ref('')
  const canAnalyzeFailure = computed(() => interactionPreferences.ready.value && !!selectedModelInfo.value?.provider)
  let editBackup: { draft: string; quote: QuotedReply | null; images: File[] } | null = null
  let draftRevision = 0
  let recallingScope: Scope | null = null
  let welcomeImages: File[] = []
  const analysisImageDrafts = new Map<string, File[]>()
  let restoringDraft = false
  let firstSendController: AbortController | null = null
  const sendLifetime = new AbortController()
  const pendingSends = new Map<string, { uploadKey: string; cancelled?: boolean }>()
  const draftKey = () => selected.value?.id || 'home'
  const inputs = (): DraftInput => ({ text: draft.value, quote: quotedReply.value, files: [...attachedImages.value] })
  const persisted = serverDrafts ? serviceDrafts(client, (key, value) => {
    if (draftKey() !== key || editingMessage.value) return
    restoringDraft = true
    draft.value = value.text; quotedReply.value = value.quote; attachedImages.value = value.files
    restoringDraft = false
  }, workspaceId) : undefined
  const transfers = persisted?.uploads ?? attachmentUploads(client, workspaceId)
  const uploadKey = computed(() => editingMessage.value ? `edit:${draftKey()}:${editingMessage.value.id}` : draftKey())
  const upload = computed(() => transfers.current(uploadKey.value))
  async function cancelAttachment() {
    const key = uploadKey.value, item = upload.value
    if (!item) return
    const target = editingMessage.value || !persisted ? { sessionId: draftKey() } : { draftKey: draftKey(), revision: item.resume?.revision ?? 0 }
    if (await transfers.cancel(key, target) && key === uploadKey.value) {
      attachedImages.value = attachedImages.value.filter(file => file !== item.file)
    }
  }
  let loadedDraftKey: string | undefined
  let draftLoad: Promise<void> | undefined
  function selectDraft() {
    if (!persisted) return
    const key = loadedDraftKey = draftKey()
    const textKey = key === 'home' ? welcomeKey : draftPrefix + key
    const oldText = draft.value, oldQuote = quotedReply.value
    draftLoad = persisted.select(key, inputs(), () => {
      try {
        if (localStorage.getItem(textKey) === oldText) localStorage.removeItem(textKey)
        if (oldQuote && JSON.stringify(readQuotedReply(key, workspaceId)) === JSON.stringify(oldQuote)) localStorage.removeItem(quotePrefix + key)
      } catch { /* Imported and still intact on the server. */ }
    },currentScope?.controller.signal)
  }
  async function refreshDraft(signal?: AbortSignal) {
    if (editingMessage.value || busy.value) return
    if (loadedDraftKey !== draftKey()) { selectDraft(); return }
    await persisted?.refresh(draftKey(),signal)
  }
  function retryDraft() {
    if (persisted?.phase.value === 'loadFailed') void refreshDraft(currentScope?.controller.signal)
    else void persisted?.save(draftKey(),inputs()).catch(() => {})
  }
  function stageDraft() { if (!restoringDraft && !editingMessage.value) persisted?.change(draftKey(),inputs()) }

  function readWelcomeDraft() {
    try { return localStorage.getItem(welcomeKey) || '' } catch { return '' }
  }
  function rememberSelectedModel() {
    const model = selectedModelInfo.value
    if (model) rememberedModel.value = { key: model.key }
  }
  let selectionVersion = 0
  let selectionSave = Promise.resolve()
  async function saveSelection(patch: Partial<Session>) {
    const scope = currentScope
    if (!scope || !current(scope)) return
    const version = ++selectionVersion
    if (selected.value) selected.value = { ...selected.value, ...patch }
    try {
      const update = selectionSave.then(() => request<Session>(scope, `/sessions/${scope.id}/selection`, { method: 'PATCH', body: JSON.stringify(patch) }))
      selectionSave = update.then(() => {}, () => {})
      const updated = await update
      if (current(scope) && version === selectionVersion && updated?.id && (updated.modelOverrideRevision || 0) >= (selected.value?.modelOverrideRevision || 0)) {
        const choice = { modelOverrideKey: updated.modelOverrideKey, modelOverrideRevision: updated.modelOverrideRevision,
          manualModelKey: updated.manualModelKey, manualReasoningEffort: updated.manualReasoningEffort, processingTier: updated.processingTier }
        selected.value = { ...selected.value!, ...choice }
        sessions.value = sessions.value.map(item => item.id === updated.id ? { ...item, ...choice } : item)
        notifyResult(t('resultUpdated', { item: t(patch.processingTier !== undefined ? 'processingTierLabel' : 'reasoningEffort') }))
        if (!selected.value.executing) void refreshContextUsage()
      }
    } catch (failure) { report(scope, failure) }
  }
  const pendingModelLocked = computed(() => !!selected.value && pendingInputs.value.length > 0)
  const canChooseModel = computed(() => !busy.value && !openingSessionId.value && !pendingModelLocked.value &&
    (!selected.value || selected.value.open && snapshotReady.value))
  async function chooseModelOverride(key: string) {
    if (!canChooseModel.value || key === modelOverrideKey.value || key && !chosenModel(key)) return
    if (!selected.value) {
      if (chosenModel(key) !== selectedModel.value) localReasoning.value = undefined
      welcomeModelOverrideKey.value = key
      return
    }
    const scope = currentScope
    if (!scope || !current(scope)) return
    const owner = startBusy()
    try {
      const update = selectionSave.then(() => request<Session>(scope, `/sessions/${scope.id}/selection`, {
        method: 'PATCH', body: JSON.stringify({ modelOverrideKey: key }),
      }))
      selectionSave = update.then(() => {}, () => {})
      const updated = await update
      if (!current(scope) || updated.id !== scope.id || (updated.modelOverrideRevision || 0) < (selected.value?.modelOverrideRevision || 0)) return
      const choice = { modelOverrideKey: updated.modelOverrideKey, modelOverrideRevision: updated.modelOverrideRevision,
        manualModelKey: updated.manualModelKey, manualReasoningEffort: updated.manualReasoningEffort, processingTier: updated.processingTier }
      selected.value = { ...selected.value!, ...choice }
      sessions.value = sessions.value.map(item => item.id === updated.id ? { ...item, ...choice } : item)
      error.value = ''
      notifyResult(t(updated.modelOverrideKey ? 'resultSessionModelChanged' : 'resultSessionDefaultModel'))
      if (!selected.value.executing) void refreshContextUsage()
    } catch (failure) { report(scope, failure) }
    finally { endBusy(scope, owner) }
  }
  const selectedProcessingTier = ref('')
  const discoveredTiers = ref<string[] | null>(null)
  const processingTiers = computed(() => discoveredTiers.value ?? selectedModelInfo.value?.processingTiers ?? [])
  watch([() => selectedModelInfo.value?.key, () => modelCatalog.value.settingsRevision], (_, __, onCleanup) => {
    const model = selectedModelInfo.value
    discoveredTiers.value = null
    if (!model || !['openai-codex', 'openrouter', 'cerebras', 'groq', 'mistral'].includes(model.providerId || '')) return
    const key = model.key
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void client.request<{ processingTiers?: string[] }>(`/model-processing-tiers?key=${encodeURIComponent(key)}`, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted && selectedModel.value === key) discoveredTiers.value = value?.processingTiers || []
    }).catch(() => { /* No advertised tier is safer than a guess. */ })
  }, { immediate: true })
  function chooseProcessingTier(value: string) {
    if (!selectedModelInfo.value || value === selectedProcessingTier.value || (value && !processingTiers.value.includes(value))) return
    selectedProcessingTier.value = value
    void saveSelection({ manualModelKey: selectedModel.value, processingTier: value })
  }
  const agentWorking = computed(() => !manualCompacting.value && !!selected.value?.executing && !(runProgress.value?.runId === activeRunID.value && runProgress.value.phase === 'finished'))
  const compacting = computed(() => manualCompacting.value || compactionRequestPending.value
    || agentWorking.value && compaction.value?.runId === activeRunID.value && compaction.value.phase === 'compacting')
  const compactionResult = computed(() => !compacting.value && !agentWorking.value
    && ['failed', 'interrupted'].includes(compaction.value?.phase || '')
    && (compaction.value?.sequence || 0) > latestUserSequence.value ? compaction.value : null)
  const agentStatus = computed(() => {
    if (synchronization.value.phase === 'error') return t('conversationSyncFailed')
    if (['connecting', 'recovering'].includes(synchronization.value.phase)) return t('conversationSynchronizing')
    if (compacting.value) return t('contextCompacting')
    const progress = runProgress.value?.runId === activeRunID.value ? runProgress.value : null
    if (progress?.phase === 'retry' && progress.retry) return t('modelRetryWaiting', progress.retry)
    if (progress?.phase === 'tool') {
      const operation = toolOperationLabelKey(progress.tool)
      const summary = compactTraceText(toolSummaryText(progress.tool, progress.summary), 90)
      const separator = ['traceOpTool', 'traceOpSearchMessages'].includes(operation) ? ': ' : ' · '
      return [t(operation), summary].filter(Boolean).join(separator)
    }
    if (progress?.phase === 'waiting-background') return t('waitingForProcessResult')
    if (progress?.phase === 'processing') return t('executing')
    const key = { model: 'agentWaitingModel', reasoning: 'agentReasoning', response: 'agentResponding' }[progress?.phase as 'model' | 'reasoning' | 'response']
    return t(key || 'agentStarting')
  })
  const hasTaskDetails = computed(() => !!(olderActivity.value.some(event => !hasVisibleRun(event.data?.runId)) || hasOlderActivity.value))
  const sessionAction = ref<SessionActionPreview | null>(null)
  let currentScope: Scope | null = null
  let generation = 0
  let busyOwner: symbol | null = null
  let recentOldestEvent = 0
  let recentHasOlderActivity = false
  let olderActivityCursor = 0
  let readingSequence = 0
  let windowRequest = 0

  function ownsScope(scope: Scope): boolean {
    return currentScope === scope && generation === scope.generation && !scope.controller.signal.aborted
  }
  function current(scope: Scope): boolean {
    return ownsScope(scope) && selected.value?.id === scope.id
  }
  async function request<T>(scope: Scope, path: string, options: RequestInit = {}) {
    return client.request<T>(path, { ...options, signal: scope.controller.signal })
  }
  function report(scope: Scope, failure: unknown) { if (current(scope)) error.value = String(failure) }
  function startBusy() { const owner = Symbol(); busyOwner = owner; busy.value = true; return owner }
  function endBusy(scope: Scope, owner: symbol) { if (current(scope) && busyOwner === owner) { busyOwner = null; busy.value = false } }
  function addMessage(message: Message | null | undefined) { Object.assign(state, appendMessage(state, message)) }
  async function markRead(sequence: number) {
    const scope = currentScope
    if (!scope || !current(scope) || sequence <= Math.max(selected.value?.readSequence || 0, readingSequence)) return
    readingSequence = sequence
    try {
      const result = await request<{ readSequence: number }>(scope, `/sessions/${scope.id}/read`, {
        method: 'POST', body: JSON.stringify({ sequence }),
      })
      if (!current(scope)) return
      const readSequence = Math.max(selected.value?.readSequence || 0, result.readSequence)
      const updated = { ...selected.value!, readSequence }
      selected.value = updated
      sessions.value = sessions.value.map(item => item.id === scope.id ? { ...item, ...updated } : item)
    } catch { /* Retry on the next visible snapshot; a read receipt must not interrupt work. */ }
    finally { if (current(scope) && readingSequence === sequence) readingSequence = 0 }
  }
  function applyContextUsage(usage: ContextUsage | null | undefined, sequence: number) {
    if (!usage || !Number.isFinite(usage.tokens) || usage.tokens < 0 || sequence < (contextUsage.value?.sequence || 0)) return
    contextUsage.value = { ...usage, sequence }
  }
  async function refreshContextUsage(inspecting = false) {
    const scope = currentScope
    if (!scope || !current(scope)) return
    const pending = scope.pendingAuxiliary
    if (inspecting) {
      if (!pending || pending.usageRequested || contextUsage.value) return
      pending.usageRequested = true
    } else if (pending) {
      // A new reply or model choice can invalidate an estimate requested by
      // the panel. Recompute once the initial stream has been verified.
      pending.usageRequested = false
      return
    }
    const requestID = ++contextUsageRequest
    try {
      const usage = await request<ContextUsage | null>(scope, `/sessions/${scope.id}/context-usage`)
      if (current(scope) && requestID === contextUsageRequest) applyContextUsage(usage, usage?.sequence || 0)
    } catch {
      if (pending && requestID === contextUsageRequest) pending.usageRequested = false
    }
  }
  function inspectContextUsage() { void refreshContextUsage(true) }
  function applyCompaction(status: CompactionStatus | null | undefined, sequence: number, terminal = true) {
    if (!status?.runId || !['compacting', 'compacted', 'failed', 'interrupted'].includes(status.phase) || sequence < (compaction.value?.sequence || 0)) return
    const incomingPhase = status.phase
    // Preserve a committed manual checkpoint, not every automatic recovery in
    // the same run. The incoming lifecycle still owns the maintenance slot.
    if (status.manual && status.runId === compaction.value?.runId && compaction.value.phase === 'compacted' && status.phase !== 'compacted')
      status = { ...compaction.value }
    compaction.value = { ...status, sequence }
    if (!status.manual || sequence < state.activeRunSequence || !selected.value) return
    if (incomingPhase === 'compacting') {
      maintenanceRunID = status.runId
      selected.value = { ...selected.value, executing: true }
    } else if (terminal) {
      maintenanceRunID = ''
      selected.value = { ...selected.value, executing: false }
    }
  }
  async function compactSession() {
    const scope = currentScope
    if (!scope || !current(scope) || !canCompact.value) return
    compactionRequestPending.value = true
    try {
      const result = await request<{ runId: string; event: StreamEvent }>(scope, `/sessions/${scope.id}/compact`, {
        method: 'POST', body: JSON.stringify({ modelKey: selectedModel.value, reasoningEffort: selectedReasoning.value }),
      })
      if (!current(scope)) return
      // Do not advance the SSE cursor: intervening events still need replay.
      applyCompaction(result.event.data, result.event.sequence)
      error.value = ''
    } catch (failure) { report(scope, failure) }
    finally { if (current(scope)) compactionRequestPending.value = false }
  }
  function fillContinueDraft() {
    if (!continueAfterCompaction.value) return false
    draft.value = t('continueConversation')
    return true
  }
  function handleEvent(event: StreamEvent, live = true) {
    if (event.sequence <= state.lastEvent) return
    const scope = currentScope
    if (!Number.isSafeInteger(event.sequence) || typeof event.kind !== 'string' || !event.data || typeof event.data !== 'object') throw new Error('Invalid conversation event')
    const next = reduceConversationEvent(state, event)
    Object.assign(state, next)
    const reply = event.kind === 'run_finished' ? event.data.message : event.kind === 'message' ? event.data : null
    if (reply?.role === 'assistant') acknowledgedReplySequence = Math.max(acknowledgedReplySequence, reply.sequence)
    try {
      if (event.kind === 'message' && event.data?.role === 'user') {
        latestUserSequence.value = Math.max(latestUserSequence.value, event.sequence)
        maintenanceRunID = ''
      }
      if (event.kind === 'context_status') applyCompaction(event.data, event.sequence)
      if (event.kind === 'context_usage' && !event.data?.depth) applyContextUsage(event.data, event.sequence)
      if (event.kind === 'context_notice' && !event.data?.depth) applyContextUsage(event.data?.contextUsage, event.sequence)
      if (event.kind === 'context_notice' && !event.data?.depth) applyCompaction(event.data?.context, event.sequence, false)
      if (event.kind === 'run_finished' && event.data?.runId === compaction.value?.runId && compaction.value?.phase === 'compacting') {
        const interrupted = ['interrupted', 'canceled', 'cancelled'].includes(event.data?.status)
        applyCompaction({ ...compaction.value, phase: interrupted ? 'interrupted' : 'failed',
          error: event.data?.message?.content || event.data?.reason || t(interrupted ? 'contextInterrupted' : 'contextUnavailable') }, event.sequence)
      }
      if (['session_title', 'session_renamed', 'message', 'run_finished'].includes(event.kind) || event.kind.startsWith('input_')) {
        const liveSession = selected.value
        if (liveSession) sessions.value = sessions.value.map(item => item.id === liveSession.id
          ? { ...item, title: liveSession.title, titleThroughSequence: liveSession.titleThroughSequence, executing: liveSession.executing, pendingReply: liveSession.pendingReply,
            latestReplySequence: liveSession.latestReplySequence, latestRunStatus: liveSession.latestRunStatus,
            pendingInputCount: liveSession.pendingInputCount, inputQueuePaused: liveSession.inputQueuePaused } : item)
      }
      if (live && (event.kind === 'run_finished' || event.kind === 'context_status' && event.data?.manual && event.data?.phase !== 'compacting')) void refreshContextUsage()
    } catch (failure) { scope?.sync?.diagnostic('event side effect failed', failure) }
  }
  let followsLatest = () => false
  function setFollowLatest(reader: () => boolean) {
    followsLatest = reader
    return () => { if (followsLatest === reader) followsLatest = () => false }
  }
  function applySnapshot(scope: Scope, snapshot: ConversationSnapshot, preferLatest = false) {
    if (!ownsScope(scope) || snapshot.throughSequence < state.lastEvent) return
    if (openingSessionId.value === scope.id) {
      if (acceptResolvedSession?.(snapshot.session) === false) {
        clearSession(false)
        return
      }
      adoptSession(snapshot.session)
    }
    // Routing can start from a workspace list captured before the first send.
    // Restore the saved choice once, unless the user has since edited it.
    // Locally created first-send scopes keep their not-yet-persisted choice.
    const restore = scope.initialSelectionVersion === selectionVersion
    delete scope.initialSelectionVersion
    const saved = mergeSessionMetadata(snapshot.session, selected.value)
    if (restore) restoreSelection(saved)
    const choice = restore || (saved.modelOverrideRevision || 0) > (selected.value?.modelOverrideRevision || 0) ? saved : selected.value
    const old = state
    const updated = { ...saved, readSequence: Math.max(snapshot.session.readSequence || 0, selected.value?.readSequence || 0),
      manualModelKey: choice?.manualModelKey, manualReasoningEffort: choice?.manualReasoningEffort, processingTier: choice?.processingTier }
    const rollback = (snapshot.revertedSequence || 0) > old.lastEvent
    const next = restoreConversationSnapshot(old, snapshot, updated, preferLatest && followsLatest())
    // In-flight indexes/bodies belong to the view they started from. Reload
    // indexes after replacement, including runs whose IDs have not changed.
    indexedRuns.clear(); modelOutputRequests.clear(); mainOutputRequests.clear()
    modelOutputLoading.value = {}; modelOutputFailure.value = {}
    if (rollback) {
      olderActivity.value = []; hasOlderActivity.value = false
      compaction.value = null; contextUsage.value = null; maintenanceRunID = ''
    }
    // Publish the snapshot now; auxiliary HTTP reads must not contend with
    // the event stream before it verifies this snapshot's cursor.
    scope.pendingAuxiliary = {}
    contextUsageRequest++
    Object.assign(state, next)
    openingRuns.value = snapshot.openingRuns || []
    // The synchronous history watcher must anchor against the restored rows.
    viewRevision.value++
    snapshotReady.value = true
    acknowledgedReplySequence = snapshot.session.latestReplySequence || 0
    latestUserSequence.value = next.activeRunSequence
    recentOldestEvent = snapshot.eventsBefore || snapshot.events[0]?.sequence || 0
    recentHasOlderActivity = snapshot.hasOlderEvents
    if (!olderActivity.value.length) { olderActivityCursor = recentOldestEvent; hasOlderActivity.value = recentHasOlderActivity }
    for (const event of snapshot.events) {
      if (event.kind === 'context_status') applyCompaction(event.data, event.sequence)
      if (event.kind === 'context_usage' && !event.data.depth) applyContextUsage(event.data, event.sequence)
    }
  }
  function connectStream(scope: Scope) {
    if (scope.sync) return scope.sync.start()
    const sync = scope.sync = createConversationSync({
      client, sessionId: scope.id, scope: scope.generation, signal: scope.controller.signal,
      snapshotLimit: 20, seedOpening: true,
      cursor: () => state.lastEvent, replySequence: () => acknowledgedReplySequence,
      inputQueue: () => ({ count: state.queuedInputs.length, paused: state.inputQueuePaused }),
      applyEvent: (event, live) => { if (current(scope)) handleEvent(event, live) },
      applySnapshot: (snapshot, preferLatest) => applySnapshot(scope, snapshot, preferLatest),
      applySessionAction: action => { if (current(scope)) sessionAction.value = action },
      applyCheckpoint: point => {
        if (!current(scope) || !selected.value) return
        const previous = selected.value
        const saved = mergeSessionMetadata(point.session, previous)
        const choice = (saved.modelOverrideRevision || 0) > (previous.modelOverrideRevision || 0) ? saved : previous
        const verified = { ...saved, readSequence: Math.max(point.session.readSequence || 0, previous.readSequence || 0),
          manualModelKey: choice.manualModelKey, manualReasoningEffort: choice.manualReasoningEffort, processingTier: choice.processingTier }
        if (state.activeRunSequence > point.throughSequence) {
          verified.executing = previous.executing
          verified.pendingReply = previous.pendingReply
          verified.latestRunStatus = previous.latestRunStatus
        }
        const queue = inputQueue.value
        verified.inputQueuePaused = queue.paused; verified.pendingInputCount = queue.items.length
        selected.value = verified
        // A conversation checkpoint does not include list-only activity.
        sessions.value = sessions.value.map(item => item.id === scope.id
          ? { ...verified, waitingForBackground: item.waitingForBackground, branchGroup: item.branchGroup }
          : item)
      },
      status: status => {
        if (!ownsScope(scope)) return
        synchronization.value = status
        const pending = scope.pendingAuxiliary
        if (!pending || !current(scope) || !['ready', 'stopped'].includes(status.phase)) return
        scope.pendingAuxiliary = undefined
        void loadAuxiliary(scope)
        if (!pending.usageRequested) void refreshContextUsage()
      },
      diagnostics: value => { if (ownsScope(scope)) syncDiagnostics.value = value },
    })
    const { signal } = scope.controller
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void sync.foreground(() => followsLatest() && !state.hasNewer)
    }, { signal })
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => sync.reconnect('online'), { signal })
      window.addEventListener('vista:ios-resume', () => sync.reconnect('conversation reopened'), { signal })
    }
    return sync.start()
  }
  function resynchronize() { currentScope?.sync?.reconnect('manual recovery', true) }
  function renderFailure(failure: unknown) { currentScope?.sync?.diagnostic('render failed', failure) }

  watch(draft, value => {
    draftRevision++
    if (restoringDraft) return
    if (persisted) { stageDraft(); return }
    const key = selected.value ? draftPrefix + selected.value.id : welcomeKey
    try {
      if (value) localStorage.setItem(key, value)
      else localStorage.removeItem(key)
    } catch { /* Keep the draft when storage is unavailable. */ }
  }, { flush: 'sync' })
  watch(quotedReply, quote => {
    draftRevision++
    if (restoringDraft || !selected.value) return
    if (persisted) { stageDraft(); return }
    try {
      const key = quotePrefix + selected.value.id
      if (quote) localStorage.setItem(key, JSON.stringify(quote))
      else localStorage.removeItem(key)
    } catch { /* Keep the quote when storage is unavailable. */ }
  }, { flush: 'sync' })
  watch(attachedImages, files => {
    for (const url of attachedPreviewURLs.value) URL.revokeObjectURL(url)
    attachedPreviewURLs.value = files.map(file => file.size > 0 && previewImage(file.type, file.size) ? URL.createObjectURL(file) : '')
    stageDraft()
  }, { flush: 'sync' })
  watch(sessions, list => {
    if (!selected.value) return
    const updated = list.find(item => item.id === selected.value?.id)
    // The workspace list contains open summaries only. Its owner verifies
    // omission (closing versus deletion) before clearing the selected view.
    if (updated) selected.value = mergeSessionMetadata(updated, selected.value)
  }, { flush: 'sync' })
  watch(() => selected.value?.open, (open, previous) => {
    if (open && previous === false && synchronization.value.phase === 'stopped') currentScope?.sync?.reconnect('conversation reopened', true)
  }, { flush: 'sync' })
  watch([selectedModel, () => selected.value?.modelOverrideRevision], ([model, revision], [previous, priorRevision]) => {
    // Catalog and saved model choices can arrive independently.
    if (selected.value && (!previous || revision !== priorRevision)) restoreSelection(selected.value)
    else if (model !== previous) selectedProcessingTier.value = ''
  }, { flush: 'sync' })

  // Retain indexes independently of the trace and the active viewport.
  watch(() => [...new Set([...messages.value.filter(message => !message.contextSummary).map(message => message.runId), ...(state.hasNewer ? [] : [activeRunID.value])])].filter(Boolean), runs => {
    const scope = currentScope
    if (!scope || !current(scope)) return
    const retained = new Set(runs)
    for (const run of indexedRuns.keys()) if (!retained.has(run)) indexedRuns.delete(run)
    Object.assign(state, pruneConversationWindow(state))
    const keys = new Set([...messages.value.map(message => message.id), ...state.mainOutputs.map(mainOutputKey)])
    for (const key of modelOutputRequests.keys()) if (!keys.has(key)) modelOutputRequests.delete(key)
    for (const key of mainOutputRequests.keys()) if (!keys.has(key)) mainOutputRequests.delete(key)
    modelOutputLoading.value = Object.fromEntries(Object.entries(modelOutputLoading.value).filter(([key]) => keys.has(key)))
    modelOutputFailure.value = Object.fromEntries(Object.entries(modelOutputFailure.value).filter(([key]) => keys.has(key)))
  })
  function loadMainOutputIndex(scope: Scope, runId: string): Promise<boolean> {
    if (!hasVisibleRun(runId)) return Promise.resolve(false)
    if (openingRuns.value.some(run => run.runId === runId)) return Promise.resolve(true)
    const pending = indexedRuns.get(runId)
    if (pending) return pending.request
    const token = { request: Promise.resolve(false) }
    indexedRuns.set(runId, token)
    const retained = () => current(scope) && indexedRuns.get(runId) === token && hasVisibleRun(runId)
    token.request = Promise.resolve().then(async () => {
      let before = 0
      const outputs: MainOutput[] = []
      try {
        do {
          const page = await request<MainOutput[]>(scope, `/sessions/${encodeURIComponent(scope.id)}/runs/${encodeURIComponent(runId)}/main-outputs${before ? `?before=${before}` : ''}`)
          if (!retained()) return false
          outputs.push(...page)
          if (page.length < 100) break
          const next = page[0]?.sequence
          if (!next || before && next >= before) throw new Error('Main output index did not advance')
          before = next
        } while (retained())
        if (!retained()) return false
        state.mainOutputs = pruneConversationWindow({ ...state, mainOutputs: mergeMainOutputs(state.mainOutputs, outputs) }).mainOutputs
        return true
      } catch {
        // These indexes are optional for the visible snapshot. An explicit
        // navigation handles failure without making background retries noisy.
        if (retained()) indexedRuns.delete(runId)
        return false
      }
    })
    return token.request
  }
  async function readOutputIndexes(runs: string[]) {
    const scope = currentScope
    if (!scope || !current(scope)) return false
    const reads = await Promise.all([...new Set(runs)].filter(Boolean).map(runId => loadMainOutputIndex(scope, runId)))
    return current(scope) && reads.every(Boolean)
  }

  function clearSession(loadDraft = true) {
    if (persisted) restoringDraft = true
    cancelEditMessage()
    rollbackFailure.value = undefined
    if (!selected.value) welcomeImages = [...attachedImages.value]
    else localReasoning.value = undefined
    firstSendController?.abort()
    firstSendController = null
    currentScope?.controller.abort()
    currentScope = null
    openingSessionId.value = ''
    sessionAction.value = null
    synchronization.value = { phase: 'ready' }
    syncDiagnostics.value = null
    snapshotReady.value = false
    openingRuns.value = []
    acknowledgedReplySequence = 0
    readingSequence = 0
    generation++
    if (busyOwner) { busyOwner = null; busy.value = false }
    attachedImages.value = [...welcomeImages]
    restoringDraft = true
    Object.assign(state, createConversationState())
    quotedReply.value = null
    modelOutputLoading.value = {}
    modelOutputFailure.value = {}
    modelOutputRequests.clear()
    mainOutputRequests.clear()
    indexedRuns.clear()
    draft.value = readWelcomeDraft()
    restoringDraft = false
    selectedProcessingTier.value = ''
    pendingBusy.value = {}
    compaction.value = null
    contextUsage.value = null
    contextUsageRequest++
    compactionRequestPending.value = false
    maintenanceRunID = ''
    latestUserSequence.value = 0
    olderActivity.value = []
    hasOlderActivity.value = false
    activityPaging.value = false
    paging.value = false
    recentOldestEvent = olderActivityCursor = 0
    recentHasOlderActivity = false
    if (loadDraft) selectDraft()
  }
  onScopeDispose(() => {
    sendLifetime.abort()
    persisted?.dispose()
    clearSession(false)
    for (const url of attachedPreviewURLs.value) URL.revokeObjectURL(url)
    attachedPreviewURLs.value = []
    analysisImageDrafts.clear()
  })

  function restoreSelection(session: Session) {
    const saved = session.manualModelKey || session.modelKey
    localReasoning.value = saved && session.manualReasoningEffort ? { modelKey: saved, effort: session.manualReasoningEffort } : undefined
    selectedProcessingTier.value = chosenModel(session.modelOverrideKey || '') === saved ? session.processingTier || '' : ''
  }
  function adoptSession(session: Session) {
    if (persisted) restoringDraft = true
    selected.value = session
    openingSessionId.value = ''
    attachedImages.value = analysisImageDrafts.get(session.id) || []
    analysisImageDrafts.delete(session.id)
    draft.value = readDraft(session.id)
    quotedReply.value = readQuotedReply(session.id, workspaceId)
    restoringDraft = false
    selectDraft()
    restoreSelection(session)
  }
  async function selectSession(target: Session | string) {
    const id = typeof target === 'string' ? target : target.id
    if (openingSessionId.value === id) return
    const session = typeof target === 'string' ? null : mergeSessionMetadata(target, selected.value)
    clearSession(false)
    const scope: Scope = { id, generation, controller: new AbortController(), initialSelectionVersion: selectionVersion }
    currentScope = scope
    // A direct URL has only an ID. The same snapshot that supplies the
    // history establishes the session; no guessed editable state is exposed.
    if (session) adoptSession(session)
    else openingSessionId.value = id
    await connectStream(scope)
  }
  async function loadAuxiliary(scope: Scope) {
    const view = viewRevision.value
    const load = async <T>(path: string, apply: (value: T) => void) => {
      try { const value = await request<T>(scope, `/sessions/${scope.id}/${path}`); if (current(scope) && view === viewRevision.value) apply(value) }
      catch (failure) { scope.sync?.diagnostic(`auxiliary ${path} failed`, failure) }
    }
    await Promise.all([
      load<CompactionStatus | null>('context', value => { if (value) applyCompaction(value, value.sequence || 0) }),
      refreshConversation(),
    ])
  }

  async function refreshConversation() {
    const scope = currentScope
    if (!scope || !current(scope)) return
    const jobsBefore = new Map(state.jobs.map(job => [job.id, job]))
    const artifactsBefore = new Map(state.artifacts.map(artifact => [artifact.id, artifact]))
    const view = viewRevision.value
    try {
      const [sessionJobs, sessionArtifacts] = await Promise.all([
        request<Job[]>(scope, `/sessions/${scope.id}/jobs`),
        request<Artifact[]>(scope, `/sessions/${scope.id}/artifacts`),
      ])
      if (!current(scope) || view !== viewRevision.value) return
      // Preserve entries changed by SSE while still loading unrelated history.
      state.jobs = mergeOutputSnapshot(sessionJobs, state.jobs, jobsBefore)
        .sort((a, b) => Number(jobActive(b)) - Number(jobActive(a))).slice(0, 200)
      state.artifacts = mergeOutputSnapshot(sessionArtifacts, state.artifacts, artifactsBefore).slice(0, 200)
    } catch (failure) { if (view === viewRevision.value) report(scope, failure) }
  }
  async function loadOlderActivity() {
    const scope = currentScope
    if (!scope || !current(scope) || !hasOlderActivity.value || activityPaging.value || olderActivityCursor <= 0) return
    activityPaging.value = true
    try {
      const page = await request<StreamEvent[]>(scope, `/sessions/${scope.id}/event-page?before=${olderActivityCursor}`)
      if (!current(scope)) return
      olderActivityCursor = page[0]?.sequence || olderActivityCursor
      olderActivity.value = page.filter(event => ['tool', 'run_finished'].includes(event.kind))
      hasOlderActivity.value = page.length === 100
    } catch (failure) { report(scope, failure) }
    finally { if (current(scope)) activityPaging.value = false }
  }
  function showRecentActivity() {
    if (activityPaging.value) return
    olderActivity.value = []
    olderActivityCursor = recentOldestEvent
    hasOlderActivity.value = recentHasOlderActivity
  }
  async function loadOlder() {
    const scope = currentScope
    const first = state.messages[0]
    if (!scope || !current(scope) || !first || paging.value) return false
    const view = viewRevision.value
    const token = ++windowRequest
    paging.value = true
    try {
      const page = await request<Message[]>(scope, `/sessions/${scope.id}/messages?before=${first.sequence}`)
      if (!current(scope) || view !== viewRevision.value || token !== windowRequest) return false
      const next = [...page, ...state.messages]
      state.messages = [...new Map(next.map(message => [message.id, message])).values()].sort((a, b) => a.sequence - b.sequence)
      state.hasOlder = page.length === 100
      return true
    } catch (failure) { report(scope, failure); return false }
    finally { if (current(scope) && token === windowRequest) paging.value = false }
  }
  async function loadNewer(): Promise<boolean> {
    const scope = currentScope
    const last = state.messages.at(-1)
    if (!scope || !current(scope) || !last || !state.hasNewer || paging.value) return false
    const view = viewRevision.value
    const token = ++windowRequest
    paging.value = true
    try {
      const page = await request<Message[]>(scope, `/sessions/${scope.id}/messages?after=${last.sequence}`)
      if (!current(scope) || view !== viewRevision.value || token !== windowRequest) return false
      const next = [...state.messages, ...page]
      state.messages = [...new Map(next.map(message => [message.id, message])).values()].sort((a, b) => a.sequence - b.sequence)
      state.hasNewer = page.length === 100 || (state.messages.at(-1)?.sequence || 0) < state.latestMessageSequence
      return true
    } catch (failure) { report(scope, failure); return false }
    finally { if (current(scope) && token === windowRequest) paging.value = false }
  }
  async function loadAround(sequence: number, limit = 10): Promise<boolean> {
    const scope = currentScope
    if (!scope || !current(scope) || !Number.isSafeInteger(sequence) || sequence <= 0) return false
    const view = viewRevision.value
    const token = ++windowRequest
    paging.value = true
    try {
      const window = await request<ConversationMessageWindow>(scope, `/sessions/${scope.id}/message-window?around=${sequence}&limit=${limit}`)
      if (!current(scope) || view !== viewRevision.value || token !== windowRequest) return false
      Object.assign(state, replaceConversationWindow(state, window))
      indexedRuns.clear(); modelOutputRequests.clear(); mainOutputRequests.clear()
      modelOutputLoading.value = {}; modelOutputFailure.value = {}
      return true
    } catch (failure) { report(scope, failure); return false }
    finally { if (current(scope) && token === windowRequest) paging.value = false }
  }
  async function loadLatest() {
    const scope = currentScope
    if (!scope || !current(scope)) return false
    const view = viewRevision.value
    const token = ++windowRequest
    paging.value = true
    try {
      const page = await request<Message[]>(scope, `/sessions/${scope.id}/messages`)
      if (!current(scope) || view !== viewRevision.value || token !== windowRequest) return false
      let window = page
      let last = window.at(-1)?.sequence || 0
      // Reading an older retained window stops appending new SSE messages.
      // Catch up to its observed watermark before declaring this the tail.
      while (last < state.latestMessageSequence) {
        const received = state.messages.filter(message => message.sequence > last)
        const newer = received.length && received.at(-1)!.sequence >= state.latestMessageSequence ? received
          : await request<Message[]>(scope, `/sessions/${scope.id}/messages?after=${last}`)
        if (!current(scope) || view !== viewRevision.value || token !== windowRequest) return false
        const next = newer.at(-1)?.sequence || 0
        if (next <= last) throw new Error('Latest message page did not advance')
        window = [...window, ...newer]
        last = next
      }
      const disjoint = page.length === 100 && state.messages.length > 0 && window.length > 0
        && state.messages.at(-1)!.sequence < window[0]!.sequence
      if (disjoint) {
        Object.assign(state, replaceConversationWindow(state, { messages: window, hasOlder: true, hasNewer: false }))
        indexedRuns.clear(); modelOutputRequests.clear(); mainOutputRequests.clear()
        modelOutputLoading.value = {}; modelOutputFailure.value = {}
      } else {
        const retained = new Map(state.messages.map(message => [message.id, message]))
        for (const message of window) retained.set(message.id, message)
        state.messages = [...retained.values()].sort((a, b) => a.sequence - b.sequence)
        state.hasOlder &&= page.length === 100
        state.hasNewer = false
      }
      return true
    } catch (failure) { report(scope, failure); return false }
    finally { if (current(scope) && token === windowRequest) paging.value = false }
  }

  function hasVisibleRun(runId: string) { return !!runId && (messages.value.some(message => message.runId === runId) || !state.hasNewer && activeRunID.value === runId) }
  const traceSegments = computed(() => replyTraceSegments(messages.value, agentWorking.value ? activeRunID.value : '', state.hasNewer))
  const trailingTrace = computed(() => {
    const runId = activeRunID.value, active = agentWorking.value
    if (!runId || state.hasNewer) return
    // Keep the latest unanchored run visible if it ends without a reply.
    if (!active && (selected.value?.executing || !processEvents.value.some(event => event.data?.runId === runId
      && event.kind === 'run_finished' && !event.data.message && event.sequence > state.latestMessageSequence))) return
    return trailingTraceSegment(traceSegments.value, runId, processEvents.value, active,
      state.runClock?.id === runId ? state.runClock.startedAt : '')
  })
  function traceSegment(message: Message) { return traceSegments.value.get(message.id)! }
  function runActivityAnchor(message: Message) {
    return traceSegment(message)?.anchorId === message.id
  }
  function firstRunSequence(runId: string) { return messages.value.find(message => message.runId === runId)?.sequence || 0 }
  function resultsForMessage(message: Message) { return messageResults(message, modelResults.value) }
  function resultsForRun(runId: string) { return runResults(runId, messages.value, modelResults.value) }
  function runStartedAt(runId: string) { return messages.value.find(message => message.runId === runId && message.role === 'user')?.createdAt || '' }
  function runReplyTurns(runId: string) {
    return messages.value.filter(message => message.runId === runId && message.role === 'assistant' && message.outputTurn)
      .map(message => message.outputTurn!)
  }
  function resultsForTrace(segment: ReplyTraceSegment) {
    return resultsForRun(segment.runId).filter(result => result.sequence > segment.after && (!segment.through || result.sequence <= segment.through))
  }
  function liveDrafts(message: Message) {
    if (message.runId !== activeRunID.value || !agentWorking.value) return []
    return modelDrafts.value.filter(item => {
      if (item.runId !== message.runId || item.depth || item.finished) return false
      // A later user input must not move an earlier response underneath it.
      let anchor: Message | undefined
      for (let index = messages.value.length - 1; index >= 0; index--) {
        const candidate = messages.value[index]
        if (candidate.runId === item.runId && candidate.sequence < item.sequence) { anchor = candidate; break }
      }
      return anchor?.id === message.id
    })
  }
  async function fullMessageText(message: Message) {
    if (!message.outputTurn || !message.outputBytes) return message.content
    if (new TextEncoder().encode(message.content).length === message.outputBytes) return message.content
    const text = messages.value.find(item => item.id === message.id)?.content ?? message.content
    if (new TextEncoder().encode(text).length === message.outputBytes) return text
    const streamed = state.mainOutputs.find(output => output.runId === message.runId && output.turn === message.outputTurn)
    if (streamed?.loaded && streamed.bytes === message.outputBytes) return mainOutputText(streamed)
    const output = await loadFullModelOutput(message)
    releaseDisplayOutput({ ...message, displayKey: message.id, displaySequence: message.sequence })
    return output.content
  }

  async function fullReplyBodies(message: Message) {
    const scope = currentScope
    if (!scope || !current(scope)) throw new Error('Reply is no longer visible')
    const view = viewRevision.value
    const read = <T>(path: string) => request<T>(scope, path)
    const result = await readReplyCopy(read, scope.id, message, messages.value, state.hasOlder, (runId, turn) => {
      const record = state.mainOutputs.find(item => item.runId === runId && item.turn === turn && item.complete && item.loaded)
      return record ? mainOutputText(record) : undefined
    })
    if (!current(scope) || view !== viewRevision.value) throw new Error('Reply history changed during copy')
    return result
  }

  async function draftFiles(scope: Scope, images: ImageRef[]) {
    const files: File[] = []
    for (const [index, image] of images.entries()) {
      if (!current(scope)) break
      if (image.messageText) continue
      const blob = previewImage(image.mediaType, image.bytes ?? 0)
        ? await client.image(`/sessions/${encodeURIComponent(scope.id)}/resources/${encodeURIComponent(image.hash)}`, scope.controller.signal)
        : new Blob()
      const file = new File([blob], image.name || `image-${index + 1}`, { type: image.mediaType })
      persisted?.sessionFile(scope.id, file, image)
      files.push(file)
    }
    return files
  }
  function cancelEditMessage() {
    if (!editingMessage.value) return
    // Leaving a submitted edit releases its editor, not its attachment transfer.
    if (upload.value && pendingSends.get(draftKey())?.uploadKey !== uploadKey.value) void cancelAttachment()
    if (editBackup) {
      draft.value = editBackup.draft
      quotedReply.value = editBackup.quote
      attachedImages.value = editBackup.images
    }
    editingMessage.value = null
    editingHistory.value = undefined
    editBackup = null
  }
  async function beginEditMessage(message: Message) {
    const scope = currentScope
    if (!scope || !current(scope) || !selected.value?.open || message.role !== 'user' || busy.value || pendingSends.has(scope.id)) return false
    const owner = startBusy()
    try {
      const result = await request<MessageDraft>(scope, `/sessions/${scope.id}/messages/${message.id}/draft`)
      if (!current(scope)) return false
      const files = await draftFiles(scope, result.images)
      if (!current(scope)) return false
      editBackup ||= { draft: draft.value, quote: quotedReply.value, images: [...attachedImages.value] }
      editingMessage.value = result.message
      editingHistory.value = { branching: result.branching, throughSequence: result.throughSequence }
      draft.value = result.message.content
      quotedReply.value = null
      attachedImages.value = files
      error.value = ''
      return true
    } catch (failure) { report(scope, failure); return false }
    finally { endBusy(scope, owner) }
  }
  async function reloadAfterRollback(clearEdit = true) {
    const session = selected.value
    if (!session) return
    const saved = { draft: draft.value, quote: quotedReply.value, images: [...attachedImages.value], edit: editingMessage.value, history: editingHistory.value, backup: editBackup }
    const nextGeneration = generation + 1
    await selectSession(session)
    if (selected.value?.id !== session.id || generation !== nextGeneration) return
    draft.value = saved.draft
    quotedReply.value = saved.quote
    attachedImages.value = saved.images
    if (!clearEdit) { editingMessage.value = saved.edit; editingHistory.value = saved.history; editBackup = saved.backup }
  }
  async function previewWithdrawal(message: Message): Promise<MessageDraft | undefined> {
    const scope = currentScope
    if (!scope || !current(scope) || !selected.value?.open || message.role !== 'user' || busy.value) return
    const owner = startBusy()
    try {
      const preview = await request<MessageDraft>(scope, `/sessions/${scope.id}/messages/${message.id}/draft`)
      if (current(scope)) {
        rollbackFailure.value = undefined
        return preview
      }
    } catch (failure) { report(scope, failure) }
    finally { endBusy(scope, owner) }
  }
  function withdrawalJobProblem(failure: unknown, preview?: MessageDraft) {
    if (!(failure instanceof VistaAPIError) || failure.status !== 409) return
    if (failure.code === 'withdrawal_jobs_changed') return t('withdrawalJobsChanged')
    if (failure.code !== 'withdrawal_job_stop_failed') return
    const id = failure.details?.jobId
    if (typeof id !== 'string' || !id) return t('withdrawalJobStopFailedUnknown')
    const command = preview?.jobsToStop?.find(job => job.id === id)?.command.trim()
    return t('withdrawalJobStopFailed', { job: command || id })
  }
  async function withdrawMessage(message: Message, preview?: MessageDraft) {
    const scope = currentScope
    if (!scope || !current(scope) || !selected.value?.open || message.role !== 'user' || busy.value || rollbackFailure.value?.reviewRequired) return false
    const owner = startBusy()
    rollbackFailure.value = undefined
    try {
      // Rollback releases ownership held only by discarded history. Recover
      // the originals first, while their download URLs remain authorized.
      let files: File[] = []
      if (message.imageCount) {
        const original = preview ?? await request<MessageDraft>(scope, `/sessions/${scope.id}/messages/${message.id}/draft`)
        if (!current(scope)) return false
        files = await draftFiles(scope, original.images)
        if (!current(scope)) return false
      }
      // Only the preview shown for confirmation can authorize stopping jobs.
      const change: HistoryChange | undefined = preview && {
        branching: preview.branching,
        throughSequence: preview.throughSequence,
        ...(preview.branching === false && preview.jobsToStop?.length ? { stopJobs: true } : {}),
      }
      const result = await request<MessageDraft>(scope, `/sessions/${scope.id}/messages/${message.id}/revert`, {
        method: 'POST', body: change && JSON.stringify(change),
      })
      if (!current(scope)) return false
      editingMessage.value = null
      editBackup = null
      if (result.session) {
        endBusy(scope, owner)
        await selectSession(result.session)
        if (selected.value?.id !== result.session.id) return false
        // The fork owns the withdrawn references, including files with a
        // local preview. Legacy inline images still need to be uploaded.
        for (const file of files) {
          const image = persisted?.sessionRef(scope.id, file)
          if (image?.referenceOnly) persisted?.sessionFile(result.session.id, file, image)
        }
        await onSessionStarted?.(result.session)
        if (selected.value?.id !== result.session.id) return false
      }
      draft.value = result.message.content
      quotedReply.value = null
      attachedImages.value = files
      if (!result.session) await reloadAfterRollback()
      return true
    } catch (failure) {
      if (!current(scope)) return false
      const problem = withdrawalJobProblem(failure, preview)
      if (problem) rollbackFailure.value = { message: problem, reviewRequired: true }
      else {
        const message = String(failure)
        rollbackFailure.value = { message }
        error.value = message
        await refresh()
      }
      return false
    } finally { endBusy(scope, owner) }
  }

  async function recallLastUserMessage(): Promise<boolean> {
    const scope = currentScope
    if (!scope || !current(scope) || !selected.value?.open || draft.value || quotedTexts.value.length || attachedImages.value.length || busy.value || recallingScope === scope) return false
    recallingScope = scope
    const revision = draftRevision
    const canRestore = () => current(scope) && draftRevision === revision && !draft.value && !quotedTexts.value.length && !attachedImages.value.length && !busy.value
    try {
      // Reading older history must not recall an older question as the latest one.
      let page = state.hasNewer ? await request<Message[]>(scope, `/sessions/${scope.id}/messages`) : state.messages
      let hasOlder = state.hasNewer ? page.length === 100 : state.hasOlder
      let before = Infinity
      while (canRestore()) {
        const message = page.filter(item => item.role === 'user').at(-1)
        if (message) {
          // Long messages keep a bounded history excerpt. Recall text only, not ordinary files.
          const text = persisted && message.imageCount
            ? (await request<MessageDraft>(scope, `/sessions/${scope.id}/messages/${message.id}/draft`)).message.content
            : message.content
          if (!text || !canRestore()) return false
          draft.value = text
          return true
        }
        if (!hasOlder || !page[0] || page[0].sequence >= before) return false
        before = page[0].sequence
        page = await request<Message[]>(scope, `/sessions/${scope.id}/messages?before=${before}`)
        hasOlder = page.length === 100
      }
    } catch (failure) { report(scope, failure) }
    finally { if (recallingScope === scope) recallingScope = null }
    return false
  }

  function chooseImages(event: Event) {
    const input = event.target as HTMLInputElement
    addImages(Array.from(input.files || []))
    input.value = ''
  }
  function addImages(files: File[]) {
    if (!files.length) return true
    const reselected = upload.value?.notice === 'uploadMismatch' ? upload.value.file : undefined
    const next = [...attachedImages.value.filter(file => file !== reselected), ...files]
    if (next.length > 32) { error.value = t('imageLimit'); return false }
    attachedImages.value = next
    error.value = ''
    return true
  }
  async function appendSharedDraft(text: string, files: File[], active: () => boolean) {
    const key = draftKey()
    if (!persisted || !active() || editingMessage.value || busy.value) return false
    if (loadedDraftKey !== key) selectDraft()
    await draftLoad
    if (!active() || loadedDraftKey !== key || draftKey() !== key || editingMessage.value || busy.value) return false
    if (persisted.phase.value !== 'idle') return false
    const nextText = text ? [draft.value, text].filter(Boolean).join('\n\n') : draft.value
    if (!addImages(files)) return false
    draft.value = nextText
    return true
  }
  function addLocalAttachments(paths: string[]) { addImages(paths.map(nativeAttachment)) }
  function pasteImages(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData?.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => !!file)
    if (!files.length) return
    event.preventDefault()
    if (persisted || canAttachImage.value) addImages(files)
    else error.value = t('imageUnsupported')
  }
  function dropImages(event: DragEvent) {
    const files = Array.from(event.dataTransfer?.files || [])
    if (!files.length) return
    if (persisted || canAttachImage.value) addImages(files)
    else error.value = t('imageUnsupported')
  }
  function removeImage(index: number) {
    if (attachedImages.value[index] === upload.value?.file) void cancelAttachment()
    else attachedImages.value = attachedImages.value.filter((_, item) => item !== index)
  }
  function quoteSelection(quote: QuotedText) {
    if (!selected.value?.open || busy.value || !quote.text.trim()) return
    const id = quotedReply.value?.nextId || 1
    quotedReply.value = { items: [...(quotedReply.value?.items || []), { ...quote, id }], nextId: id + 1 }
  }
  function removeQuote(id: number) {
    if (!busy.value && quotedReply.value) quotedReply.value = { ...quotedReply.value, items: quotedReply.value.items.filter(quote => quote.id !== id) }
  }
  function applyInputConfirmation(event: StreamEvent) {
    state.inputConfirmations = confirmInputEvent(state.inputConfirmations, event, state.lastEvent)
  }
  async function applySentMessage(scope: Scope, result: SendMessageResult) {
    if (!current(scope)) return
    if (state.hasNewer) { await selectSession(selected.value!); return }
    addMessage(result.message)
    if (result.message?.role === 'user') latestUserSequence.value = Math.max(latestUserSequence.value, result.message.sequence)
    if (result.runId && !state.finishedRuns[result.runId] && (!state.activeRunID || state.activeRunID === result.runId || (result.message?.sequence || 0) >= state.activeRunSequence)) {
      state.activeRunID = result.runId
      state.activeRunSequence = result.message?.sequence || state.activeRunSequence
      if (state.runClock?.id !== result.runId) state.runClock = { id: result.runId, startedAt: result.message?.createdAt || new Date().toISOString() }
      if (state.runProgress?.runId !== result.runId) state.runProgress = { runId: result.runId, phase: 'starting' }
      if (selected.value) selected.value = { ...selected.value, executing: true, pendingReply: undefined }
    }
    if (result.input) applyInputConfirmation(result.event)
    error.value = ''
  }
  async function send() {
    if (upload.value?.cancelling || (upload.value && !upload.value.file && !attachedImages.value.some(file => !nativeAttachmentPath(file) && !persisted?.sessionRef(draftKey(), file)))) return
    if (busy.value || manualCompacting.value || compactionRequestPending.value || (!draft.value.trim() && !attachedImages.value.length)) return
    let scope = currentScope
    let session = selected.value
    const sourceID = session?.id
    if (session && (!scope || !current(scope) || !session.open || pendingSends.has(session.id))) return
    if (!session && (!interactionPreferences.ready.value || !modelCatalog.value.models.some(model => model.key === selectedModel.value && !!model.provider))) return
    const text = draft.value
    const quote = quotedReply.value
    const { content } = formattedDraft.value
    const files = [...attachedImages.value]
    const paths = attachmentPaths(files)
    const edited = editingMessage.value
    const historyChange = editingHistory.value
    const sentInput: DraftInput = { text, quote, files }
    const modelKey = selectedModel.value
    if (!selectedModelInfo.value) { error.value = t('chooseModelBeforeSending'); return }
    const reasoningEffort = selectedReasoning.value
    const processingTier = selectedProcessingTier.value
    // Submitting also commits the displayed choice while initial loading is pending.
    if (scope) delete scope.initialSelectionVersion
    rememberSelectedModel()
    // Existing-session sends own their input through saving/uploading and the POST.
    // The view scope still owns presentation, and home still owns session creation.
    const pending = sourceID ? { uploadKey: uploadKey.value, cancelled: false } : undefined
    if (sourceID && pending) pendingSends.set(sourceID, pending)
    const canPost = () => pending ? !pending.cancelled && !sendLifetime.signal.aborted : !!scope && current(scope)
    const owner = startBusy()
    const startedGeneration = generation
    try {
      const saved = !edited && persisted ? await persisted.save(sourceID || 'home', sentInput) : undefined
      if (!session) {
        if (generation !== startedGeneration) return
        const controller = new AbortController()
        firstSendController = controller
        await interactionPreferences.flush()
        if (generation !== startedGeneration || selected.value || controller.signal.aborted) return
        const override = welcomeModelOverrideKey.value
        const created = await client.request<Session>('/sessions', { method: 'POST', body: JSON.stringify(override ? { modelOverrideKey: override } : {}), signal: controller.signal })
        if (generation !== startedGeneration || selected.value || controller.signal.aborted) return
        firstSendController = null
        session = { ...created, manualModelKey: modelKey, manualReasoningEffort: reasoningEffort, processingTier }
        sessions.value = [...sessions.value.filter(item => item.id !== session!.id), session]
        scope = { id: session.id, generation, controller: new AbortController() }
        currentScope = scope
        selected.value = session
        welcomeModelOverrideKey.value = ''
        welcomeImages = []
        if (!persisted) try {
          localStorage.removeItem(welcomeKey)
          if (draft.value) localStorage.setItem(draftPrefix + session.id, draft.value)
        } catch { /* The in-memory draft remains available. */ }
        await connectStream(scope)
        if (!persisted) await onSessionStarted?.(session)
      }
      if (!scope || !canPost()) return
      const signal = pending ? sendLifetime.signal : scope.controller.signal
      // Older drafts can hold direct-input images; the composer sends references only.
      const images: ImageRef[] = saved?.images.map(image => ({ ...image, referenceOnly: true })) || []
      for (const file of saved ? [] : files) {
        if (nativeAttachmentPath(file)) continue
        const image = persisted?.sessionRef(scope.id, file) ?? await transfers.session(pending?.uploadKey ?? scope.id, scope.id, file, signal)
        if (!canPost()) return
        persisted?.sessionFile(scope.id, file, image)
        images.push({ ...image, referenceOnly: true })
      }
      const result = await client.request<SendMessageResult>(`/sessions/${scope.id}/messages`, {
        method: 'POST', signal, body: JSON.stringify({ content, images, ...(paths.length ? { attachmentPaths: paths } : {}),
          modelKey, reasoningEffort, processingTier, ...(edited ? { replacesMessageId: edited.id, historyChange } : {}),
          ...(saved ? { draft: { key: saved.key, revision: saved.revision } } : {}) }),
      })
      if (signal.aborted) return
      if (saved) persisted?.sent(saved.key, saved.revision, sentInput)
      if (!current(scope)) {
        if (!persisted && !edited && readDraft(scope.id) === text && JSON.stringify(readQuotedReply(scope.id, workspaceId)) === JSON.stringify(quote)) try {
          localStorage.removeItem(draftPrefix + scope.id)
          localStorage.removeItem(quotePrefix + scope.id)
        } catch { /* The send already succeeded. */ }
        return
      }
      if (!saved || saved.key === 'home') {
        if (persisted) restoringDraft = true
        if (draft.value === text) draft.value = ''
        if (quotedReply.value === quote) quotedReply.value = null
        if (attachedImages.value.length === files.length && files.every((file, index) => attachedImages.value[index] === file)) attachedImages.value = []
        restoringDraft = false
      }
      if (saved?.key === 'home') {
        welcomeImages = []
        selectDraft()
        await onSessionStarted?.(session)
      }
      if (edited) {
        const backup = editBackup
        editingMessage.value = null
        editingHistory.value = undefined
        editBackup = null
        if (backup) {
          draft.value = backup.draft; quotedReply.value = backup.quote; attachedImages.value = backup.images
        }
        if (result.session) {
          endBusy(scope,owner)
          const opening = selectSession(result.session)
          const destination = currentScope
          await opening
          if (destination && current(destination)) await onSessionStarted?.(result.session)
        } else await reloadAfterRollback()
      } else await applySentMessage(scope, result)
    } catch (failure) {
      if (failure instanceof UploadInterrupted) return
      if (failure instanceof VistaAPIError && failure.status === 507) {
        if (generation === startedGeneration) error.value = t('storageFull')
        return
      }
      if (scope && edited && current(scope)) {
        const message = String(failure)
        let removed = false
        try { await request(scope, `/sessions/${scope.id}/messages/${edited.id}/draft`) }
        catch (check) { removed = check instanceof VistaAPIError && check.status === 404 }
        if (!current(scope)) return
        const nextGeneration = generation + 1
        await reloadAfterRollback(removed)
        if (generation === nextGeneration && selected.value?.id === scope.id) error.value = message
      } else if (scope) report(scope, failure)
      else if (generation === startedGeneration) error.value = String(failure)
    }
    finally {
      if (sourceID) pendingSends.delete(sourceID)
      if (scope) endBusy(scope, owner)
      else if (generation === startedGeneration && busyOwner === owner) { busyOwner = null; busy.value = false }
      if (generation === startedGeneration) firstSendController = null
    }
  }
  function submitMessage() { if (!busy.value && (persisted || !attachedImages.value.length || canAttachImage.value)) void send() }
  function canRetryFailure(failure: FailureContext) {
    return failure.kind === 'execution' && !!selected.value?.open && !selected.value.executing && !busy.value
      && !manualCompacting.value && !compactionRequestPending.value && canAnalyzeFailure.value
      && selected.value.latestRunStatus === 'failed' && failure.runId === activeRunID.value
  }
  async function retryFailure(failure: FailureContext) {
    const scope = currentScope
    if (!scope || !current(scope) || !canRetryFailure(failure)) return
    const owner = startBusy()
    try {
      // A deliberate continuation keeps durable tool history and the user's
      // unsent draft. Never withdraw/resend the original task or repeat tools.
      const result = await request<SendMessageResult>(scope, `/sessions/${scope.id}/messages`, {
        method: 'POST', body: JSON.stringify({ content: t('retryTaskPrompt'), images: [],
              modelKey: selectedModel.value, reasoningEffort: selectedReasoning.value, processingTier: selectedProcessingTier.value }),
      })
      await applySentMessage(scope, result)
    } catch (failure) { report(scope, failure) }
    finally { endBusy(scope, owner) }
  }
  async function analyzeFailure(failure: FailureContext) {
    const scope = currentScope
    const source = selected.value
    if (!scope || !source || !current(scope) || busy.value || analyzingFailure.value || !canAnalyzeFailure.value) return
    const content = failureAnalysisPrompt(t('failureAnalysisPrompt'), source, failure, messages.value, state.modelByRun[failure.runId])
    const choice = { modelKey: selectedModel.value, reasoningEffort: selectedReasoning.value, processingTier: '' }
    const sourceImages = [...attachedImages.value]
    const owner = startBusy()
    analyzingFailure.value = failure.runId
    error.value = ''
    try {
      await interactionPreferences.flush()
      if (!current(scope)) return
      const response = await request<Session>(scope, '/sessions', { method: 'POST', body: '{}' })
      if (!current(scope)) return
      const created: Session = { ...response, manualModelKey: choice.modelKey, manualReasoningEffort: choice.reasoningEffort, processingTier: choice.processingTier }
      sessions.value = [...sessions.value.filter(item => item.id !== created.id), created]
      try { localStorage.setItem(draftPrefix + created.id, content) } catch { /* Keep the in-memory retry below. */ }
      let deliveryFailure: unknown
      try {
        // Send before navigating. The destination's normal snapshot/stream
        // recovers the reply even if it arrives before that view opens.
        await request<SendMessageResult>(scope, `/sessions/${created.id}/messages`, {
          method: 'POST', body: JSON.stringify({ content, images: [], ...choice }),
        })
        try { localStorage.removeItem(draftPrefix + created.id) } catch { /* A sent message is still durable. */ }
      } catch (cause) { deliveryFailure = cause }
      if (!current(scope)) return
      endBusy(scope, owner)
      if (sourceImages.length) analysisImageDrafts.set(source.id, sourceImages)
      const destinationSelectionVersion = selectionVersion
      await onSessionStarted?.(created)
      // The workspace route normally selects it; standalone callers need the
      // same state transition without opening a second stream for that route.
      if (current(scope)) await selectSession(created)
      if (selected.value?.id === created.id && deliveryFailure) {
        // A rejected first message has not saved this local retry choice.
        if (selectionVersion === destinationSelectionVersion) {
          restoreSelection(created)
          selected.value = { ...selected.value, processingTier: created.processingTier,
            manualModelKey: created.manualModelKey, manualReasoningEffort: created.manualReasoningEffort }
        }
        draft.value = content
        error.value = String(deliveryFailure)
      }
    } catch (cause) { report(scope, cause) }
    finally { endBusy(scope, owner); analyzingFailure.value = '' }
  }
  async function submitQuestion(runId: string, answers: QuestionAnswer[], callId?: string): Promise<boolean> {
    const scope = currentScope
    const session = selected.value
    const pending = session?.pendingReply
    if (!scope || !current(scope) || !session?.open || session.executing || busy.value || pending?.kind !== 'question' || pending.runId !== runId || pending.callId !== callId) return false
    if (!pending.questions?.length || !answers.length) return false
    const identified = pending.questions.some(question => !!question.id)
    if (identified ? answers.some(answer => !answer.questionId || !pending.questions.some(question => question.id === answer.questionId))
      : answers.length !== pending.questions.length) return false
    delete scope.initialSelectionVersion
    const owner = startBusy()
    rememberSelectedModel()
    try {
      const result = await request<SendMessageResult>(scope, `/sessions/${scope.id}/messages`, {
        method: 'POST', body: JSON.stringify({
          questionReply: { runId, ...(callId ? { callId } : {}), answers },
          modelKey: selectedModel.value, reasoningEffort: selectedReasoning.value, processingTier: selectedProcessingTier.value,
        }),
      })
      if (!current(scope)) return false
      if (selected.value?.pendingReply?.runId === runId && selected.value.pendingReply.callId === callId) selected.value = { ...selected.value, pendingReply: undefined }
      await applySentMessage(scope, result)
      return true
    } catch (failure) { report(scope, failure); return false }
    finally { endBusy(scope, owner) }
  }
  async function decideSessionAction(requestId: string, sessionIds: string[]) {
    const scope = currentScope
    if (!scope || !current(scope) || !selected.value?.open || busy.value || sessionAction.value?.requestId !== requestId) return
    const owner = startBusy()
    try {
      await request(scope, `/sessions/${scope.id}/session-action/${encodeURIComponent(requestId)}`, { method: 'POST', body: JSON.stringify({ sessionIds }) })
      if (current(scope) && sessionAction.value?.requestId === requestId) sessionAction.value = null
    } catch (failure) {
      if (current(scope) && failure instanceof VistaAPIError && failure.status === 409) {
        if (sessionAction.value?.requestId === requestId) sessionAction.value = null
      } else report(scope, failure)
    } finally { endBusy(scope, owner) }
  }
  function cancelPendingSends(ids: readonly string[]) {
    // A stop can overtake draft preparation. Do not start a new POST after it;
    // requests already submitted are governed by the server's stop operation.
    for (const id of ids) {
      const pending = pendingSends.get(id)
      if (pending) pending.cancelled = true
    }
  }
  async function cancelExecution() {
    const scope = currentScope
    if (!scope || !current(scope) || !selected.value?.executing || busy.value || manualCompacting.value || compactionRequestPending.value) return
    cancelPendingSends([scope.id])
    const owner = startBusy()
    try {
      await request(scope, `/sessions/${scope.id}/cancel`, { method: 'POST' })
    } catch (failure) { report(scope, failure) }
    finally { endBusy(scope, owner) }
  }
  async function mutateInput(input: QueuedInput, action: 'draft'): Promise<string | false>
  async function mutateInput(input: QueuedInput, action: 'edit' | 'delete' | 'withdraw', patch?: { content?: string }): Promise<boolean>
  async function mutateInput(input: QueuedInput, action: 'draft' | 'edit' | 'delete' | 'withdraw', patch?: { content?: string }) {
    const scope = currentScope
    if (!scope || !current(scope) || pendingBusy.value[input.id]) return false
    pendingBusy.value = { ...pendingBusy.value, [input.id]: true }
    try {
      if (action === 'draft') {
        if (!input.messageText) return input.content
        // Never put full bodies into the bounded queue projection. A late
        // response must not reopen a delivered input or replace a later edit.
        const original = inputQueue.value.items.find(item => item.id === input.id)
        if (!original) return false
        const result = await request<{ input: QueuedInput }>(scope, `/sessions/${scope.id}/inputs/${input.id}/draft`)
        if (!current(scope) || !inputQueue.value.items.includes(original) || result.input.id !== input.id) return false
        error.value = ''
        return result.input.content
      }
      const result = await request<{ input: QueuedInput; event: StreamEvent; images?: ImageRef[] }>(scope,
        `/sessions/${scope.id}/inputs/${input.id}${action === 'withdraw' ? '/withdraw' : ''}`,
        { method: action === 'edit' ? 'PATCH' : action === 'delete' ? 'DELETE' : 'POST', ...(patch ? { body: JSON.stringify(patch) } : {}) })
      if (!current(scope)) return false
      applyInputConfirmation(result.event)
      if (action === 'withdraw') {
        draft.value = [draft.value, result.input.content].filter(Boolean).join('\n\n')
        const files = await draftFiles(scope, result.images || [])
        if (!current(scope)) return false
        attachedImages.value = [...attachedImages.value, ...files]
      }
      error.value = ''
      return true
    } catch (failure) { report(scope, failure); if (current(scope)) scope.sync?.reconnect('input conflict', true); return false }
    finally { if (current(scope)) pendingBusy.value = { ...pendingBusy.value, [input.id]: false } }
  }
  async function resumeInputs() {
    const scope = currentScope
    if (!scope || !current(scope)) return
    try {
      const result = await request<{ event: StreamEvent }>(scope, `/sessions/${scope.id}/inputs/resume`, { method: 'POST', body: '{}' })
      if (current(scope)) applyInputConfirmation(result.event)
    } catch (failure) { report(scope, failure) }
  }
  function loadFullModelOutput(message: Message): Promise<OutputView> {
    const scope = currentScope
    if (!scope || !current(scope) || !message.outputTurn) return Promise.reject(new DOMException('Session changed', 'AbortError'))
    const cached = refs.modelOutput.value[message.id]
    if (cached) return Promise.resolve(cached)
    const pending = modelOutputRequests.get(message.id)
    if (pending) return pending
    modelOutputLoading.value[message.id] = true
    modelOutputFailure.value[message.id] = ''
    const loading = request<OutputView>(scope, `/sessions/${encodeURIComponent(scope.id)}/runs/${encodeURIComponent(message.runId)}/model-output?turn=${message.outputTurn}&full=1`).then(output => {
      if (!current(scope)) throw new DOMException('Session changed', 'AbortError')
      if (output.offset !== 0 || output.nextOffset !== output.availableBytes) throw new Error('Incomplete output response')
      if (modelOutputRequests.get(message.id) === loading && messages.value.some(item => item.id === message.id)) refs.modelOutput.value = { ...refs.modelOutput.value, [message.id]: output }
      return output
    }).catch(failure => {
      if (current(scope) && modelOutputRequests.get(message.id) === loading) modelOutputFailure.value[message.id] = String(failure)
      throw failure
    }).finally(() => {
      if (current(scope) && modelOutputRequests.get(message.id) === loading) {
        modelOutputLoading.value[message.id] = false
        modelOutputRequests.delete(message.id)
      }
    })
    modelOutputRequests.set(message.id, loading)
    return loading
  }
  function readModelOutput(message: Message, retry = false) {
    if (!message.outputTurn) return Promise.resolve(true)
    if (modelOutputFailure.value[message.id] && !retry) return Promise.resolve(false)
    return loadFullModelOutput(message).then(() => true, () => false)
  }

  function loadMainOutput(record: MainOutputRecord): Promise<MainOutputRecord> {
    const scope = currentScope
    if (!scope || !current(scope)) return Promise.reject(new DOMException('Session changed', 'AbortError'))
    const key = mainOutputKey(record)
    const latest = state.mainOutputs.find(output => mainOutputKey(output) === key)
    if (!latest) return Promise.reject(new DOMException('Output changed', 'AbortError'))
    if (latest.loaded) return Promise.resolve(latest)
    const pending = mainOutputRequests.get(key)
    if (pending) return pending
    modelOutputLoading.value[key] = true
    modelOutputFailure.value[key] = ''
    const snapshot = request<OutputView>(scope, `/sessions/${encodeURIComponent(scope.id)}/runs/${encodeURIComponent(record.runId)}/model-output?turn=${record.turn}&full=1`)
    const loading = snapshot.then(output => {
      if (!current(scope)) throw new DOMException('Session changed', 'AbortError')
      if (output.offset !== 0 || output.nextOffset !== output.availableBytes || !output.lastSequence) throw new Error('Incomplete output response')
      const retained = state.mainOutputs.find(item => mainOutputKey(item) === key)
      if (!retained || mainOutputRequests.get(key) !== loading) throw new DOMException('Output changed', 'AbortError')
      const hydrated = hydrateMainOutput(retained, output)
      state.mainOutputs = pruneConversationWindow({ ...state, mainOutputs: state.mainOutputs.map(item => mainOutputKey(item) === key ? hydrated : item) }).mainOutputs
      if (!hydrated.loaded) throw new Error('Incomplete output response')
      return hydrated
    }).catch(failure => {
      if (current(scope) && mainOutputRequests.get(key) === loading) modelOutputFailure.value[key] = String(failure)
      throw failure
    }).finally(() => {
      if (current(scope) && mainOutputRequests.get(key) === loading) {
        modelOutputLoading.value[key] = false
        mainOutputRequests.delete(key)
      }
    })
    mainOutputRequests.set(key, loading)
    return loading
  }
  function readDisplayOutput(message: ConversationItem, retry = false) {
    if (modelOutputFailure.value[displayOutputKey(message)] && !retry) return Promise.resolve(undefined)
    // Each consumer owns the returned strings even when another consumer
    // releases the shared source cache before history prepares its projection.
    if (!message.mainOutput) return loadFullModelOutput(message)
      .then(output => new Map([[message.displayKey, { version: displayBodyVersion({ ...message, outputBytes: output.availableBytes }), text: output.content }]]), () => undefined)
    return loadMainOutput(message.mainOutput).then(output => {
      // A streaming fragment may have become the saved reply while this read
      // was pending. Project the returned text with the current reply metadata.
      const replies = messages.value.filter(row => row.runId === message.runId && row.role === 'assistant' && row.outputTurn === message.outputTurn)
      return new Map(conversationItems(replies, [output]).map(row => [row.displayKey, { version: displayBodyVersion(row), text: row.content }]))
    }, () => undefined)
  }
  function releaseDisplayOutput(message: ConversationItem) {
    if (refs.modelOutput.value[message.id]) {
      const retained = { ...refs.modelOutput.value }
      delete retained[message.id]
      refs.modelOutput.value = retained
    }
    const key = message.mainOutput ? mainOutputKey(message.mainOutput) : ''
    state.mainOutputs = state.mainOutputs.map(output =>
      (key ? mainOutputKey(output) === key : output.runId === message.runId && output.turn === message.outputTurn)
        && output.complete && (output.content || output.deltas.length)
        ? { ...output, content: '', contentSequence: 0, deltas: [], loaded: false } : output)
  }

  return {
    editingMessage, editingHistory, beginEditMessage, cancelEditMessage, previewWithdrawal, withdrawMessage, rollbackFailure, sessionAction, decideSessionAction,
    longMessage, upload, cancelAttachment, draftPhase: persisted?.phase, refreshDraft, retryDraft, flushDrafts: () => persisted?.flush(),
    ...refs, openingRuns, displayMessages, readOutputIndexes, readDisplayOutput, releaseDisplayOutput, olderActivity, hasOlderActivity, activityPaging, paging, selectedModel, selectedModelInfo,
    selectedReasoning, reasoningChoices, canAttachImage, attachedImages, attachedPreviewURLs,
    selectedProcessingTier, processingTiers, chooseProcessingTier, modelOverrideKey, chooseModelOverride, canChooseModel, pendingModelLocked,
     pendingInputs, inputQueuePaused, pendingBusy, mutateInput, resumeInputs, compaction, compacting, compactionResult, contextUsage, canCompact, compactSession, manualCompacting, compactionRequestPending, continueAfterCompaction, fillContinueDraft,
    draft, beginDraftComposition: () => persisted?.beginComposition(), quotedTexts, quoteSelection, removeQuote, agentWorking, agentStatus, hasTaskDetails, recallLastUserMessage,
    synchronization, syncDiagnostics, snapshotReady, openingSessionId, viewRevision, resynchronize, renderFailure, setFollowLatest, inspectContextUsage,
    selectSession, clearSession, refreshConversation, loadOlderActivity, showRecentActivity, loadOlder, loadNewer, loadAround, loadLatest, markRead,
    send, submitMessage, analyzingFailure, canAnalyzeFailure, analyzeFailure, canRetryFailure, retryFailure, submitQuestion, cancelExecution, cancelPendingSends, readModelOutput, modelOutputLoading, modelOutputFailure,
    fullMessageText, fullReplyBodies, resultsForMessage, resultsForRun, resultsForTrace, traceSegment, trailingTrace, runStartedAt, runReplyTurns, runActivityAnchor, firstRunSequence, liveDrafts,
    hasVisibleRun, chooseImages, addImages, addLocalAttachments, appendSharedDraft, pasteImages, dropImages, removeImage,
  }
}
