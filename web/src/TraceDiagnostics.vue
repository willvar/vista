<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Empty as VEmpty, Alert, Button, Collapsible, Modal, Select, Tabs } from './ui'
import { IconCopy, IconFileExport } from '@tabler/icons-vue'
import type { StreamEvent, ModelDiagnosticRecord, ModelDiagnosticSummary } from '@vista/client'
import { buildRunTrace, buildTraceAgentHierarchy } from './state/runTrace'
import { mergeDiagnosticSummaries, readDiagnosticEvents } from './client/modelDiagnostics'
import { useWorkspace } from './composables/useWorkspace'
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
const record = ref<ModelDiagnosticRecord | null>(null)
const indexLoading = ref(false)
const recordLoading = ref(false)
const bundleBusy = ref(false)
const bundleError = ref(false)
const loading = computed(() => indexLoading.value || recordLoading.value)
const error = ref('')
const fetchedEvents = shallowRef<StreamEvent[]>([])
const eventsLoading = ref(false)
const eventsError = ref('')
let indexController: AbortController | undefined
let recordController: AbortController | undefined
let eventsController: AbortController | undefined
let bundleController: AbortController | undefined
let generation = 0
let recordGeneration = 0
let eventsGeneration = 0
let unsubscribe: (() => void) | undefined

const basePath = computed(() => `/sessions/${encodeURIComponent(props.sessionId)}/runs/${encodeURIComponent(props.runId)}/diagnostics`)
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
const agents = computed(() => buildTraceAgentHierarchy(buildRunTrace(runEvents.value, {
  runId: props.runId,
  active: !runEvents.value.some(event => event.kind === 'run_finished'),
}).tasks))
const eventPayload = computed(() => ({
  runId: props.runId,
  synchronization: conversation.syncDiagnostics.value,
  agents: agents.value.map(({ task, number, depth, parentId }) => ({
    id: task.id, number, depth, parentId, status: task.status, modelId: task.modelId, reasoningEffort: task.reasoningEffort,
  })),
  events: runEvents.value,
}))
const details = computed(() => open.value ? JSON.stringify(eventPayload.value, null, 2) : '')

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
  bundleController?.abort()
  bundleBusy.value = false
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
    const values = await client.request<ModelDiagnosticSummary[]>(basePath.value, { signal: requestSignal })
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
    const value = await client.request<ModelDiagnosticRecord>(`${basePath.value}/${encodeURIComponent(id)}`, { signal: controller.signal })
    if (!controller.signal.aborted && revision === recordGeneration) record.value = value
  } catch (cause) {
    if (!controller.signal.aborted && revision === recordGeneration) error.value = String(cause)
  } finally { if (revision === recordGeneration) recordLoading.value = false }
}

function select(value: unknown) { selectedId.value = String(value); record.value = null; void readRecord() }
function pretty(value: unknown) { return JSON.stringify(value, null, 2) }
function requestBody(content: string) { try { return pretty(JSON.parse(content)) } catch { return content } }
function headers(values: Record<string, string[]> = {}) { return Object.entries(values).map(([name, values]) => `${name}: ${values.join(', ')}`).join('\n') }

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

async function copyRecord() {
  const revision = recordGeneration
  try {
    await navigator.clipboard.writeText(pretty(record.value))
    if (open.value && revision === recordGeneration) notifyResult(t('copiedReply'))
  } catch (cause) {
    if (open.value && revision === recordGeneration) { error.value = String(cause); notifyResult(t('resultCopyFailed'), 'error') }
  }
}

async function copyEvents() {
  try {
    await navigator.clipboard.writeText(details.value)
    if (open.value) notifyResult(t('copiedReply'))
  } catch {
    if (open.value) notifyResult(t('resultCopyFailed'), 'error')
  }
}

async function copyBundle() {
  if (bundleBusy.value || eventsLoading.value || eventsError.value || !open.value || !props.sessionId || !props.runId) return
  const controller = bundleController = new AbortController()
  const { signal } = controller
  bundleBusy.value = true
  bundleError.value = false
  try {
    // Use the live index when inspecting HTTP. Otherwise take a single index
    // snapshot for this export. Never substitute a summary for a missing body.
    const path = basePath.value
    const summaries = tab.value === 'http' && records.value.length && !error.value ? records.value
      : await client.request<ModelDiagnosticSummary[]>(path, { signal })
    const loadedRecords: ModelDiagnosticRecord[] = []
    for (const item of summaries) {
      signal.throwIfAborted()
      const body = record.value?.id === item.id ? record.value
        : await client.request<ModelDiagnosticRecord>(`${path}/${encodeURIComponent(item.id)}`, { signal })
      if (body?.id !== item.id || body.runId !== props.runId || body.sessionId !== props.sessionId || !('exchanges' in body)) {
        throw new Error('Invalid diagnostic record')
      }
      loadedRecords.push(body)
    }
    signal.throwIfAborted()
    const bundle = {
      capturedAt: new Date().toISOString(),
      vista: serverStatus.value ? {
        version: serverStatus.value.version,
        sourceCommit: serverStatus.value.sourceCommit,
        sourceModified: serverStatus.value.sourceModified,
        hostOS: serverStatus.value.hostOS,
      } : undefined,
      sessionId: props.sessionId,
      ...eventPayload.value,
      modelDiagnostics: loadedRecords,
    }
    await navigator.clipboard.writeText(JSON.stringify(bundle))
    if (!signal.aborted) notifyResult(t('copiedReply'))
  } catch {
    if (!signal.aborted) bundleError.value = true
  } finally {
    if (bundleController === controller) bundleBusy.value = false
  }
}

watch([open, () => props.sessionId, () => props.runId], () => {
  cancelAll()
  bundleError.value = false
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
        <Button v-if="tab === 'events'" class="icon-button" :title="t('traceCopyEvents')" :aria-label="t('traceCopyEvents')" :disabled="eventsLoading || !!eventsError" @click="copyEvents"><IconCopy aria-hidden="true" /></Button>
        <Button :loading="bundleBusy" :disabled="bundleBusy || loading || eventsLoading || !!eventsError" :title="t('traceCopyBundle')" @click="copyBundle"><IconFileExport aria-hidden="true" />{{ t('traceCopyBundle') }}</Button>
      </div>
    </div>
    <Alert v-if="bundleError" role="alert" type="error" :message="t('resultCopyFailed')" />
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
        <Button class="icon-button" :disabled="!record || loading" :title="t('traceCopyRecord')" :aria-label="t('traceCopyRecord')" @click="copyRecord"><IconCopy aria-hidden="true" /></Button>
      </div>
      <Alert v-if="error" type="error" :message="error" role="alert" />
      <Button v-if="error" :disabled="loading" @click="selectedId && !record ? readRecord() : load()">{{ t('retry') }}</Button>
      <v-empty v-if="!loading && !records.length && !error" class="vista-empty-state" :description="t('traceNoModelRequests')" role="status" />
      <div v-if="record" class="trace-model-record" :aria-busy="loading">
        <Alert v-if="record.truncated" type="warning" :message="t('traceCaptureTruncated')" show-icon />
        <Alert v-if="record.error" type="error" :message="record.error" />
        <h4>{{ t('traceSummary') }}</h4>
        <dl class="trace-diagnostic-summary">
          <div><dt>Status</dt><dd>{{ lastStatus }}</dd></div>
          <div><dt>Duration</dt><dd>{{ Math.round(record.durationMs) }} ms</dd></div>
          <div><dt>Finish</dt><dd>{{ record.finishReason || '—' }}</dd></div>
          <div><dt>Model</dt><dd><code>{{ record.protocol }}</code> · {{ record.model }}</dd></div>
          <template v-if="record.cache">
            <div><dt>{{ t('traceCache') }}</dt><dd :class="{ 'trace-cache-drop': record.cache.cachedDrop }"><code>{{ record.cache.prefixChange }}</code><template v-if="record.cache.cachedDrop"> · drop</template><template v-if="record.cache.firstChangedInput !== undefined"> (#{{ record.cache.firstChangedInput }})</template></dd></div>
            <div v-if="record.cache.cachedTokens !== undefined || record.cache.inputTokens !== undefined"><dt>Tokens</dt><dd>{{ record.cache.cachedTokens !== undefined ? n(record.cache.cachedTokens) : '—' }} / {{ record.cache.inputTokens !== undefined ? n(record.cache.inputTokens) : '—' }}<template v-if="record.cache.cacheWriteTokens !== undefined"> (+{{ n(record.cache.cacheWriteTokens) }} write)</template></dd></div>
            <div v-if="cacheTierSummary"><dt>Tier</dt><dd :class="{ 'trace-cache-drop': record.cache.processingTierChanged }">{{ cacheTierSummary }}</dd></div>
          </template>
        </dl>
        <h4>{{ t('traceParsing') }}</h4>
        <pre class="trace-model-body">{{ pretty({ id: record.id, provider: record.provider, protocol: record.protocol, model: record.model, purpose: record.purpose, taskId: record.taskId, turn: record.turn, durationMs: record.durationMs, finishReason: record.finishReason, parsing: record.parsing, cache: record.cache }) }}</pre>
        <section v-for="(exchange, index) in record.exchanges" :key="index" class="trace-http-exchange">
          <h4>{{ t('traceRequest') }} {{ index + 1 }}</h4>
          <pre class="trace-model-body">{{ exchange.method }} {{ exchange.url }}
{{ headers(exchange.requestHeaders) }}

{{ requestBody(exchange.request.content) }}</pre>
          <h4>{{ t('traceResponse') }} · HTTP {{ exchange.status || '—' }}</h4>
          <pre class="trace-model-body">{{ headers(exchange.responseHeaders) }}

{{ exchange.response.encoding === 'base64' ? '[base64]\n' : '' }}{{ exchange.response.content }}</pre>
          <Collapsible class="trace-http-timings" :title="t('traceReceiveTimings')">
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
.trace-cache-drop{color:var(--danger,#d93025);font-weight:500}
.trace-model-record h4{margin:16px 0 8px}
.trace-model-body{padding:12px;background:var(--surface-subtle);border:1px solid var(--border);border-radius:8px;max-height:calc(var(--viewport-height) * .45)}
.trace-http-timings{margin-top:12px}
.trace-http-timings :deep(.ui-collapsible-trigger){color:var(--text-secondary);padding:4px 0}
.trace-model-record :deep(.ui-alert){margin-top:12px}
</style>
