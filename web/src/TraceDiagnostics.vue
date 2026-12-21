<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Empty as VEmpty, Alert, Button, Collapsible, Modal, Select, Tabs } from './ui'
import { IconCopy, IconFileExport } from '@tabler/icons-vue'
import type { StreamEvent, ModelDiagnosticRecord, ModelDiagnosticSummary } from '@vista/client'
import { buildRunTrace, buildTraceAgentHierarchy } from './state/runTrace'
import { diagnosticPath, mergeDiagnosticSummaries, readDiagnosticEvents, readDiagnosticRecord, readDiagnosticRecords } from './client/modelDiagnostics'
import { useWorkspace } from './composables/useWorkspace'
import { writeClipboardText } from './ui/clipboard'
import { formatDateTime } from './ui/datetime'
import { notifyResult } from './ui/resultToast'

const props = defineProps<{
  sessionId: string
  runId: string
  liveEvents: StreamEvent[]
  openingEvents?: StreamEvent[]
}>()

const { t, locale, n } = useI18n()
const { client, conversation, stateSync, serverStatus } = useWorkspace()
const selectId = useId()
const open = defineModel<boolean>('open', { default: false })
const tab = ref('events')
const records = ref<ModelDiagnosticSummary[]>([])
const selectedId = ref('')
const record = shallowRef<ModelDiagnosticRecord | null>(null)
const indexLoading = ref(false)
const recordLoading = ref(false)
type CopyKind = 'events' | 'record' | 'bundle'
const copying = ref<CopyKind>()
const copyError = ref(false)
const loading = computed(() => indexLoading.value || recordLoading.value)
const error = ref('')
const fetchedEvents = shallowRef<StreamEvent[]>([])
const eventsLoading = ref(false)
const eventsError = ref('')
let indexController: AbortController | undefined
let recordController: AbortController | undefined
let eventsController: AbortController | undefined
let copyController: AbortController | undefined
let generation = 0
let recordGeneration = 0
let eventsGeneration = 0
let unsubscribe: (() => void) | undefined

const basePath = computed(() => diagnosticPath(props.sessionId, props.runId))
const options = computed(() => records.value.map(item => ({
  value: item.id,
  label: `${formatDateTime(item.startedAt, locale.value)} · ${item.purpose || 'conversation'} · ${item.taskId || 'main'}${item.turn ? ` / ${item.turn}` : ''} · ${item.model}${item.error ? ` · ${t('statusFailed')}` : ''}`,
})))

const liveRunEvents = computed(() => props.liveEvents.filter(event => event.data?.runId === props.runId))
const runEvents = computed(() => {
  const unique = new Map<number, StreamEvent>()
  for (const event of [...(props.openingEvents || []), ...liveRunEvents.value, ...fetchedEvents.value]) {
    if (event.data?.runId !== props.runId) continue
    const existing = unique.get(event.sequence)
    if (event.kind === 'tool' && event.data?.tool?.truncated && existing?.kind === 'tool' && !existing.data?.tool?.truncated) continue
    unique.set(event.sequence, event)
  }
  return [...unique.values()].sort((a, b) => a.sequence - b.sequence)
})
function eventPayload(runId: string, events: StreamEvent[]) {
  const agents = buildTraceAgentHierarchy(buildRunTrace(events, {
    runId, active: !events.some(event => event.kind === 'run_finished'),
  }).tasks)
  return {
    runId,
    synchronization: conversation.syncDiagnostics.value,
    agents: agents.map(({ task, number, depth, parentId }) => ({
      id: task.id, number, depth, parentId, status: task.status, modelId: task.modelId, reasoningEffort: task.reasoningEffort,
    })),
    events,
  }
}
const details = computed(() => open.value ? pretty(eventPayload(props.runId, runEvents.value)) : '')

function cancelHttp() {
  generation++; recordGeneration++
  indexController?.abort(); recordController?.abort()
  indexLoading.value = false; recordLoading.value = false
}

function cancelEvents() {
  eventsGeneration++
  eventsController?.abort()
  eventsLoading.value = false
}

function cancelAll() {
  cancelHttp()
  cancelEvents()
  copyController?.abort()
  copyController = undefined
  copying.value = undefined
}

async function loadRunEvents() {
  if (!open.value || !props.sessionId || !props.runId) return
  eventsController?.abort()
  const controller = eventsController = new AbortController()
  const revision = ++eventsGeneration
  eventsLoading.value = true
  eventsError.value = ''
  try {
    const events = await readDiagnosticEvents(client, props.sessionId, props.runId, controller.signal)
    if (!controller.signal.aborted && revision === eventsGeneration) fetchedEvents.value = events
  } catch (cause) {
    if (!controller.signal.aborted && revision === eventsGeneration) {
      eventsError.value = cause instanceof Error ? cause.message : String(cause)
    }
  } finally {
    if (revision === eventsGeneration) eventsLoading.value = false
  }
}

function accept(values: ModelDiagnosticSummary[]) {
  records.value = values
  if (!values.some(item => item.id === selectedId.value)) {
    recordGeneration++
    recordController?.abort()
    recordLoading.value = false
    const newest = [...values].reverse()
    selectedId.value = (newest.find(item => item.error) || newest.find(item => item.purpose !== 'title') || newest[0])?.id || ''
    record.value = null
  }
  // Saved bodies are immutable. New index entries do not reload the currently
  // selected body or interrupt the user's inspection of an earlier request.
  if (selectedId.value && record.value?.id !== selectedId.value && !recordLoading.value) void readRecord()
}

async function load(signal?: AbortSignal, propagate = false) {
  if (!open.value || tab.value !== 'http' || !props.sessionId || !props.runId) return
  indexController?.abort()
  const controller = indexController = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const revision = ++generation
  indexLoading.value = true
  error.value = ''
  try {
    const values = await client.request<ModelDiagnosticSummary[]>(basePath.value, { signal: requestSignal, cache: 'no-store' })
    if (requestSignal.aborted || revision !== generation) return
    accept(values)
    return true
  } catch (cause) {
    if (!requestSignal.aborted && revision === generation) error.value = String(cause)
    if (propagate) throw cause
  } finally { if (revision === generation) indexLoading.value = false }
}

async function readRecord() {
  recordController?.abort()
  const controller = recordController = new AbortController()
  const revision = ++recordGeneration
  const id = selectedId.value
  if (!id) { record.value = null; recordLoading.value = false; return }
  recordLoading.value = true
  error.value = ''
  try {
    const value = await readDiagnosticRecord(client, props.sessionId, props.runId, id, controller.signal)
    if (!controller.signal.aborted && revision === recordGeneration) record.value = value
  } catch (cause) {
    if (!controller.signal.aborted && revision === recordGeneration) error.value = String(cause)
  } finally { if (revision === recordGeneration) recordLoading.value = false }
}

function select(value: unknown) { selectedId.value = String(value); record.value = null; void readRecord() }
function pretty(value: unknown) { return JSON.stringify(value, null, 2) }
type CapturedBody = ModelDiagnosticRecord['exchanges'][number]['request']
function bodyText(body: CapturedBody) { return (body.encoding === 'base64' ? '[base64]\n' : '') + body.content }
function headers(values: Record<string, string[]> = {}) { return Object.entries(values).map(([name, values]) => `${name}: ${values.join(', ')}`).join('\n') }
function requestText(exchange: ModelDiagnosticRecord['exchanges'][number]) {
  const head = [`${exchange.method} ${exchange.url}`, headers(exchange.requestHeaders)].filter(Boolean).join('\n')
  return `${head}\n\n${bodyText(exchange.request)}`
}
function responseText(exchange: ModelDiagnosticRecord['exchanges'][number]) {
  const head = headers(exchange.responseHeaders)
  const body = bodyText(exchange.response)
  return head ? `${head}\n\n${body}` : body
}

const lastStatus = computed(() => {
  const exchanges = record.value?.exchanges || []
  for (let i = exchanges.length - 1; i >= 0; i--) {
    if (exchanges[i]?.status) return `HTTP ${exchanges[i]!.status}`
  }
  return record.value?.error ? t('statusFailed') : '—'
})

const cacheTierSummary = computed(() => {
  const cache = record.value?.cache
  if (!cache?.requestedProcessingTier && !cache?.actualProcessingTier) return ''
  if (cache.requestedProcessingTier && cache.actualProcessingTier && cache.requestedProcessingTier !== cache.actualProcessingTier) {
    return `${cache.requestedProcessingTier} → ${cache.actualProcessingTier}`
  }
  return cache.actualProcessingTier || cache.requestedProcessingTier || ''
})

const rawMetadata = computed(() => {
  if (!record.value) return ''
  const { exchanges, ...metadata } = record.value
  return pretty(metadata)
})
const errorSummary = computed(() => {
  let raw = record.value?.error || ''
  if (!raw) {
    const exchanges = record.value?.exchanges || []
    for (let i = exchanges.length - 1; i >= 0; i--) {
      raw = exchanges[i]?.error || exchanges[i]?.readError || ''
      if (raw) break
    }
  }
  const text = raw.replace(/\s+/g, ' ').trim()
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
})
function count(value?: number) { return value === undefined ? '—' : n(value) }

async function copyDiagnostics(kind: CopyKind) {
  const { sessionId, runId } = props
  const current = kind === 'record' ? record.value : null
  if (copying.value || !open.value || !sessionId || !runId || (kind === 'record' && (!current || current.sessionId !== sessionId || current.runId !== runId))) return
  const controller = copyController = new AbortController()
  const { signal } = controller
  copying.value = kind
  copyError.value = false
  try {
    let text: string
    if (kind === 'record' && current) {
      text = pretty(current)
    } else if (kind === 'events') {
      const events = await readDiagnosticEvents(client, sessionId, runId, signal)
      if (signal.aborted || !open.value || sessionId !== props.sessionId || runId !== props.runId) return
      if (!eventsLoading.value) { fetchedEvents.value = events; eventsError.value = '' }
      text = pretty(eventPayload(runId, events))
    } else {
      const capturedAt = new Date().toISOString()
      const status = serverStatus.value
      // The dialog can be older than the run or the retention window. Start
      // both authoritative reads on this click, not from either tab's preview.
      const [events, modelDiagnostics] = await Promise.all([
        readDiagnosticEvents(client, sessionId, runId, signal),
        readDiagnosticRecords(client, sessionId, runId, signal),
      ])
      if (signal.aborted || !open.value || sessionId !== props.sessionId || runId !== props.runId) return
      if (!eventsLoading.value) { fetchedEvents.value = events; eventsError.value = '' }
      text = JSON.stringify({
        capturedAt,
        vista: status ? {
          version: status.version,
          sourceCommit: status.sourceCommit,
          sourceModified: status.sourceModified,
          hostOS: status.hostOS,
        } : undefined,
        sessionId,
        ...eventPayload(runId, events),
        modelDiagnostics,
      })
    }
    if (signal.aborted || !open.value || sessionId !== props.sessionId || runId !== props.runId) return
    await writeClipboardText(text, t('resultCopyFailed'))
    if (!signal.aborted) notifyResult(t('copiedReply'))
  } catch {
    if (!signal.aborted) copyError.value = true
    // Stop the sibling read if one half of a bundle failed.
    controller.abort()
  } finally {
    if (copyController === controller) {
      copyController = undefined
      copying.value = undefined
    }
  }
}

watch([open, () => props.sessionId, () => props.runId], () => {
  cancelAll()
  copyError.value = false
  fetchedEvents.value = []
  eventsError.value = ''
  if (open.value) void loadRunEvents()
}, { immediate: true })

watch([open, tab, () => props.sessionId, () => props.runId], () => {
  unsubscribe?.(); unsubscribe = undefined
  cancelHttp()
  records.value = []; selectedId.value = ''; record.value = null; error.value = ''
  if (!open.value || !props.sessionId || !props.runId || tab.value !== 'http') return
  let initialized = false
  let through = 0
  unsubscribe = stateSync.subscribe(['diagnostics'], async (_, signal, snapshots, revisions) => {
    const changes = snapshots.diagnostics
    if (!initialized || !changes || changes.after !== through) {
      if (!await load(signal, true)) return
    } else {
      const relevant = changes.records.filter(item => item.sessionId === props.sessionId && item.runId === props.runId)
      if (relevant.length) accept(mergeDiagnosticSummaries(records.value, relevant, props.sessionId, props.runId))
    }
    through = revisions.diagnostics
    initialized = true
  })
})

onScopeDispose(() => { unsubscribe?.(); cancelAll() })
</script>

<template>
  <Modal :open="open" :title="t('traceDebugDetails')" centered :footer="null" :width="840" :style="{ maxWidth: 'calc(100vw - 32px)' }" destroy-on-hidden @cancel="open = false">
    <div class="trace-debug-toolbar">
      <Tabs v-model:active-key="tab" :items="[{ value: 'events', label: t('traceDebugEvents') }, { value: 'http', label: t('traceModelRequests') }]" />
      <div class="trace-debug-toolbar-actions">
        <Button v-if="tab === 'events'" class="icon-button" :title="t('traceCopyEvents')" :aria-label="t('traceCopyEvents')" :disabled="eventsLoading" :aria-disabled="!!copying || undefined" :aria-busy="copying === 'events' || undefined" @click="copyDiagnostics('events')"><IconCopy aria-hidden="true" /></Button>
        <Button :disabled="eventsLoading" :aria-disabled="!!copying || undefined" :aria-busy="copying === 'bundle' || undefined" :title="t('traceCopyBundle')" @click="copyDiagnostics('bundle')"><span v-if="copying === 'bundle'" class="ui-spinner" aria-hidden="true" /><IconFileExport v-else aria-hidden="true" />{{ t('traceCopyBundle') }}</Button>
      </div>
    </div>
    <Alert v-if="copyError" role="alert" type="error" :message="t('resultCopyFailed')" />
    <div v-if="eventsError" class="trace-events-error">
      <Alert type="warning" :message="t('traceEventsUnavailable')" :description="eventsError" />
      <Button :disabled="eventsLoading" @click="loadRunEvents()">{{ t('retry') }}</Button>
    </div>
    <div v-if="tab === 'events'" class="trace-events-panel">
      <p v-if="eventsLoading" class="trace-diagnostic-hint" role="status">{{ t('traceEventsLoading') }}</p>
      <pre class="trace-debug-body">{{ details }}</pre>
    </div>
    <div v-else class="trace-model-diagnostics">
      <p class="trace-diagnostic-hint">{{ t('traceModelRequestsHint') }}</p>
      <div class="trace-diagnostic-controls">
        <label :for="selectId" class="visually-hidden">{{ t('traceSelectRequest') }}</label>
        <Select :id="selectId" :value="selectedId || undefined" :options="options" :aria-label="t('traceSelectRequest')" :placeholder="t('traceSelectRequest')" show-search option-filter-prop="label" @change="select" />
        <Button class="icon-button" :disabled="!record || loading" :title="t('traceCopyRecord')" :aria-label="t('traceCopyRecord')" :aria-disabled="!!copying || undefined" :aria-busy="copying === 'record' || undefined" @click="copyDiagnostics('record')"><IconCopy aria-hidden="true" /></Button>
      </div>
      <Alert v-if="error" type="error" :message="error" role="alert" />
      <Button v-if="error" :disabled="loading" @click="selectedId && !record ? readRecord() : load()">{{ t('retry') }}</Button>
      <v-empty v-if="!loading && !records.length && !error" class="vista-empty-state" :description="t('traceNoModelRequests')" role="status" />
      <div v-if="record" :key="record.id" :data-record-id="record.id" class="trace-model-record" :aria-busy="loading">
        <Alert v-if="record.truncated" type="warning" :message="t('traceCaptureTruncated')" show-icon />
        <h4>{{ t('traceSummary') }}</h4>
        <dl class="trace-diagnostic-summary">
          <div><dt>{{ t('usageStatus') }}</dt><dd>{{ lastStatus }}</dd></div>
          <div><dt>{{ t('traceDuration') }}</dt><dd>{{ n(Math.round(record.durationMs)) }} ms</dd></div>
          <div><dt>{{ t('traceFinishReason') }}</dt><dd>{{ record.finishReason || '—' }}</dd></div>
          <div><dt>{{ t('model') }}</dt><dd><code>{{ record.protocol }}</code> · {{ record.model }}</dd></div>
          <div v-if="errorSummary" class="trace-summary-wide">
            <dt>{{ t('traceDiagnosticError') }}</dt><dd class="trace-diagnostic-warning">{{ errorSummary }}</dd>
          </div>
          <div v-if="record.parsing" class="trace-summary-wide">
            <dt>{{ t('traceParsing') }}</dt>
            <dd>{{ t('traceParsingCounts', { fragments: n(record.parsing.reasoningFragments ?? 0), blocks: n(record.parsing.reasoningBlocks ?? 0), bytes: n(record.parsing.reasoningBytes ?? 0), visible: n(record.parsing.visibleReasoningBytes ?? 0) }) }}
              <template v-if="record.parsing.line !== undefined || record.parsing.event !== undefined"> · {{ t('traceParsingPosition', { line: count(record.parsing.line), event: count(record.parsing.event) }) }}</template>
              <template v-if="record.parsing.reasoningFields?.length"> · <code>{{ record.parsing.reasoningFields.join(', ') }}</code></template>
            </dd>
          </div>
          <template v-if="record.cache">
            <div><dt>{{ t('traceCache') }}</dt><dd :class="{ 'trace-diagnostic-warning': record.cache.cachedDrop }"><code>{{ record.cache.prefixChange }}</code><template v-if="record.cache.firstChangedInput !== undefined"> (#{{ n(record.cache.firstChangedInput) }})</template><template v-if="record.cache.cachedDrop"> · {{ t('traceCacheDrop') }}</template></dd></div>
            <div v-if="record.cache.cachedTokens !== undefined || record.cache.inputTokens !== undefined || record.cache.cacheWriteTokens !== undefined"><dt>{{ t('traceCacheTokens') }}</dt><dd>{{ count(record.cache.cachedTokens) }} / {{ count(record.cache.inputTokens) }}<template v-if="record.cache.cacheWriteTokens !== undefined"> · {{ t('usageCacheWrite') }}: {{ n(record.cache.cacheWriteTokens) }}</template></dd></div>
            <div v-if="cacheTierSummary"><dt>{{ t('processingTierLabel') }}</dt><dd :class="{ 'trace-diagnostic-warning': record.cache.processingTierChanged }">{{ cacheTierSummary }}</dd></div>
          </template>
        </dl>
        <Collapsible class="trace-http-detail trace-record-metadata" :title="t('traceRawRecord')" lazy-mount unmount-on-exit>
          <pre class="trace-model-body">{{ rawMetadata }}</pre>
        </Collapsible>
        <section v-for="(exchange, index) in record.exchanges" :key="index" class="trace-http-exchange">
          <Collapsible class="trace-http-detail trace-http-request" :title="`${t('traceRequest')} ${n(index + 1)} · ${exchange.method} · ${t('traceFileBytes', { bytes: n(exchange.request.bytes) })}`" lazy-mount unmount-on-exit>
            <pre class="trace-model-body">{{ requestText(exchange) }}</pre>
          </Collapsible>
          <Collapsible class="trace-http-detail trace-http-response" :title="`${t('traceResponse')} · HTTP ${exchange.status || '—'} · ${t('traceFileBytes', { bytes: n(exchange.response.bytes) })}`" lazy-mount unmount-on-exit>
            <pre class="trace-model-body">{{ responseText(exchange) }}</pre>
          </Collapsible>
          <Collapsible class="trace-http-detail trace-http-timings" :title="t('traceReceiveTimings')" lazy-mount unmount-on-exit>
            <pre class="trace-model-body">{{ pretty({ startedMs: exchange.startedMs, headersMs: exchange.headersMs, durationMs: exchange.durationMs, requestBytes: exchange.request.bytes, responseBytes: exchange.response.bytes, requestTruncated: exchange.request.truncated, responseTruncated: exchange.response.truncated, eof: exchange.eof, readError: exchange.readError, error: exchange.error, timingsTruncated: exchange.timingsTruncated, chunks: exchange.chunks }) }}</pre>
          </Collapsible>
        </section>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.trace-debug-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:8px}
.trace-debug-toolbar :deep(.ui-tabs){margin-bottom:0}
.trace-debug-toolbar-actions{display:flex;align-items:center;gap:8px;flex:none}
.trace-events-panel{display:flex;flex-direction:column;gap:10px}
.trace-events-error{display:flex;flex-direction:column;align-items:flex-start;gap:8px}
.trace-debug-body,.trace-model-body{margin:0;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.6;color:var(--text-secondary)}
.trace-debug-body,.trace-model-diagnostics{max-height:calc(var(--viewport-height) * .62);overflow:auto}
.trace-diagnostic-hint{color:var(--muted);margin:0 0 12px}
.trace-diagnostic-controls{display:flex;gap:8px;margin-bottom:12px}
.trace-diagnostic-controls :deep(.ui-select){flex:1;min-width:0}
.trace-diagnostic-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px 16px;margin:0 0 12px;padding:10px 12px;background:var(--surface-subtle);border:1px solid var(--border);border-radius:8px;font-size:14px}
.trace-diagnostic-summary > div{min-width:0}
.trace-diagnostic-summary dt{color:var(--muted);font-size:12px;margin:0 0 2px}
.trace-diagnostic-summary dd{margin:0;color:var(--text);overflow-wrap:anywhere}
.trace-summary-wide{grid-column:1/-1}
.trace-diagnostic-summary .trace-diagnostic-warning{color:var(--danger);font-weight:500}
.trace-model-record h4{margin:16px 0 8px}
.trace-model-body{padding:12px;background:var(--surface-subtle);border:1px solid var(--border);border-radius:8px;max-height:calc(var(--viewport-height) * .45)}
.trace-http-exchange{margin-top:8px;padding-top:8px;border-top:1px solid var(--border)}
.trace-http-detail :deep(.ui-collapsible-trigger){color:var(--text-secondary);padding-block:6px}
.trace-model-record :deep(.ui-alert){margin-top:12px}
</style>
