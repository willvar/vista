<script setup lang="ts">
import GenerationCard from '../GenerationCard.vue'
import { generationCards, type GenerationCard as GenerationResult } from '../state/generationCards'
import { markdownResourceImages } from '../ui/markdown'
import { htmlReplyBody, htmlReplyResourceImages, htmlReplyText, parseHTMLReply, supportsHTMLReplyFrame } from '../ui/htmlReply'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, provide, ref, shallowRef, watch, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { Empty as VEmpty, Alert as VAlert, Button as VButton, Modal as VModal, Spin as VSpin } from '../ui'
import { IconMenu2, IconArrowBarDown, IconPencil, IconSubtask, IconListNumbers } from '@tabler/icons-vue'
import Bubble from '../ui/Bubble.vue'
import TimelineItem from '../TimelineItem.vue'
import ConversationAnchorRail from '../ConversationAnchorRail.vue'
import ConversationSender from '../ConversationSender.vue'
import ConversationResponseOptions from '../ConversationResponseOptions.vue'
import ContextCompaction from '../ContextCompaction.vue'
import ConversationExecution from '../ConversationExecution.vue'
import VistaMark from '../VistaMark.vue'
import InlineSessionTitle from '../InlineSessionTitle.vue'
import MessageBranchSwitch from '../MessageBranchSwitch.vue'
import { branchNavigators, type BranchTarget } from '../state/conversationBranches'
import { useConversationHistory } from '../composables/useConversationHistory'
import { useConversationScroll } from '../composables/useConversationScroll'
import { useReplyImageNames } from '../composables/useReplyImageNames'
import { createLiveEntryTracker, liveEntryTrackerKey, vLiveEnter } from '../composables/useLiveEntryMotion'
import '../ui/conversationMotion.css'
import RunTrace from '../RunTrace.vue'
import TraceDiagnostics from '../TraceDiagnostics.vue'
import RenderGuard from '../RenderGuard.vue'
import MessageMarkdown from '../MessageMarkdown.vue'
import { continuationFooters, conversationTimeline, type TimelineLayout, type TimelineEntry, type TraceTimelineEntry } from '../state/conversationTimeline'
import { createRunTraceView, type RunTraceViewState } from '../state/runTraceView'
import { displayOutputKey, needsFullDisplayText, needsFullMessageText, jobActive } from '@vista/client'
import type { Message, ReplyTraceSegment, ConversationAnchor, ConversationItem, ConversationBranch, MessageDraft, StreamEvent } from '@vista/client'
import MessageUsage from '../MessageUsage.vue'
import MessageActions from '../MessageActions.vue'
import FailureHelp from '../FailureHelp.vue'
import MessageImages from '../MessageImages.vue'
import MessageQuoteSelection from '../MessageQuoteSelection.vue'
import PendingInputs from '../PendingInputs.vue'
import WorkerStatus from '../WorkerStatus.vue'
import { useWorkspace } from '../composables/useWorkspace'
import { androidShare, finishAndroidShare, readAndroidShareFiles, type AndroidShare } from '../android-host-state'
import { messageModelIdentity } from '../composables/usePresentation'
import { sentMessageBody, type QuotedExcerpt, type QuoteSource } from '../state/quotedReply'

const { t } = useI18n({ useScope: 'global' })
const workspace = useWorkspace()
const { selected, sessionsReady, modelsReady, needsProvider, busy, error, workerAvailable, modelLabel, modelCatalog, localTime,
  historicalModelLabel, modelNameById, formatModelWithReasoning,
  workerMemory, mobileSessionsOpen, attentionCount, debugMode, route, displaySessionTitle } = workspace
const replyImageNames = useReplyImageNames(workspace.client, () => selected.value?.id)
const selectedWorkerMemory = computed(() => selected.value ? workerMemory(selected.value.id) : undefined)
const renamingTitle = ref(false)
watch(() => selected.value?.id, () => { renamingTitle.value = false })
const { synchronization, snapshotReady, openingSessionId, viewRevision, resynchronize, renderFailure,
  beginEditMessage, previewWithdrawal, withdrawMessage, rollbackFailure, draft, attachedImages, editingMessage,
  pendingInputs, inputQueuePaused, pendingBusy, mutateInput, resumeInputs,
  displayMessages: messages, processEvents, mainOutputs, modelOutput,
  agentWorking, agentStatus, activeRunID, jobs, artifacts, runClock,
  contextUsage, inspectContextUsage, canCompact, compactSession, compacting, compactionResult, compaction, manualCompacting, compactionRequestPending,
  modelByRun,
  hasOlder, hasNewer, anchors, lastEvent, loadOlder, loadNewer, loadAround, openingRuns, readOutputIndexes, readDisplayOutput, releaseDisplayOutput, modelOutputLoading, modelOutputFailure,
  fullMessageText, fullReplyBodies, resultsForMessage, resultsForTrace, traceSegment, trailingTrace, runReplyTurns, runActivityAnchor, firstRunSequence, setFollowLatest } = workspace.conversation
const shareBusy = ref(false)
const shareError = ref<AndroidShare>()
const sharePrompt = computed(() => !!androidShare.value && (route.name !== 'home' || shareError.value === androidShare.value))
const shareLife = new AbortController()
onUnmounted(() => shareLife.abort())
async function addSharedContent(destination: 'home' | 'current') {
  const share = androidShare.value
  if (!share || shareBusy.value || busy.value) return
  const selectedId = destination === 'current' ? selected.value?.id : undefined
  if (destination === 'current' && (!selectedId || !selected.value?.open || editingMessage.value)) return
  shareBusy.value = true
  shareError.value = undefined
  const current = () => workspace.scopeActive() && !shareLife.signal.aborted && androidShare.value === share
    && (destination === 'home' ? route.name === 'home' && !selected.value
      : route.name === 'session' && route.params.id === selectedId && selected.value?.id === selectedId && selected.value?.open === true)
  try {
    if (destination === 'home' && route.name !== 'home') await workspace.create()
    if (destination === 'current' && route.name !== 'session') await workspace.router.push(workspace.pathInWorkspace(`/sessions/${selectedId}`))
    if (!current()) throw new Error('Shared draft destination changed')
    const files = await readAndroidShareFiles(share, shareLife.signal)
    if (!await workspace.conversation.appendSharedDraft(share.text, files, current)) throw new Error('Shared draft unavailable')
    finishAndroidShare(share)
  } catch {
    if (!shareLife.signal.aborted && androidShare.value === share) shareError.value = share
  } finally { shareBusy.value = false }
}
function discardSharedContent() {
  if (!shareBusy.value && androidShare.value) finishAndroidShare(androidShare.value)
}
watch([androidShare, () => route.name, selected, busy], ([share, name, session, busy]) => {
  if (share && name === 'home' && !session && !busy && shareError.value !== share) void addSharedContent('home')
}, { immediate: true })

const branches = shallowRef<ConversationBranch[]>([])
watch(() => selected.value?.id, (id, _, cleanup) => {
  if (!branches.value.some(branch => branch.id === id)) branches.value = []
  if (!id) return
  const controller = new AbortController()
  let request = 0
  async function load() {
    const n = ++request
    try {
      const received = await workspace.client.request<ConversationBranch[]>(`/sessions/${id}/branches`, { signal: controller.signal })
      if (!controller.signal.aborted && n === request && Array.isArray(received)) branches.value = received
    } catch { /* The current conversation stays readable. */ }
  }
  // An active workspace subscription immediately delivers its current checkpoint.
  // Only start a separate read when there is no checkpoint to drive it yet.
  if (!workspace.stateSync.snapshot()) void load()
  const stop = workspace.stateSync.subscribe(['sessions'], load)
  cleanup(() => { controller.abort(); stop() })
}, { immediate: true })
const branchNavigation = computed(() => branchNavigators(branches.value))
const branchDestination = shallowRef<BranchTarget>()
const switchingBranch = ref(false)
const branchSwitchBusy = computed(() => busy.value || !!editingMessage.value || switchingBranch.value)
async function switchBranch(target: BranchTarget) {
  const origin = selected.value?.id
  const destination = branches.value.find(branch => branch.id === target.id)
  if (!origin || branchSwitchBusy.value || origin === target.id || !destination) return
  const path = workspace.workspacePath.value
  const current = () => workspace.scopeActive() && selected.value?.id === origin && workspace.workspacePath.value === path
  switchingBranch.value = true
  try {
    if (!destination.open) {
      await workspace.client.request(`/sessions/${target.id}/open`, { method: 'POST' })
      if (!current()) return
    }
    await workspace.client.request(`/sessions/${target.id}/branch-preference`, { method: 'PUT' })
    if (!current()) return
    error.value = ''
    branchDestination.value = target
    if (await workspace.router.push(workspace.pathInWorkspace(`/sessions/${target.id}`)) && branchDestination.value === target) branchDestination.value = undefined
  } catch (cause) {
    if (branchDestination.value === target) branchDestination.value = undefined
    if (current()) error.value = String(cause)
  } finally { switchingBranch.value = false }
}
watch([() => selected.value?.id, () => route.params.id], ([id, routed]) => {
  const target = branchDestination.value
  if (!target) return
  if (routed !== target.id) { branchDestination.value = undefined; return }
  if (id !== target.id) return
  branchDestination.value = undefined
  if (target.message) void locateSource(target.message, t('outputLoadFailed'), false)
})
const runningJobs = computed(() => jobs.value.filter(jobActive).length)
// An active run can show Stop, so it always supplies a sender status.
const showExecution = computed(() => agentWorking.value || compacting.value || !!compactionResult.value)
const executionClock = computed(() => manualCompacting.value || compactionRequestPending.value || compactionResult.value ? null : runClock.value)
const withdrawTarget = ref<{ message: Message; preview: MessageDraft } | null>(null)
const withdrawJobs = computed(() => withdrawTarget.value?.preview.branching === false
  ? withdrawTarget.value.preview.jobsToStop : undefined)
watch(() => selected.value?.id, () => { withdrawTarget.value = null })
async function requestWithdrawal(message: Message) {
  const preview = await previewWithdrawal(message)
  if (preview) withdrawTarget.value = { message, preview }
}
async function confirmWithdrawal() {
  const target = withdrawTarget.value
  if (target && await withdrawMessage(target.message, target.preview) && withdrawTarget.value === target) withdrawTarget.value = null
}
function runModelName(message: Message) {
  if (message.contextSummary) {
    const result = resultsForMessage(message).at(-1)
    if (!result) return ''
    const same = message.provider === result.provider && message.modelId === result.id
    return formatModelWithReasoning(historicalModelLabel({
      key: message.modelKey, provider: result.provider, id: result.id,
      modelName: result.modelName || (same ? message.modelName : undefined),
      providerName: result.providerName || (same ? message.providerName : undefined),
    }), result.reasoningEffort)
  }
  return historicalModelLabel(messageModelIdentity(message, modelByRun.value))
}
const messageList = ref<HTMLElement | null>(null)
const RunToolOutput = defineAsyncComponent(() => import('../RunToolOutput.vue'))
type ProcessDialog = typeof import('../BackgroundProcesses.vue').default
const processDialog = shallowRef<ProcessDialog>()
const processes = ref<InstanceType<ProcessDialog> | null>(null)
async function openProcesses(id?: string) {
  const session = selected.value?.id
  if (!session) return
  const revision = viewRevision.value
  const current = () => selected.value?.id === session && viewRevision.value === revision
  try {
    if (!processes.value) {
      const { default: dialog } = await import('../BackgroundProcesses.vue')
      if (!current()) return
      processDialog.value = dialog
      await nextTick()
    }
    if (current()) processes.value?.open(id)
  } catch (cause) { if (current()) renderFailure(cause) }
}
watch(() => selected.value?.id, () => { processDialog.value = undefined })
const paused = ref(false)
const requestedTraces = shallowRef(new Set<string>())
const openingIndexes = ref(true)
const browsingHistory = ref(false)
let openingRead: Promise<void> | undefined
const settledTraces = shallowRef(new Set<string>())
const traceEntries = shallowRef<Record<string, TraceTimelineEntry[]>>({})
const traceMedia = shallowRef<Record<string, StreamEvent[]>>({})
const history = useConversationHistory({
  items: messages, session: () => selected.value?.id, revision: viewRevision,
  synchronized: () => snapshotReady.value,
  paused: () => paused.value,
  output: readDisplayOutput,
  text: message => message.mainOutput ? message.content : modelOutput.value[message.id]?.content ?? message.content,
  release: releaseDisplayOutput,
  hasOlder: () => hasOlder.value,
  older: loadOlder,
  hasNewer: () => hasNewer.value,
  newer: loadNewer,
})
const availableTraces = computed(() => {
  if (history.start.value === undefined) return []
  const runs = new Set(history.candidates.value.map(message => message.runId))
  const sources: { segment: ReplyTraceSegment; message?: Message }[] = workspace.conversation.messages.value
    .filter(message => runs.has(message.runId) && runActivityAnchor(message) && (traceSegment(message).through ?? Infinity) >= history.start.value!)
    .map(message => ({ message, segment: traceSegment(message) }))
  if (trailingTrace.value) sources.push({ segment: trailingTrace.value })
  return sources
})
const diagnosticsRunId = ref('')
const diagnosticsOpen = computed({
  get: () => debugMode.value && !!diagnosticsRunId.value,
  set: open => { if (!open) diagnosticsRunId.value = '' },
})
function openDiagnostics(runId?: string) {
  if (debugMode.value && runId) diagnosticsRunId.value = runId
}
watch(() => selected.value?.id, () => { diagnosticsRunId.value = '' })
watch(debugMode, enabled => { if (!enabled) diagnosticsRunId.value = '' })
// Only mounted execution traces consume result and reply metadata. Computing
// it for every candidate makes the first message viewport scan old results.
const openingEvents = computed(() => new Map(openingRuns.value.map(run => [run.runId, run.events])))
const runsWithReplyFooter = computed(() => new Set(
  history.items.value
    .filter(message => message.role === 'assistant' && !message.progress && !!message.runId)
    .map(message => message.runId),
))
const executionDebugRun = computed(() => {
  if (!debugMode.value || !selected.value?.open || !showExecution.value) return ''
  const runId = compactionResult.value?.runId || (compacting.value ? compaction.value?.runId : '') || activeRunID.value
  return runId && !runsWithReplyFooter.value.has(runId) ? runId : ''
})
const traceSources = computed(() => availableTraces.value
  .filter(source => requestedTraces.value.has(source.segment.key) || openingEvents.value.has(source.segment.runId))
  .map(source => ({ ...source, replyTurns: runReplyTurns(source.segment.runId), modelResults: resultsForTrace(source.segment) })))
watch(() => selected.value?.id, () => {
  openingIndexes.value = true; openingRead = undefined; browsingHistory.value = false
  requestedTraces.value = new Set(); settledTraces.value = new Set(); traceEntries.value = {}; traceMedia.value = {}
}, { flush: 'sync' })
const generations = computed(() => generationCards([
  ...traceSources.value.flatMap(({ segment }) => traceMedia.value[segment.key] || []),
  ...[...openingEvents.value.values()].flat(), ...processEvents.value,
]))
const imagesInReplies = computed(() => {
  const images = new Set<string>()
  const session = selected.value?.id
  if (!session) return images
  const runs = new Set(generations.value.filter(card => card.kind === 'image' && card.status === 'succeeded').map(card => card.runId))
  if (!runs.size) return images
  const resources = new URL(workspace.client.url(`/sessions/${encodeURIComponent(session)}/resources/`), location.href)
  for (const item of history.items.value) {
    if (!runs.has(item.runId) || item.role !== 'assistant' || item.progress || item.contextSummary || item.failure ||
      history.missing.value.has(item.displayKey) || needsFullDisplayText(item)) continue
    const html = htmlReplyBody(item.content)
    const hashes = html === undefined ? markdownResourceImages(item.content, resources, location.href)
      : supportsHTMLReplyFrame() ? htmlReplyResourceImages(html, resources, location.href) : []
    for (const hash of hashes) images.add(`${item.runId}/${hash}`)
  }
  return images
})
const timeline = computed(() => history.prepared.value ? conversationTimeline(history.items.value,
  Object.fromEntries(traceSources.value.map(({ segment }) => [segment.key, traceEntries.value[segment.key] || []])),
  history.hasEarlier.value ? history.items.value[0]?.displaySequence ?? Infinity : 0, generations.value) : [])
const empty = computed(() => !messages.value.length && !timeline.value.length)
const tracesByRun = computed(() => {
  const result = new Map<string, string[]>()
  for (const { segment } of availableTraces.value) {
    const group = result.get(segment.runId) || []
    group.push(segment.key); result.set(segment.runId, group)
  }
  return result
})
function readableSavedReply(row: TimelineEntry) {
  const message = row.message
  return !!message && message.role === 'assistant' && !message.progress && !message.contextSummary &&
    !!message.content.trim() && !needsFullMessageText(message) && !history.missing.value.has(row.key)
}
function rowReady(row: TimelineEntry) {
  if (row.trace) return settledTraces.value.has(row.trace)
  return (tracesByRun.value.get(row.message?.runId || row.generation?.runId || '') || []).every(key => settledTraces.value.has(key))
}
const openingReady = ref(false)
const openingReply = computed(() => {
  const session = selected.value
  const sequence = session?.latestReplySequence || 0
  if (!sequence || sequence <= (session?.readSequence || 0) || hasNewer.value) return
  // A later user turn still takes precedence over the earlier reply.
  if (history.items.value.some(item => item.role === 'user' && item.sequence > sequence)) return
  return history.items.value.find(item => item.sequence === sequence && item.role === 'assistant' && !item.progress && !item.contextSummary)?.displayKey
})
const seededTraces = computed(() => new Set(availableTraces.value.filter(source => openingEvents.value.has(source.segment.runId)).map(source => source.segment.key)))
const scrolling = useConversationScroll({ element: messageList, rows: timeline, session: () => selected.value?.id,
  prepared: history.prepared, openingReady, readableSavedReply, rowReady, openingReply: () => openingReply.value,
  seedRow: row => !agentWorking.value && (row.trace ? seededTraces.value.has(row.trace) : openingEvents.value.has(row.message?.runId || row.generation?.runId || '')),
  missing: history.missing, paused, earlier: history.earlier, hasNewer: () => hasNewer.value, newer: history.newer, slidingWindow: () => anchors.value.length >= 2, viewportBudget: true })
const { showJumpToLatest } = scrolling
const liveEntry = createLiveEntryTracker()
provide(liveEntryTrackerKey, liveEntry)
watch(() => selected.value?.id, () => { liveEntry.reset() }, { flush: 'sync' })
watch(viewRevision, () => { if (lastEvent.value > 0 || !liveEntry.armed) liveEntry.reset() }, { flush: 'sync' })
watch([() => scrolling.presented.value, viewRevision], ([presented]) => {
  if (!presented || !selected.value) return
  liveEntry.arm(Math.max(
    lastEvent.value,
    history.items.value.at(-1)?.displaySequence ?? 0,
    timeline.value.at(-1)?.sequence ?? 0,
  ))
}, { immediate: true, flush: 'post' })
const showAnchors = computed(() => scrolling.presented.value && anchors.value.length >= 2)
const mobileAnchorsOpen = ref(false)
const selectedAnchorId = ref('')
watch(() => selected.value?.id, () => { mobileAnchorsOpen.value = false; selectedAnchorId.value = '' })
watch(scrolling.dragging, dragging => { if (dragging) selectedAnchorId.value = '' })
const activeAnchorId = computed(() => {
  const list = anchors.value
  if (!list.length) return ''
  const visibleRows = scrolling.viewport.value.map(item => scrolling.rows.value[item.index]).filter((row): row is TimelineEntry => !!row)
  if (selectedAnchorId.value && visibleRows.some(row => row.key === selectedAnchorId.value)
    && list.some(anchor => anchor.id === selectedAnchorId.value)) {
    return selectedAnchorId.value
  }
  if (scrolling.following.value && !hasNewer.value) return list.at(-1)!.id
  const visibleUser = visibleRows.find(row => row.message?.role === 'user')
  if (visibleUser?.message && list.some(anchor => anchor.id === visibleUser.message!.id)) {
    return visibleUser.message.id
  }
  const topSequence = visibleRows[0]?.sequence
  if (topSequence === undefined) return list.at(-1)!.id
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index]!.sequence <= topSequence) return list[index]!.id
  }
  return list[0]!.id
})
function anchorPreviewText(anchor: ConversationAnchor, index: number) {
  return anchor.preview || t('anchorTurnLabel', { index: index + 1 })
}
async function jumpToAnchor(anchor: ConversationAnchor) {
  mobileAnchorsOpen.value = false
  selectedAnchorId.value = anchor.id
  await locateSource({ key: anchor.id, sequence: anchor.sequence }, t('recentSentUnavailable'), false)
}
onUnmounted(setFollowLatest(() => scrolling.following.value))
function retainHistoryWindow() {
  history.retainWindow()
  openingIndexes.value = false
}
// Resolving a quote only pauses following. Read older execution details
// when the reader actually browses history or has a destination to reveal.
watch(() => scrolling.presented.value && !scrolling.following.value && !scrolling.resolvingLocation.value, browsing => {
  if (!browsing) return
  retainHistoryWindow()
  browsingHistory.value = true
})
const replyFooters = computed(() => continuationFooters(workspace.conversation.messages.value,
  agentWorking.value && !hasNewer.value ? activeRunID.value : ''))
const visibleMessages = computed(() => scrolling.layouts.value.flatMap(layout => {
  const row = scrolling.rows.value[layout.index]!
  return row.message ? [{ key: row.key, index: layout.index, message: row.message, replyParts: replyFooters.value.get(row.message.id), layout }] : []
}))
function canCopyReply(message: ConversationItem, parts?: readonly Message[]) {
  const isInteractive = (part: Message) => part.role === 'assistant' && !part.contextSummary && !part.failure && parseHTMLReply(part.content)?.interactive
  return !isInteractive(message) && !parts?.some(isInteractive)
}
function footerCopy(message: ConversationItem) {
  const assistant = message.role === 'assistant' && !message.contextSummary && !message.failure
  if (assistant && message.runId && !message.questionCallId) return () => fullReplyBodies(message).then(text => text.map(htmlReplyText).join('\n\n'))
  if (message.mainOutput || needsFullMessageText(message)) return () => fullMessageText(message).then(text => assistant ? htmlReplyText(text) : text)
  if (assistant && htmlReplyBody(message.content) !== undefined) return async () => htmlReplyText(message.content)
}
function messageSeekPreview(message: ConversationItem) {
  const preview = message.role === 'user' ? sentMessageBody(message.content) : message.content
  const text = (message.role === 'assistant' ? htmlReplyText(preview.slice(0, 1200)) : preview).trimStart().slice(0, 240)
  return text.trim() || (message.imageCount ? t('attachedImage') : t('modelOutput'))
}
function generationSeekPreview(card: GenerationResult) {
  const state = { started: card.kind === 'image' ? 'generationImageRunning' : 'generationVideoRunning',
    succeeded: 'generationReady', failed: 'generationFailed', stopped: 'generationStopped', canceled: 'generationCanceled' } as const
  return [t(state[card.status]), card.file?.name].filter(Boolean).join(' · ')
}
const visibleGenerations = computed(() => scrolling.layouts.value.flatMap(layout => {
  const card: GenerationResult | undefined = scrolling.rows.value[layout.index]?.generation
  return card ? [{ card, layout }] : []
}))
const demandedRows = computed(() => scrolling.demand.value.map(layout => scrolling.rows.value[layout.index]).filter(row => !!row))
const openingRun = computed(() => trailingTrace.value?.runId || history.items.value.at(-1)?.runId)
const executionRows = computed(() => {
  if (browsingHistory.value) return demandedRows.value
  // The fitting probes and overscan can briefly mount older runs. Do not
  // turn them into opening HTTP requests or readiness dependencies.
  if (!scrolling.presented.value) return demandedRows.value.filter(row => (row.message?.runId || row.generation?.runId) === openingRun.value ||
    row.trace && tracesByRun.value.get(openingRun.value || '')?.includes(row.trace))
  return scrolling.viewport.value.map(layout => scrolling.rows.value[layout.index]).filter(row => !!row)
})
watchEffect(() => {
  openingReady.value = scrolling.fittingSeed.value
    ? [...seededTraces.value].every(key => settledTraces.value.has(key))
    : !openingIndexes.value && executionRows.value.every(rowReady)
      && (agentWorking.value || !trailingTrace.value || settledTraces.value.has(trailingTrace.value.key))
}, { flush: 'post' })
watch([history.prepared, scrolling.fittingSeed], ([prepared, seeded]) => {
  if (prepared && seeded && openingIndexes.value && !scrolling.presented.value) {
    history.settleOpening()
    openingIndexes.value = false
  }
}, { flush: 'post' })
const detailedTraces = computed(() => new Set(executionRows.value.flatMap(row => row.trace ? [row.trace]
  : tracesByRun.value.get(row.message?.runId || row.generation?.runId || '') || [])))
watch([() => demandedRows.value.map(row => row.key).join('\0'), () => executionRows.value.map(row => row.key).join('\0'),
  history.prepared, viewRevision, scrolling.presented, scrolling.fittingSeed, scrolling.following, openingRun, activeRunID, agentWorking, () => trailingTrace.value?.key], () => {
  const rows = executionRows.value
  history.setVisible(demandedRows.value.flatMap(row => row.message ? [row.message.displayKey] : []))
  const runs = new Set(rows.flatMap(row => row.message ? [row.message.runId] : row.generation ? [row.generation.runId] : []))
  if (!scrolling.presented.value && openingRun.value) runs.add(openingRun.value)
  if (!hasNewer.value && scrolling.following.value) {
    if (agentWorking.value && activeRunID.value) runs.add(activeRunID.value)
    if (trailingTrace.value) runs.add(trailingTrace.value.runId)
  }
  for (const source of traceSources.value) if (detailedTraces.value.has(source.segment.key)) runs.add(source.segment.runId)
  if (!history.prepared.value) return
  const next = new Set(requestedTraces.value)
  for (const source of availableTraces.value) if (runs.has(source.segment.runId) || openingEvents.value.has(source.segment.runId)) next.add(source.segment.key)
  if (next.size !== requestedTraces.value.size) requestedTraces.value = next
  const read = readOutputIndexes([...runs])
  // A mounted history can briefly have no measured rows. An empty demand
  // must not settle the opening window before its real index read begins.
  if (openingIndexes.value && !openingRead && (rows.length || !timeline.value.length) && !scrolling.fittingSeed.value) {
    const first = read.then(() => {
      if (openingRead !== first) return
      if (openingIndexes.value) history.settleOpening()
      openingIndexes.value = false
    })
    openingRead = first
  }
}, { flush: 'post' })
const noTraceLayout = Object.freeze({})
const traceLayouts = computed(() => {
  const groups: Record<string, Record<string, TimelineLayout>> = {}
  for (const layout of scrolling.layouts.value) {
    const row = scrolling.rows.value[layout.index]!
    if (row.trace) (groups[row.trace] ||= {})[row.step!] = layout
  }
  return groups
})
function receiveTrace(key: string, entries: TraceTimelineEntry[], ready: boolean, media: StreamEvent[]) {
  if (ready || !traceMedia.value[key]?.length) traceMedia.value = { ...traceMedia.value, [key]: media }
  // Keep ready rows in place; a newly requested trace can show an inline loader.
  if (!ready && (traceEntries.value[key]?.length || !entries.length)) return
  traceEntries.value = { ...traceEntries.value, [key]: entries }
  if (ready && !settledTraces.value.has(key)) settledTraces.value = new Set([...settledTraces.value, key])
}
const traceViews = ref<Record<string, RunTraceViewState>>({})
watch(() => [...workspace.conversation.messages.value.map(message => traceSegment(message)?.key), trailingTrace.value?.key], keys => {
  const retained = new Set(keys)
  for (const key of Object.keys(traceViews.value)) if (!retained.has(key)) delete traceViews.value[key]
  if ([...requestedTraces.value].some(key => !retained.has(key))) requestedTraces.value = new Set([...requestedTraces.value].filter(key => retained.has(key)))
  if ([...settledTraces.value].some(key => !retained.has(key))) settledTraces.value = new Set([...settledTraces.value].filter(key => retained.has(key)))
  const entries = Object.entries(traceEntries.value).filter(([key]) => retained.has(key))
  if (entries.length !== Object.keys(traceEntries.value).length) traceEntries.value = Object.fromEntries(entries)
  const media = Object.entries(traceMedia.value).filter(([key]) => retained.has(key))
  if (media.length !== Object.keys(traceMedia.value).length) traceMedia.value = Object.fromEntries(media)
})
function traceView(key: string) { return traceViews.value[key] ||= createRunTraceView() }
let readObserver: IntersectionObserver | undefined
const visibleReplies = new Set<HTMLElement>()
function markVisibleReplies() {
  if (scrolling.loading.value || document.visibilityState !== 'visible' || route.name !== 'session' || mobileSessionsOpen.value) return
  let sequence = 0
  for (const article of visibleReplies) {
    if (article.isConnected && article.dataset.sessionId === selected.value?.id) sequence = Math.max(sequence, Number(article.dataset.replySequence) || 0)
  }
  if (sequence) void workspace.conversation.markRead(sequence)
}
watch([selected, () => route.name, mobileSessionsOpen, scrolling.loading], markVisibleReplies, { flush: 'post' })
onMounted(() => document.addEventListener('visibilitychange', markVisibleReplies))
function prepareForSend() {
  if (!selected.value) liveEntry.markWelcomeSend()
  if (hasNewer.value) void jumpToLatest()
  else scrolling.follow()
}
watch(messageList, async element => {
  readObserver?.disconnect()
  visibleReplies.clear()
  if (!element) return
  await nextTick()
  if (messageList.value !== element) return
  readObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const article = entry.target as HTMLElement
      if (entry.isIntersecting && entry.intersectionRect.height > 0) visibleReplies.add(article)
      else visibleReplies.delete(article)
      if (!article.isConnected) readObserver?.unobserve(article)
    }
    markVisibleReplies()
  }, { root: element })
  element.querySelectorAll('[data-reply-sequence]').forEach(observeReply)
})
// A streamed row can become a saved reply without remounting.
function observeReply(element: unknown) {
  if (element instanceof HTMLElement && element.dataset.replySequence) readObserver?.observe(element)
}
async function jumpToLatest() {
  selectedAnchorId.value = ''
  const signal = scrolling.beginJump()
  const sessionId = selected.value?.id
  const returningFromWindow = hasNewer.value
  if (returningFromWindow && !await workspace.conversation.loadLatest(signal)) {
    if (!signal.aborted) scrolling.inspect()
    return
  }
  if (signal.aborted || selected.value?.id !== sessionId) return
  // prepare() publishes the window synchronously, then reads its demanded
  // bodies. Let the jump select that demand before waiting for any body.
  if (returningFromWindow) {
    history.resetToLatest()
    scrolling.resetWindow()
  } else if (anchors.value.length >= 2) {
    history.resetToLatest()
    scrolling.resetWindow()
  } else {
    void history.prepare()
    scrolling.showLatest()
  }
  await nextTick()
  if (!signal.aborted && selected.value?.id === sessionId && scrolling.following.value) scrolling.jump()
}
const quoteSourceKey = ref('')
function locateQuote(quote: QuotedExcerpt) {
  if (quote.source) return locateSource(quote.source, t('quoteSourceUnavailable'))
}
async function locateSource(source: Pick<QuoteSource, 'key' | 'sequence'>, unavailable: string, highlight = true) {
  if (!selected.value) return
  const opening = openingIndexes.value
  retainHistoryWindow()
  const signal = scrolling.beginLocation(opening)
  quoteSourceKey.value = ''
  let revealed = false
  try {
    const settled = () => history.prepared.value || synchronization.value.phase === 'error'
    if (!settled()) await new Promise<void>(resolve => {
      const done = () => { stop(); signal.removeEventListener('abort', done); resolve() }
      const stop = watch(settled, ready => { if (ready) done() })
      signal.addEventListener('abort', done, { once: true })
    })
    if (signal.aborted) return
    if (!history.prepared.value) throw new Error('Could not open conversation history')
    const conversation = workspace.conversation
    const firstLoaded = conversation.messages.value[0]?.sequence ?? Infinity
    const lastLoaded = conversation.messages.value.at(-1)?.sequence ?? 0
    const outsideLoaded = (hasOlder.value && source.sequence < firstLoaded)
      || (hasNewer.value && source.sequence > lastLoaded)
    const run = /^output\/([^/]+)\//.exec(source.key)?.[1]
    if (outsideLoaded) {
      if (!await loadAround(source.sequence, signal)) throw new Error('Could not read the requested message window')
      if (signal.aborted) return
      if (run && (conversation.messages.value.some(message => message.runId === run) || activeRunID.value === run)) {
        if (!await readOutputIndexes([run])) throw new Error('Could not read the referenced output index')
        if (signal.aborted) return
      }
      history.resetToWindow()
      const item = history.candidates.value.find(item => item.displayKey === source.key || item.id === source.key)
      if (item) {
        scrolling.resetWindow(item.displayKey)
        await nextTick()
        if (signal.aborted) return
        revealed = scrolling.revealLocation(signal, item.displayKey, () => { error.value = unavailable })
        if (revealed && highlight) {
          quoteSourceKey.value = item.displayKey
          signal.addEventListener('abort', () => { quoteSourceKey.value = '' }, { once: true })
        }
      }
    } else {
      let indexed = false
      const covered = () => history.start.value !== undefined && history.start.value <= source.sequence
        && (!hasOlder.value || (conversation.messages.value[0]?.sequence ?? Infinity) <= source.sequence)
      while (!signal.aborted) {
        // Resolve output indexes explicitly. The target may be outside every
        // mounted range, even though its run is in the current message page.
        if (run && !indexed && (conversation.messages.value.some(message => message.runId === run) || activeRunID.value === run)) {
          if (!await readOutputIndexes([run])) throw new Error('Could not read the referenced output index')
          if (signal.aborted) return
          indexed = true
        }
        const item = history.candidates.value.find(item => item.displayKey === source.key || item.id === source.key)
        if (item) {
          if (anchors.value.length >= 2 && !scrolling.rows.value.some(row => row.key === item.displayKey)) {
            scrolling.resetWindow(item.displayKey)
          }
          await nextTick()
          if (signal.aborted) return
          revealed = scrolling.revealLocation(signal, item.displayKey, () => { error.value = unavailable })
          if (revealed && highlight) {
            quoteSourceKey.value = item.displayKey
            signal.addEventListener('abort', () => { quoteSourceKey.value = '' }, { once: true })
          }
          break
        }
        if (covered() || !history.hasEarlier.value) break
        const before = history.start.value
        if (await history.earlier(signal) === false) throw new Error('Could not read earlier messages')
        if (history.start.value === before) break
      }
    }
    if (!signal.aborted && !revealed) error.value = unavailable
  } catch {
    if (!signal.aborted) error.value = t('outputLoadFailed')
  } finally {
    if (!signal.aborted && !revealed) scrolling.restoreLocation(signal)
  }
}
watch(() => selected.value?.id, () => { quoteSourceKey.value = '' })
watch(() => selected.value?.id, () => {
  traceViews.value = {}
  traceEntries.value = {}
})
watch(viewRevision, () => { traceViews.value = {} })
onUnmounted(() => {
  readObserver?.disconnect()
  document.removeEventListener('visibilitychange', markVisibleReplies)
})
</script>

<template>
      <section v-if="selected" class="workspace">
        <div class="conversation-header"><v-button variant="text" class="icon-button mobile-sessions-trigger" :aria-label="t('sessions')" :aria-expanded="mobileSessionsOpen" @click="workspace.openMobileSessions"><IconMenu2 /><span v-if="attentionCount" class="session-attention-dot" role="img" :aria-label="t('sessionsNeedAttention', { count: attentionCount })"></span></v-button><div class="conversation-heading"><InlineSessionTitle :key="selected.id" :session="selected" v-model:editing="renamingTitle"><div class="session-heading-title"><h2 :title="displaySessionTitle(selected)">{{ displaySessionTitle(selected) }}</h2><v-button class="icon-button" variant="text" :aria-label="t('editTitle')" @click="renamingTitle = true"><IconPencil /></v-button></div></InlineSessionTitle></div><div class="conversation-header-tools">
          <WorkerStatus v-if="debugMode && selected.open" :key="selected.id" :memory="selectedWorkerMemory" :available="workerAvailable(selected.id)" />
          <ContextCompaction :key="selected.id" :usage="contextUsage" :disabled="!canCompact || !workerAvailable(selected.id)" @inspect="inspectContextUsage" @compact="compactSession" />
          <v-button v-if="showAnchors" variant="text" class="icon-button header-status-trigger mobile-anchors-trigger"
            :aria-label="t('conversationAnchors')" :title="t('conversationAnchors')" :aria-expanded="mobileAnchorsOpen"
            @click="mobileAnchorsOpen = true">
            <IconListNumbers aria-hidden="true" /><span class="background-processes-count">{{ anchors.length }}</span></v-button>
          <v-button v-if="jobs.length" variant="text" class="icon-button header-status-trigger background-processes-trigger"
            :aria-label="t('backgroundProcessCount', { count: runningJobs })" :title="t('backgroundProcessCount', { count: runningJobs })" @click="openProcesses()">
            <IconSubtask aria-hidden="true" /><span class="background-processes-count">{{ runningJobs }}</span></v-button>
          <ConversationResponseOptions :key="selected.id" />
        </div>
        </div>
        <v-alert v-if="needsProvider" class="session-setup-notice" type="warning" :message="t('noModelConfigured')" />
        <div v-if="synchronization.phase === 'error' || scrolling.presented.value && synchronization.phase !== 'ready' && synchronization.phase !== 'stopped' && !(openingRuns.length && synchronization.phase === 'connecting')" class="conversation-sync-notice" :role="synchronization.phase === 'error' ? 'alert' : 'status'">
          <span>{{ t(synchronization.phase === 'error' ? 'conversationSyncFailed' : 'conversationSynchronizing') }}</span>
          <v-button v-if="synchronization.phase === 'error'" @click="resynchronize">{{ t('conversationResynchronize') }}</v-button>
        </div>
        <div class="workspace-body">
        <div class="conversation-column" :class="{ 'has-execution': showExecution }">
        <div class="conversation-history" :class="{ 'has-anchor-rail': showAnchors }">
        <ConversationAnchorRail v-if="showAnchors" :anchors="anchors" :active-id="activeAnchorId" :format-time="localTime" @select="jumpToAnchor" />
        <div ref="messageList" class="messages" :class="{ empty, 'history-preparing': !scrolling.presented.value }"
          :data-history-start="history.items.value[0]?.displaySequence" :data-history-end="history.items.value.at(-1)?.displaySequence" :data-render-start="scrolling.rows.value[0]?.sequence" :data-history-loading="history.loading.value" :aria-busy="scrolling.loading.value" :inert="!scrolling.presented.value" @scroll="scrolling.onScroll" @wheel="selectedAnchorId = ''; scrolling.onWheel($event)"
          @touchstart="selectedAnchorId = ''; scrolling.onTouchStart($event)" @touchmove.passive="scrolling.onTouchMove" @touchend.passive="scrolling.onTouchEnd" @touchcancel.passive="scrolling.onTouchEnd"
          @pointerdown.capture="scrolling.onPointerDown" @keydown.capture="selectedAnchorId = ''; scrolling.onKeyDown($event)">
          <v-empty v-if="empty" class="vista-empty-state conversation-empty" :description="t('conversationEmpty')" />
          <div class="message-space" :class="{ 'message-space-windowed': scrolling.virtualized.value }"
            :style="scrolling.virtualized.value ? { height: `${scrolling.virtualHeight.value}px` } : undefined"
            :data-count="history.items.value.length" :data-row-count="scrolling.rows.value.length">
          <RenderGuard v-for="source in traceSources" :key="`${source.segment.key}/${viewRevision}`" :reset-key="source.segment.key" @failure="renderFailure"><RunTrace
            :key="`${source.segment.key}/${viewRevision}`"
            :detailed="detailedTraces.has(source.segment.key)"
            :recent-only="!browsingHistory"
            :opening-events="openingEvents.get(source.segment.runId)"
            :session-id="selected.id"
            :run-id="source.segment.runId"
            :view-state="traceView(source.segment.key)"
            :paused="paused" :layout="traceLayouts[source.segment.key] || noTraceLayout"
            @entries="(entries, ready, media) => receiveTrace(source.segment.key, entries, ready, media)" @measure="scrolling.measure"
            :events="processEvents"
            :active="source.segment.active"
            :after="source.segment.after"
            :through="source.segment.through"
            :has-reply="source.segment.hasReply"
            :has-external-debug="runsWithReplyFooter.has(source.segment.runId) || executionDebugRun === source.segment.runId"
            :before="Math.max(source.message?.sequence ?? 0, lastEvent) + 1"
            :first="source.segment.firstSequence ?? firstRunSequence(source.segment.runId)"
            :reply-turns="source.replyTurns"
            :model-results="source.modelResults"
            @inspect="scrolling.inspect"
            @debug="openDiagnostics"
          >
            <template #tool-output="{ node, expanded }">
              <RunToolOutput
                :session-id="selected.id"
                :node="node"
                :expanded="expanded"
                :run-id="source.segment.runId"
                :all-artifacts="artifacts"
                :all-jobs="jobs"
                @open-job="openProcesses"
              />
            </template>

          </RunTrace><template #fallback="{ retry }"><div class="conversation-render-notice"><span>{{ t('executionDetailsUnavailable') }}</span><v-button @click="retry">{{ t('retry') }}</v-button></div></template></RenderGuard>

          <TimelineItem v-for="{ card, layout } in visibleGenerations" :key="layout.key" :layout="layout" :paused="paused" @measure="scrolling.measure"
            class="generation-row" :preview="layout.seeking ? generationSeekPreview(card) : undefined" :data-timeline-sequence="card.sequence" :data-generation-source="card.source">
            <GenerationCard v-live-enter="{ tracker: liveEntry, key: `gen:${layout.key}`, sequence: card.sequence, kind: 'card' }" :session-id="selected.id" :card="card" :show-result="card.kind !== 'image' || !imagesInReplies.has(`${card.runId}/${card.hash}`)" />
          </TimelineItem>
          <TimelineItem v-for="row in visibleMessages" :key="row.key" :layout="row.layout" :paused="paused || history.missing.value.has(row.key)" @measure="scrolling.measure" :data-display-key="row.message.displayKey" :data-timeline-sequence="row.message.displaySequence" :data-progress="row.message.progress || undefined"
            class="timeline-row message-row" :preview="row.layout.seeking ? messageSeekPreview(row.message) : undefined" :class="[row.message.role, { 'quote-source-target': quoteSourceKey === row.message.displayKey, 'reply-continuing': row.replyParts?.length === 0 }]">
          <div v-if="history.missing.value.has(row.key)" class="message-output-loading" role="status">{{ t('outputLoading') }}</div>
          <article v-else :ref="observeReply" v-live-enter="{ tracker: liveEntry, key: `msg:${row.key}`, sequence: row.message.displaySequence, kind: row.message.role === 'user' ? 'user' : 'card', enabled: row.message.role === 'user' || !row.message.progress }" :data-session-id="selected.id" :data-context-summary="row.message.contextSummary || undefined" :data-reply-sequence="row.message.role === 'assistant' && !row.message.contextSummary && !row.message.progress ? row.message.sequence : undefined" :class="[row.message.role, { 'question-reply': row.message.questionCallId, 'main-output': row.message.progress, 'live-response': row.message.progress && !row.message.mainOutput?.complete && agentWorking }]"><Bubble :streaming="!!row.message.progress && !row.message.mainOutput?.complete && agentWorking" :content="row.message.content" :placement="row.message.role === 'user' ? 'end' : 'start'" :variant="row.message.role === 'user' ? 'filled' : 'borderless'" :styles="{ body: { maxWidth: '100%', width: row.message.role === 'assistant' ? '100%' : undefined } }"><template #header><div class="message-meta" v-live-enter="{ tracker: liveEntry, key: `meta:${row.key}`, sequence: row.message.displaySequence, kind: 'meta', enabled: !!row.message.progress }"><time :datetime="row.message.createdAt" :title="localTime(row.message.createdAt)">{{ localTime(row.message.createdAt) }}</time></div></template><template #content><div v-if="row.message.failure" class="markdown run-failure-message" :data-quote-role="row.message.role" role="alert">{{ row.message.content }}</div><MessageMarkdown v-else :content="row.message.content" :role="row.message.role" :session-id="selected.id" :preview-id="row.message.displayKey" :image-names="replyImageNames" :allow-html-reply="!row.message.contextSummary" :allow-interactive-reply="!row.message.progress" :streaming="!!row.message.progress && !row.message.mainOutput?.complete && agentWorking" :stream-sequence="row.message.displaySequence" @failure="renderFailure" /><FailureHelp v-if="row.message.failure" :failure="{ kind: 'execution', runId: row.message.runId, error: row.message.content, sequence: row.message.sequence, messageId: row.message.id, createdAt: row.message.createdAt, provider: row.message.provider, modelId: row.message.modelId, modelKey: row.message.modelKey }" /><MessageImages v-if="row.message.imageCount && selected" :session-id="selected.id" :message-id="row.message.id" :count="row.message.imageCount!" /><small v-if="modelOutputLoading[displayOutputKey(row.message)]" class="message-output-loading" role="status">{{ t('outputLoading') }}</small><div v-if="modelOutputFailure[displayOutputKey(row.message)]" class="message-output-error"><small role="alert" :title="modelOutputFailure[displayOutputKey(row.message)]">{{ t('outputLoadFailed') }}</small><v-button @click="history.retry(row.message)">{{ t('retry') }}</v-button></div></template>
          <template v-if="!row.message.progress && row.replyParts?.length !== 0" #footer><div class="reply-footer" v-live-enter="{ tracker: liveEntry, key: `footer:${row.key}`, sequence: row.message.sequence, kind: 'footer', enabled: row.message.role === 'assistant' }">
  <MessageBranchSwitch v-if="row.message.role === 'user' && branchNavigation.get(row.message.id)"
    :navigation="branchNavigation.get(row.message.id)!" :busy="branchSwitchBusy" @select="switchBranch" />
  <MessageActions v-if="canCopyReply(row.message, row.replyParts) || (debugMode && row.message.role === 'assistant' && !!row.message.runId)" :show-copy="canCopyReply(row.message, row.replyParts)" :allow-mutation="row.message.role === 'user'" :mutation-disabled="busy || !selected.open" :show-debug="debugMode && row.message.role === 'assistant' && !!row.message.runId" :debug-run-id="row.message.runId" @edit="beginEditMessage(row.message)" @withdraw="requestWithdrawal(row.message)" @debug="openDiagnostics(row.message.runId)" :text="row.message.content" :full-text="footerCopy(row.message)" /><MessageUsage v-if="row.message.role === 'assistant'" :results="row.replyParts?.flatMap(resultsForMessage) ?? resultsForMessage(row.message)" :model-name="runModelName(row.message)" :run-duration-ms="row.message.runDurationMs" /></div></template></Bubble></article>
          </TimelineItem></div>

        </div>
        <div v-if="scrolling.loading.value || history.prepending.value && scrolling.atStart.value" class="history-loading" :class="{ 'history-loading-earlier': scrolling.presented.value }" role="status" :aria-label="t('uiLoading')"><v-spin /></div>
        <Transition name="jump-latest">
          <v-button v-if="scrolling.presented.value && (showJumpToLatest || hasNewer)" class="jump-latest" variant="text" :aria-label="t('jumpToLatest')" @click="jumpToLatest"><IconArrowBarDown aria-hidden="true" /><span>{{ t('jumpToLatest') }}</span></v-button>
        </Transition>

        </div>
        <MessageQuoteSelection :root="messageList" :session-id="selected.id" :disabled="busy || !selected.open || route.name !== 'session' || mobileSessionsOpen" @quote="workspace.conversation.quoteSelection" />
        <PendingInputs :items="pendingInputs" :paused="inputQueuePaused" :busy="pendingBusy" :mutate="mutateInput" @resume="resumeInputs" />
        <ConversationSender v-if="selected.open" @send="prepareForSend" @locate-quote="locateQuote">
          <template v-if="showExecution" #execution>
            <ConversationExecution :key="selected.id" v-live-enter="{ tracker: liveEntry, key: `exec:${activeRunID || compaction?.sequence || 'active'}`, kind: 'status' }" :status="agentStatus" :clock="executionClock" :compacting="compacting" :manual="manualCompacting || compactionRequestPending" :compaction="compactionResult || (compacting ? compaction : null)" :debug-run-id="executionDebugRun" @debug="openDiagnostics" />
          </template>
        </ConversationSender>
        </div></div>
      </section>
      <section v-else class="workspace welcome">
        <div class="welcome-toolbar">
          <v-button variant="text" class="icon-button mobile-sessions-trigger" :aria-label="t('sessions')" :aria-expanded="mobileSessionsOpen" @click="workspace.openMobileSessions"><IconMenu2 /><span v-if="attentionCount" class="session-attention-dot" role="img" :aria-label="t('sessionsNeedAttention', { count: attentionCount })"></span></v-button>
          <div class="conversation-header-tools"><ConversationResponseOptions /></div>
        </div>
        <div v-if="openingSessionId && synchronization.phase === 'error'" class="conversation-sync-notice" role="alert">
          <span>{{ t('conversationSyncFailed') }}</span><v-button @click="resynchronize">{{ t('conversationResynchronize') }}</v-button>
        </div>
        <div v-else-if="!openingSessionId && (route.name !== 'session' || sessionsReady)" class="welcome-content">
          <div class="welcome-intro"><div class="welcome-icon"><VistaMark /></div><h2>{{ t('welcomeHeading') }}</h2></div>
          <ConversationSender @send="prepareForSend" />
          <p v-if="modelsReady && !needsProvider" class="composer-hint"><kbd>Enter</kbd> {{ t('enterToSend') }}<span>·</span><kbd>Shift + Enter</kbd> {{ t('newLine') }}</p>
        </div>
      </section>

      <v-modal v-if="androidShare" :open="sharePrompt" :title="t('androidShareTitle')" :width="450" :z-index="1800"
        :mask-closable="false" :close-disabled="shareBusy" :keyboard="!shareBusy" @cancel="discardSharedContent">
        <p v-if="shareError === androidShare" role="alert">{{ t('androidShareFailed') }}</p>
        <template #footer>
          <v-button :disabled="shareBusy" @click="discardSharedContent">{{ t('cancel') }}</v-button>
          <v-button :disabled="shareBusy || busy" @click="addSharedContent('home')">{{ t('newConversation') }}</v-button>
          <v-button v-if="selected?.open" variant="primary" :disabled="shareBusy || busy || !!editingMessage"
            @click="addSharedContent('current')">{{ t('androidShareCurrent') }}</v-button>
        </template>
      </v-modal>

      <component :is="processDialog" v-if="selected && processDialog" :key="selected.id" ref="processes" :session-id="selected.id" :jobs="jobs" />
      <TraceDiagnostics v-if="selected && debugMode" v-model:open="diagnosticsOpen" :session-id="selected.id" :run-id="diagnosticsRunId" :live-events="processEvents" :opening-events="openingEvents.get(diagnosticsRunId)" />
      <v-modal :open="mobileAnchorsOpen && showAnchors" :title="t('conversationAnchors')" :footer="null" :width="440" @cancel="mobileAnchorsOpen = false">
        <ul class="mobile-anchor-list" :aria-label="t('conversationAnchors')">
          <li v-for="(anchor, index) in anchors" :key="anchor.id">
            <button
              type="button"
              class="mobile-anchor-item"
              :class="{ active: anchor.id === activeAnchorId }"
              :data-anchor-id="anchor.id"
              :aria-current="anchor.id === activeAnchorId ? 'location' : undefined"
              @click="jumpToAnchor(anchor)"
            >
              <span class="mobile-anchor-meta">
                <span class="mobile-anchor-index">#{{ index + 1 }}</span>
                <time v-if="anchor.createdAt" :datetime="anchor.createdAt">{{ localTime(anchor.createdAt) }}</time>
              </span>
              <span class="mobile-anchor-preview">{{ anchorPreviewText(anchor, index) }}</span>
            </button>
          </li>
        </ul>
      </v-modal>
      <v-modal :open="!!withdrawTarget" centered :width="480" :title="t('withdrawMessageTitle')" :confirm-loading="busy" :ok-text="t('withdrawMessage')" :cancel-text="t('cancel')" :mask-closable="!busy" :closable="!busy" :keyboard="!busy" :cancel-button-props="{ disabled: busy }"
        :ok-button-props="{ disabled: rollbackFailure?.reviewRequired }" @cancel="withdrawTarget = null" @ok="confirmWithdrawal">
        <p>{{ t(withdrawTarget?.preview.branching === false ? 'withdrawMessageInPlaceBody' : 'withdrawMessageBody') }}</p>
        <template v-if="withdrawJobs?.length">
          <p>{{ t('withdrawJobsBeforeMessage') }}</p>
          <ul class="withdraw-jobs" tabindex="0" :aria-label="t('backgroundProcesses')">
            <li v-for="job in withdrawJobs" :key="job.id">
              <code v-if="job.command" class="withdraw-job-command" dir="auto">{{ job.command }}</code>
              <bdi class="withdraw-job-id">{{ job.id }}</bdi>
            </li>
          </ul>
        </template>
        <p class="rollback-scope">{{ t('rollbackFilesRetained') }}</p>
        <p v-if="draft || attachedImages.length">{{ t('withdrawDraftWarning') }}</p>
        <v-alert v-if="rollbackFailure" type="error" show-icon :message="rollbackFailure.message"
          :description="rollbackFailure.reviewRequired ? t('withdrawalReviewAgain', { action: t('withdrawMessage') }) : undefined" />
      </v-modal>
</template>

<style scoped>
.quote-source-target{border-inline-start:2px solid var(--accent);border-radius:2px}
.background-processes-trigger.ui-btn{gap:.25rem;min-width:32px;width:auto}
.mobile-anchors-trigger.ui-btn{display:none;gap:.25rem;min-width:32px;width:auto;padding-inline:6px}
@media(max-width:830px),(max-height:520px){.mobile-anchors-trigger.ui-btn{display:inline-flex}}
.mobile-anchor-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;max-height:min(62dvh,460px);overflow-y:auto}
.mobile-anchor-item{display:flex;flex-direction:column;align-items:flex-start;gap:3px;width:100%;min-height:44px;padding:10px 12px;border:1px solid var(--border-subtle);border-radius:10px;background:var(--surface-subtle);color:var(--text);text-align:start;cursor:pointer}
.mobile-anchor-item:hover,.mobile-anchor-item:focus-visible{background:var(--hover);border-color:var(--border-strong)}
.mobile-anchor-item.active{background:var(--accent-soft);border-color:var(--accent)}
.mobile-anchor-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;font-size:12px;color:var(--muted)}
.mobile-anchor-index{font-weight:600;font-variant-numeric:tabular-nums;color:var(--accent)}
.mobile-anchor-preview{font-size:var(--font-size-small);line-height:1.45;color:var(--text);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.background-processes-count{font-size:12px;font-variant-numeric:tabular-nums}
.conversation-sync-notice,.conversation-render-notice{display:flex;align-items:center;gap:12px;color:var(--muted);font-size:var(--font-size-body);line-height:1.6}
.conversation-sync-notice{padding:8px 16px;border-bottom:1px solid var(--border)}
.conversation-sync-notice[role="alert"]{color:var(--danger)}
.conversation-render-notice{padding:12px 0}
.withdraw-jobs{max-block-size:min(12rem,28dvh);overflow:auto;overflow-wrap:anywhere;padding-inline-start:1.5em}
.withdraw-job-command{white-space:pre-wrap}
.withdraw-job-id{display:block;color:var(--muted);font-size:var(--font-size-small)}
@media(pointer:coarse){.composer-hint{display:none}}
@media(max-height:520px){
  .conversation-column.has-execution .jump-latest{left:auto;right:.5rem;transform:none}
  .conversation-column.has-execution .jump-latest-enter-from,.conversation-column.has-execution .jump-latest-leave-to{transform:translateY(6px) scale(.88)}
}
</style>
