<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Alert, Button } from './ui'
import { IconBug } from '@tabler/icons-vue'
import type { TraceNodeView as Node } from './ui/traceTypes'
import type { ModelResultView, StreamEvent } from '@vista/client'
import { useWorkspace } from './composables/useWorkspace'
import { useRunHistory } from './composables/useRunHistory'
import { buildRunTrace, buildTraceAgentHierarchy, compactTraceText, projectTraceActivity, toolOperationLabelKey, traceStatus, type RunTraceNode, type RunTraceTask, type TraceAgentHierarchyEntry } from './state/runTrace'
import TraceSteps from './TraceSteps.vue'
import TraceDiagnostics from './TraceDiagnostics.vue'
import TimelineItem from './TimelineItem.vue'
import { createRunTraceView, type RunTraceViewState } from './state/runTraceView'
import { inRunTraceRange } from './state/runTraceRange'
import type { TimelineLayout, TraceTimelineEntry } from './state/conversationTimeline'
import { isGenerationEvent } from './state/generationCards'

const props = defineProps<{
  sessionId: string; runId: string; events: StreamEvent[]; active: boolean; before: number; first: number
  after?: number; through?: number; hasReply?: boolean
  replyTurns?: number[]
  modelResults?: ModelResultView[]
  viewState?: RunTraceViewState
  layout: Record<string, TimelineLayout>
  paused: boolean
  detailed: boolean
  recentOnly: boolean
  openingEvents?: StreamEvent[]
}>()
const emit = defineEmits<{ inspect: [event?: Event]; entries: [value: TraceTimelineEntry[], ready: boolean, media: StreamEvent[]]; measure: [element: Element | null] }>()
const { t } = useI18n()
const { client, statusLabel, historicalModelLabel, debugMode } = useWorkspace()
const stoppingTasks = ref<Record<string, boolean>>({})
const stopFailures = ref<Record<string, string>>({})
const diagnosticsOpen = ref(false)
async function stopTask(task: RunTraceTask) {
  const sessionId = props.sessionId, runId = props.runId
  if (stoppingTasks.value[task.id]) return
  stoppingTasks.value[task.id] = true
  stopFailures.value[task.id] = ''
  try {
    await client.request(`/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/stop-agent`, { method: 'POST', body: JSON.stringify({ taskId: task.id }) })
  } catch (error) {
    if (sessionId === props.sessionId && runId === props.runId) stopFailures.value[task.id] = String(error)
  } finally {
    if (sessionId === props.sessionId && runId === props.runId) stoppingTasks.value[task.id] = false
  }
}
// Execution rows share the same native timeline as messages.
const localView = reactive(createRunTraceView())
const view = computed(() => props.viewState || localView)
const expanded = ref(false)
const segmentComplete = computed(() => props.through !== undefined)
const segmentActive = computed(() => props.active && !segmentComplete.value)
const segmentResults = computed(() => (props.modelResults || []).filter(result => result.runId === props.runId && inRunTraceRange(result.sequence, props)))
const { events, overview, overviewLoading, ready, loading, failure, load, overviewFailure, loadOverview, loadNode, nodeLoading, nodeFailure, loadedSequences } = useRunHistory(client, props, expanded, () => view.value.history)
const received = computed(() => buildRunTrace(events.value, { runId: props.runId, after: props.after, through: props.through, replyTurns: props.replyTurns, active: segmentActive.value, modelResults: segmentResults.value }))
const trace = shallowRef(received.value)
watch([received, () => props.paused], () => {
  if (!props.paused) trace.value = received.value
}, { immediate: true, flush: 'post' })
const agents = computed(() => buildTraceAgentHierarchy(trace.value.tasks))
const agentsById = computed(() => new Map(agents.value.map(agent => [agent.task.id, agent])))
function safeStatus(status?: string): string { return status ? statusLabel(status) : t('traceStatusUnreported') }
function executionStatus(status?: string): string {
  if (status === 'succeeded') return t('traceCompleted')
  if (status === 'failed') return t('traceExecutionError')
  if (status === 'canceled' || status === 'cancelled') return t('statusInterrupted')
  return safeStatus(status)
}
function nodeTitle(node: RunTraceNode): string {
  if (node.kind === 'tool') {
    return t(toolOperationLabelKey(node.toolName))
  }
  if (node.kind === 'reasoning') return t('modelReasoning')
  if (node.kind === 'text') return t('modelOutput')
  if (node.kind === 'source') return t('sources')
  if (node.kind === 'retry') return t('modelRequestRecovery')
  return ''
}
function agentLabel(agent?: TraceAgentHierarchyEntry): string {
  return !agent || agent.task.id === 'main' ? t('traceMainAgent') : t('traceSubagent', { number: agent.number })
}
function delegatorLabel(agent: TraceAgentHierarchyEntry): string {
  const parent = agent.parentId && agentsById.value.get(agent.parentId)
  if (agent.task.parentId === 'main') return t('traceAgentDelegatedBy', { agent: t('traceMainAgent') })
  return parent ? t('traceAgentDelegatedBy', { agent: agentLabel(parent) }) : t('traceAgentOriginUnknown')
}
const items = computed<Node[]>(() => projectTraceActivity(trace.value, props.runId).map(node => {
  const owner = agentsById.value.get(node.taskId)
  const child = node.delegatedTaskId ? agentsById.value.get(node.delegatedTaskId) : undefined
  return {
    ...node,
    ownerLabel: node.taskId === 'main' ? undefined : agentLabel(owner),
    title: child ? t('traceDelegateTarget', { agent: agentLabel(child) }) : node.kind === 'outcome' ? executionStatus(node.eventData.status) : nodeTitle(node),
    assignment: child && {
      purpose: child.task.title,
      preview: compactTraceText(child.task.title, 90),
      meta: [delegatorLabel(child), historicalModelLabel({ key: child.task.modelKey, provider: child.task.modelProvider, id: child.task.modelId })].filter(Boolean).join(' · '),
    },
    description: [node.input?.directory,
      node.kind !== 'outcome' && !node.turn && node.eventData.status ? statusLabel(node.eventData.status) : '',
      node.kind !== 'tool' && node.resultSummaryKey ? t(node.resultSummaryKey, node.resultSummaryParams || {}) : '',
    ].filter(Boolean).join(' · '),
  }
}))
const stopTargets = computed(() => {
  const latest = new Map<string, string>()
  const assignments = new Map<string, string>()
  for (const item of items.value) {
    if (item.kind !== 'outcome') latest.set(item.taskId, item.key)
    if (item.delegatedTaskId) assignments.set(item.delegatedTaskId, item.key)
  }
  const targets: Record<string, TraceAgentHierarchyEntry[]> = {}
  for (const agent of agents.value) {
    const { task } = agent
    if (task.id === 'main' || traceStatus(task.status) !== 'loading' || (!task.background && !segmentActive.value)) continue
    const key = latest.get(task.id) || assignments.get(task.id)
    if (key) (targets[key] ||= []).push(agent)
  }
  return targets
})
const runStatusCode = computed(() => trace.value.finished?.data.status || (segmentComplete.value ? 'succeeded' : segmentActive.value ? 'active' : agentsById.value.get('main')?.task.status || 'finished'))
function showsEmptyReply(finished?: StreamEvent) {
  return !props.hasReply && finished?.data.status === 'succeeded' && finished.data.emptyReply === true
}
const emptyReply = computed(() => showsEmptyReply(trace.value.finished))
const hasDetails = computed(() => showsEmptyReply(received.value.finished) || received.value.nodes.length > 0 || received.value.tasks.some(task => task.id !== 'main'))
function nodeId(key: string) { return `trace-${props.runId}-${props.after ?? 0}-${encodeURIComponent(key)}` }
function hydrateNode(node: RunTraceNode) {
  if (node.kind !== 'tool' || node.delegatedTaskId || loadedSequences.value.has(node.lastSequence)) return
  const hasArtifact = node.artifactIds.length > 0 || !!node.outputRef?.artifactId
  // The artifact body need not contain the tool error or staged-file details.
  if (node.truncated && (node.toolName === 'stage_resource' || node.status === 'error' && !node.error)
    || !hasArtifact && (node.truncated || !node.body && !!node.rawBody && !node.search && !node.messageSearch && !node.instructions)) void loadNode(node.lastSequence)
}
watch(items, nodes => {
  for (const node of nodes) if (view.value.nodes[node.key] && !nodeFailure.value[node.lastSequence]) hydrateNode(node)
})
function expandNode(node: RunTraceNode, open: boolean) {
  view.value.nodes[node.key] = open
  if (open) hydrateNode(node)
}
// Reading this segment keeps its cursor when the visible rows change. A tail
// view reads one page; deliberate history navigation can extend it.
watch([hasDetails, () => props.detailed], ([details, visible]) => { if (details && visible) expanded.value = true }, { immediate: true })
const showStatus = computed(() => !!overviewFailure.value || debugMode.value || !!failure.value || emptyReply.value)
const timelineReady = computed(() => !!props.openingEvents || segmentActive.value || (!overviewLoading.value && (!!overview.value || !!overviewFailure.value)
  && (!props.detailed || !hasDetails.value || ready.value)))
const showLoading = computed(() => props.detailed && !timelineReady.value)
const statusEntry = computed(() => ({
  key: '!status',
  // An empty reply is the final outcome, not an execution header.
  sequence: emptyReply.value && !showLoading.value ? trace.value.finished!.sequence : props.first,
  lastSequence: props.through ?? props.before,
}))
const entries = computed<TraceTimelineEntry[]>(() => showLoading.value ? [statusEntry.value] : [
  ...(showStatus.value ? [statusEntry.value] : []),
  ...items.value.map(node => ({ key: node.key, sequence: node.sequence, lastSequence: node.lastSequence })),
])
// Reuse the run's existing overview/history reads; older generation results
// need not be fetched separately when they leave the recent event tail.
const media = computed(() => events.value.filter(isGenerationEvent))
watch([entries, timelineReady, media, () => props.paused], () => {
  if (!props.paused) emit('entries', entries.value, timelineReady.value, media.value)
}, { immediate: true, flush: 'post' })
function retryPage() { emit('inspect'); void load() }
watch(() => [props.sessionId, props.runId, props.after], () => {
  diagnosticsOpen.value = false
})
</script>

<template>
  <section v-if="showLoading || hasDetails || overviewFailure || debugMode" class="run-trace trace-messages" :data-run-id="runId" :data-run-status="runStatusCode" :data-after-sequence="after ?? 0" :data-through-sequence="through" @click.capture="emit('inspect', $event)">
    <TimelineItem v-if="layout['!status']" :layout="layout['!status']" :paused="paused" @measure="element => emit('measure', element)" class="trace-status-row">
      <p v-if="showLoading" class="trace-loading" role="status">{{ t('uiLoading') }}</p>
      <TraceDiagnostics v-if="debugMode" v-model:open="diagnosticsOpen" :session-id="sessionId" :run-id="runId" :agents="agents" :events="events" />
      <div v-if="overviewFailure || debugMode" class="trace-overview-error">
        <template v-if="overviewFailure"><small role="alert">{{ t('traceOverviewUnavailable') }}</small><Button @click="loadOverview">{{ t('retry') }}</Button></template>
        <Button v-if="debugMode" variant="text" :title="t('traceDebugDetails')" :aria-label="t('traceDebugDetails')" class="icon-button trace-debug-trigger" @click="diagnosticsOpen = true"><IconBug /></Button>
      </div>
      <Alert v-if="failure" type="error" :message="failure" />
      <Button v-if="failure" @click="retryPage">{{ t('retry') }}</Button>
      <p v-if="emptyReply" class="trace-empty-reply">{{ t('traceEmptyReply') }}</p>
    </TimelineItem>
    <TraceSteps :items="items" :session-id="sessionId" :layout="layout" :paused="paused" :open="view.nodes" :node-loading="nodeLoading" :node-failure="nodeFailure" :node-id="nodeId" @expand="expandNode" @retry="node => loadNode(node.lastSequence)" @measure="element => emit('measure', element)">
      <template #actions="{ node }">
        <template v-for="agent in stopTargets[node.key]" :key="agent.task.id">
          <small v-if="agent.task.background" class="trace-background-status">{{ t('traceAgentBackground') }}</small>
          <Button variant="text" class="trace-stop-agent" :data-stop-task="agent.task.id"
            :title="`${t('stopAgent')} · ${agentLabel(agent)}`" :aria-label="`${t('stopAgent')} · ${agentLabel(agent)}`" :loading="stoppingTasks[agent.task.id]" @click="stopTask(agent.task)">{{ t('stopAgent') }}<template v-if="(stopTargets[node.key]?.length || 0) > 1"> {{ agent.number }}</template></Button>
        </template>
      </template>
      <template #errors="{ node }">
        <p v-for="agent in (stopTargets[node.key] || []).filter(entry => stopFailures[entry.task.id])" :key="agent.task.id" role="alert" class="trace-agent-error error">{{ stopFailures[agent.task.id] }}</p>
      </template>
      <template #tool-output="{ node, expanded }"><slot name="tool-output" :node="node" :expanded="expanded" /></template>
    </TraceSteps>
    <slot />
  </section>
</template>

<style scoped>
.trace-messages{display:contents;min-width:0;color:var(--muted);font-size:var(--font-size-body);line-height:1.65}
.trace-messages :deep(.trace-step-row){padding:.35rem 0 .8rem}
.trace-background-status{font-size:12px;white-space:nowrap}
.trace-stop-agent{font-size:13px;color:var(--text-secondary);padding-inline:.45rem;white-space:nowrap}
.trace-agent-error{width:100%;min-width:0;margin:.25rem 0 0;white-space:pre-wrap;overflow-wrap:anywhere}
.trace-overview-error{display:flex;align-items:center;gap:.5rem}.trace-debug-trigger{margin-inline-start:auto}
.trace-status-row{padding:.5rem 0}.trace-loading,.trace-empty-reply{color:var(--muted)}
</style>
