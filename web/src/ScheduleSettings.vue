<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { FieldInput, FieldLabel, FieldRoot, FieldTextarea } from '@ark-ui/vue/field'
import type { RouteLocationNormalized } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { VistaAPIError, needsFullMessageText, type OutputView, type ScheduleRule, type ScheduleRun, type ScheduleRunResult, type ScheduleSnapshot, type ScheduleSummary } from '@vista/client'
import { IconHistory, IconPencil, IconPlayerPlay, IconPlayerStop } from '@tabler/icons-vue'
import { Alert, Button, Empty, InputNumber, Modal, Select, Switch } from './ui'
import MessageMarkdown from './MessageMarkdown.vue'
import ScheduleClockInput from './ScheduleClockInput.vue'
import ScheduleDateTimeInput from './ScheduleDateTimeInput.vue'
import { scheduleClock, scheduleDateTime } from './state/scheduleTiming'
import { configuredConversationModel, visibleModels } from './state/modelVisibility'
import { hostCapabilities } from './state/hostCapabilities'
import { consumeMobileBack } from './ui/mobileBack'
import { notifyResult } from './ui/resultToast'
import { useWorkspace } from './composables/useWorkspace'
import { useStateQuery } from './composables/useStateQuery'
import { useRouteLayer } from './composables/routeLayers'
import { modelPickerOptions } from './composables/usePresentation'
import { workspaceIdPattern, routeWorkspaceId } from './client/workspaceScope'

const { t, locale } = useI18n({ useScope: 'global' })
const mobileServiceHint = hostCapabilities.iosApp ? 'scheduleIOSHint' : hostCapabilities.androidApp ? 'scheduleAndroidHint' : undefined
const { client, stateSync, stateConnection, modelsReady, modelCatalog, modelLabel, settingProviderName, workspaceId, pathInWorkspace } = useWorkspace()
const inScope = (route: RouteLocationNormalized) => route.name === 'settings-schedules' && routeWorkspaceId(route.params) === workspaceId
const editorLayer = useRouteLayer('schedule-editor', inScope)
const historyLayer = useRouteLayer('schedule-history', inScope)
const resultLayer = useRouteLayer('schedule-result', inScope)
const validId = new RegExp(`^${workspaceIdPattern}$`)
const { data, loading, error, refresh } = useStateQuery<ScheduleSnapshot>(client, stateSync, '/schedules', ['schedules'], Infinity, point => point.schedules)
const items = computed(() => data.value?.items ?? [])
const actionError = ref('')
const busy = ref(false)
const lifetime = new AbortController()
onScopeDispose(() => lifetime.abort())

const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
function format(at: number, timing?: ScheduleRule) {
  const timeZone = timing?.kind === 'interval' ? undefined : timing?.timezone
  const options: Intl.DateTimeFormatOptions = timeZone
    ? { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short', timeZone }
    : { dateStyle: 'medium', timeStyle: 'short' }
  return new Intl.DateTimeFormat(locale.value, options).format(at)
}
const kindOptions = computed(() => [
  { value: 'daily', label: t('scheduleDaily') }, { value: 'weekly', label: t('scheduleWeekly') },
  { value: 'interval', label: t('scheduleInterval') }, { value: 'once', label: t('scheduleOnce') },
])
const days = computed(() => Array.from({ length: 7 }, (_, day) => ({
  value: day, label: new Intl.DateTimeFormat(locale.value, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2024, 0, 7 + day)),
})))
// The rule is wall time in the saved zone, even on a different device or while paused.
function ruleLabel(rule: ScheduleRule) {
  if (rule.kind === 'interval') return t('scheduleEveryMinutes', { count: rule.minutes })
  const time = scheduleClock(rule.time)
  const clock = time.length === 8 && time.endsWith(':00') ? time.slice(0, 5) : time
  const zone = rule.timezone === deviceZone() ? '' : ` · ${rule.timezone}`
  if (rule.kind === 'once') return `${t('scheduleOnce')} ${scheduleDateTime(rule.at).replace('T', ' ')}${zone}`
  if (rule.kind === 'daily') return `${t('scheduleDaily')} ${clock}${zone}`
  const day = new Intl.DateTimeFormat(locale.value, { weekday: 'short', timeZone: 'UTC' }).format(Date.UTC(2024, 0, 7 + (rule.weekday ?? 0)))
  return t('scheduleEveryWeekday', { day, time: clock }) + zone
}
const models = computed(() => visibleModels(modelCatalog.value))
const defaultModelKey = computed(() => configuredConversationModel(modelCatalog.value))
const modelName = (key: string) => modelCatalog.value.models.find(model => model.key === key)?.modelName || key
const modelOptions = computed(() => {
  const value = editor.value?.modelKey
  const unavailable = value && !models.value.some(model => model.key === value) ? [{ value, label: modelName(value), disabled: true }] : []
  return [{ value: '', label: t('scheduleDefaultModel'), disabled: !editor.value?.id && !defaultModelKey.value }, ...unavailable,
    ...modelPickerOptions(models.value, locale.value, settingProviderName, model => modelLabel(model))]
})
const runLabels: Record<ScheduleRun['state'], string> = {
  queued: 'scheduleQueued', running: 'running', waiting_reply: 'awaitingAnswer', succeeded: 'statusSucceeded',
  failed: 'executionFailed', interrupted: 'statusInterrupted', cancelled: 'scheduleStopped', missed: 'scheduleMissed',
}
function active(run?: ScheduleRun) { return run && ['queued', 'running'].includes(run.state) }
function runLabel(run: ScheduleRun) { return t(run.reason === 'timeout' ? 'scheduleTimeout' : run.reason === 'model' ? 'scheduleModelUnavailable' : runLabels[run.state]) }
function runTone(run: ScheduleRun) {
  if (run.reason === 'model' || run.reason === 'timeout' || run.state === 'failed') return 'failed'
  if (active(run)) return 'active'
  if (run.state === 'succeeded') return 'success'
  return 'attention'
}
function problem(cause: unknown) {
  return cause instanceof VistaAPIError && cause.status === 409 ? t('scheduleConflict') : String(cause)
}

type Editor = { id: string; revision: number; name: string; prompt: string; modelKey: string; rule: ScheduleRule }
const editor = ref<Editor>()
const editorTitle = ref('scheduleNew')
const editorError = ref('')
const editorLoading = ref(false)
const saving = ref(false)
const preview = ref<number>()
const previewError = ref('')
const rule = computed<ScheduleRule | undefined>(() => {
  if (editorLayer.current.value === undefined) return
  const timing = editor.value?.rule
  if (!timing) return
  const { kind, timezone } = timing
  switch (kind) {
    case 'once': return { kind, timezone, at: scheduleDateTime(timing.at) }
    case 'interval': return { kind, timezone, minutes: timing.minutes }
    case 'daily': return { kind, timezone, time: scheduleClock(timing.time) }
    case 'weekly': return { kind, timezone, time: scheduleClock(timing.time), weekday: timing.weekday ?? 1 }
  }
})
const inputError = computed(() => {
  const draft = editor.value?.rule, current = rule.value
  if (!draft || !current) return ''
  if (current.kind === 'once') return draft.at && !current.at ? t('scheduleDateTimeFormat') : ''
  if (current.kind === 'daily' || current.kind === 'weekly') return draft.time && !current.time ? t('scheduleInvalidClock') : ''
  return ''
})
const editorStale = computed(() => !!editor.value?.id && items.value.some(item => item.id === editor.value?.id && item.revision !== editor.value?.revision))
const modelAvailable = computed(() => modelsReady.value && models.value.some(model => model.key === (editor.value?.modelKey || defaultModelKey.value)))
// A new task is enabled immediately. Keep existing tasks editable if their model goes away.
const canSave = computed(() => !saving.value && !editorStale.value && !!editor.value?.name.trim() && !!editor.value.prompt.trim() && preview.value !== undefined
  && (!!editor.value.id || modelAvailable.value))
watch(editorLayer.current, async (id, _, cleanup) => {
  if (id === undefined) return // Keep content stable during the closing animation.
  editor.value = undefined
  editorTitle.value = id ? 'edit' : 'scheduleNew'
  editorError.value = ''
  editorLoading.value = false
  actionError.value = ''
  const defaults = { time: '09:00', minutes: 60, weekday: 1 }
  if (!id) {
    editor.value = { id, revision: 0, name: '', prompt: '', modelKey: '', rule: { kind: 'daily', timezone: deviceZone(), ...defaults } }
    return
  }
  if (!validId.test(id)) { editorLayer.drop(); return }
  const owner = new AbortController()
  cleanup(() => owner.abort())
  editorLoading.value = true
  try {
    // Editing preserves the original timezone even on a device in another zone.
    const saved = await client.request<Editor>(`/schedules/${id}`, { signal: owner.signal })
    if (!owner.signal.aborted) editor.value = { ...saved, rule: { ...defaults, ...saved.rule, weekday: saved.rule.kind === 'weekly' ? saved.rule.weekday ?? 0 : 1 } }
  } catch (cause) { if (!owner.signal.aborted) editorError.value = problem(cause) }
  finally { if (!owner.signal.aborted) editorLoading.value = false }
}, { immediate: true })
watch(() => JSON.stringify(rule.value), (_, __, cleanup) => {
  if (editorLayer.current.value === undefined) return
  preview.value = undefined; previewError.value = ''
  const timing = rule.value, id = editor.value?.id
  if (!timing || (timing.kind === 'once' ? !timing.at : timing.kind === 'interval' ? !timing.minutes : !timing.time)) return
  const owner = new AbortController()
  const timer = setTimeout(async () => {
    try {
      const response = await client.request<{ nextAt: number }>('/schedules/preview', {
        method: 'POST', body: JSON.stringify({ rule: timing, id }), signal: owner.signal,
      })
      if (!owner.signal.aborted) preview.value = response.nextAt
    } catch (cause) {
      if (!owner.signal.aborted) previewError.value = cause instanceof VistaAPIError && cause.status === 400 ? t('scheduleInvalidTiming') : problem(cause)
    }
  }, 240)
  cleanup(() => { owner.abort(); clearTimeout(timer) })
})
editorLayer.onLeave(() => !saving.value)
async function save() {
  const form = editor.value, timing = rule.value
  if (!form || !timing || !canSave.value) return
  const close = editorLayer.captureClose()
  saving.value = true; editorError.value = ''
  try {
    const { id, name, prompt, modelKey, revision } = form
    await client.request(id ? `/schedules/${id}` : '/schedules', {
      method: id ? 'PUT' : 'POST', body: JSON.stringify({ name, prompt, modelKey, rule: timing, revision }), signal: lifetime.signal,
    })
  } catch (cause) {
    if (!lifetime.signal.aborted) editorError.value = problem(cause)
    return
  } finally { saving.value = false }
  close()
}
async function act(item: ScheduleSummary, action: 'pause' | 'resume' | 'run-now' | 'stop') {
  if (busy.value) return
  busy.value = true; actionError.value = ''
  try {
    await client.request(`/schedules/${item.id}/${action}`, {
      method: 'POST', body: JSON.stringify(action === 'run-now' ? { requestId: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('') } : action === 'stop' ? { occurrenceId: item.latest?.id } : { revision: item.revision }), signal: lifetime.signal,
    })
    if (!lifetime.signal.aborted) notifyResult(t({ pause: 'schedulePaused', resume: 'resultScheduleResumed', 'run-now': 'resultScheduleRunQueued', stop: 'resultScheduleRunCanceled' }[action]))
  } catch (cause) { if (!lifetime.signal.aborted) actionError.value = problem(cause) }
  finally { busy.value = false }
}

const historyId = historyLayer.current
const historyItem = computed(() => items.value.find(item => item.id === historyId.value))
const history = shallowRef<ScheduleRun[]>([])
const before = ref(0), historyReady = ref(false), historyLoading = ref(false), historyError = ref('')
let historyOwner: AbortController | undefined
onScopeDispose(() => historyOwner?.abort())
function mergeLatest(rows: ScheduleRun[], latest?: ScheduleRun) {
  if (!latest) return rows
  if (rows.some(run => run.id === latest.id)) return rows.map(run => run.id === latest.id ? latest : run)
  return [latest, ...rows]
}
watch(() => historyItem.value?.latest, latest => { history.value = mergeLatest(history.value, latest) })
async function readHistory(older = false) {
  historyOwner?.abort()
  const owner = historyOwner = new AbortController()
  const id = historyId.value
  if (!id) return
  historyLoading.value = true; historyError.value = ''
  try {
    const result = await client.request<{ items: ScheduleRun[]; nextBefore: number }>(`/schedules/${id}/history${older ? `?before=${before.value}` : ''}`, { signal: owner.signal })
    if (!owner.signal.aborted && id === historyId.value) {
      const rows = older ? [...history.value, ...result.items.filter(run => !history.value.some(saved => saved.id === run.id))] : result.items
      history.value = mergeLatest(rows, historyItem.value?.latest)
      before.value = result.nextBefore
      historyReady.value = true
    }
  } catch (cause) { if (!owner.signal.aborted) historyError.value = problem(cause) }
  finally { if (historyOwner === owner) historyLoading.value = false }
}
watch(historyId, id => {
  historyOwner?.abort()
  if (id === undefined) return
  if (!validId.test(id)) { historyLayer.drop(); return }
  history.value = []; historyReady.value = false; before.value = 0; actionError.value = ''
  void readHistory()
}, { immediate: true })

const resultId = resultLayer.current
const result = shallowRef<ScheduleRunResult>()
const resultLoading = ref(false), resultError = ref(''), resultMore = ref(false)
const leavingResult = ref(false)
let resultOwner: AbortController | undefined
onScopeDispose(() => resultOwner?.abort())
async function readResult(more = false) {
  const id = historyId.value, occurrence = resultId.value
  if (!id || !occurrence) return
  resultOwner?.abort()
  const owner = resultOwner = new AbortController()
  resultLoading.value = true; resultError.value = ''
  const previous = more ? result.value : undefined
  resultMore.value = !!previous?.nextAfter
  try {
    const page = await client.request<ScheduleRunResult>(`/schedules/${id}/history/${occurrence}/result${previous?.nextAfter ? `?after=${previous.nextAfter}` : ''}`, { signal: owner.signal })
    // Fetch full bodies only for the selected run's saved replies that exceed
    // the inline preview, using the conversation's existing read-only API.
    const replies = await Promise.all(page.replies.map(async reply => {
      if (!page.run.sessionId || !needsFullMessageText(reply)) return reply
      const session = encodeURIComponent(page.run.sessionId)
      const run = encodeURIComponent(reply.runId)
      const output = await client.request<OutputView>(`/sessions/${session}/runs/${run}/model-output?turn=${reply.outputTurn}&full=1`, { signal: owner.signal })
      if (new TextEncoder().encode(output.content).length !== reply.outputBytes) throw new Error(t('scheduleResultIncomplete'))
      return { ...reply, content: output.content }
    }))
    if (!owner.signal.aborted) result.value = { ...page, replies: [...(previous?.replies ?? []), ...replies] }
  } catch (cause) { if (!owner.signal.aborted) resultError.value = problem(cause) }
  finally { if (resultOwner === owner) resultLoading.value = false }
}
watch([historyId, resultId], ([id, occurrence]) => {
  resultOwner?.abort()
  if (occurrence === undefined) return // Keep the content during the close transition.
  if (!id || !validId.test(id) || !validId.test(occurrence)) { resultLayer.drop(); return }
  result.value = undefined
  void readResult()
}, { immediate: true })
// A visible, still-running occurrence gets one new read if the existing
// schedule stream reports a state change. No polling or new stream.
watch(() => {
  const latest = historyItem.value?.latest
  return latest && latest.id === resultId.value ? latest.state : undefined
}, (state, previous) => { if (state && previous && state !== previous) void readResult() })
async function openResultConversation() {
  const id = result.value?.run.sessionId
  if (!id || leavingResult.value) return
  leavingResult.value = true
  try {
    // Consume the result layer. The workspace exit can move focus out of
    // this dialog before the route commits; ignore dismissal during the exit.
    await resultLayer.complete({ path: pathInWorkspace(`/sessions/${id}`), query: { history: '1' } })
  } finally { leavingResult.value = false }
}

defineExpose({ headerAction: computed(() => historyId.value ? undefined : {
  label: 'scheduleNew', run: () => editorLayer.open(), disabled: busy.value, loading: false,
}) })
</script>

<template>
  <section class="settings-content schedules-content">
    <template v-if="historyId">
      <div class="schedule-heading">
        <h2>{{ historyItem?.name }} · {{ t('scheduleHistory') }}</h2>
        <Button @click="!consumeMobileBack() && historyLayer.close()">{{ t('scheduledTasks') }}</Button>
      </div>
      <Alert v-if="historyError" type="error" role="alert" :message="historyError" />
      <p v-else-if="historyLoading && !history.length" role="status">{{ t('uiLoading') }}</p>
      <Empty v-else-if="historyReady && !history.length" :description="t('scheduleNoHistory')" />
      <ul class="schedule-list">
        <li v-for="run in history" :key="run.id" class="schedule-row">
          <div><strong :id="`schedule-run-time-${run.id}`">{{ format(run.dueAt, historyItem?.rule) }}</strong><p>{{ runLabel(run) }}</p></div>
          <Button :aria-describedby="`schedule-run-time-${run.id}`" @click="resultLayer.open(run.id)">{{ t('scheduleViewResult') }}</Button>
        </li>
      </ul>
      <Button v-if="historyError" @click="readHistory(!!before)">{{ t('retry') }}</Button>
      <Button v-else-if="before" :disabled="historyLoading" @click="readHistory(true)">{{ t('scheduleOlder') }}</Button>
    </template>
    <template v-else>
      <div class="settings-toolbar"><p>{{ t(mobileServiceHint || 'scheduleServiceHint') }}</p></div>
      <Alert v-if="error || actionError" type="error" role="alert" :message="error || actionError" />
      <Button v-if="error" @click="refresh">{{ t('retry') }}</Button>
      <p v-else-if="loading && !items.length" role="status">{{ t('uiLoading') }}</p>
      <Empty v-else-if="data && !items.length" :description="t('scheduleEmpty')" />
      <ul class="schedule-list schedule-plans">
        <li v-for="item in items" :key="item.id" :data-schedule-id="item.id" class="schedule-row settings-card"
          :class="{ 'settings-card-off': !item.enabled }">
          <div class="settings-card-heading">
            <div class="settings-card-title">
              <h2>{{ item.name }}</h2>
              <small class="settings-card-tag">{{ ruleLabel(item.rule) }}</small>
            </div>
            <Switch :checked="item.enabled" :aria-label="t('scheduleToggle', { name: item.name })"
              :disabled="busy || (!item.enabled && !!active(item.latest))" @update:checked="act(item, $event ? 'resume' : 'pause')" />
          </div>
          <div class="schedule-status">
            <span class="schedule-summary" :class="{ 'schedule-blocked': item.blocked === 'model' }">
              {{ !item.enabled ? t(item.blocked === 'model' ? 'scheduleModelUnavailable' : 'schedulePaused') : item.nextAt ? t('scheduleNext', { time: format(item.nextAt, item.rule) }) : t('scheduleNoNext') }}
            </span>
            <span v-if="item.latest" class="schedule-latest" :data-tone="runTone(item.latest)">{{ t('scheduleLatest', { status: runLabel(item.latest) }) }}</span>
          </div>
          <div class="settings-card-actions schedule-actions">
            <Button v-if="item.latest?.state === 'queued'" danger :disabled="busy" @click="act(item, 'stop')"><IconPlayerStop aria-hidden="true" />{{ t('scheduleCancelQueued') }}</Button>
            <Button v-else :disabled="busy || !!active(item.latest)" @click="act(item, 'run-now')"><IconPlayerPlay aria-hidden="true" />{{ t('scheduleRunNow') }}</Button>
            <Button :disabled="busy" @click="historyLayer.open(item.id)"><IconHistory aria-hidden="true" />{{ t('scheduleHistory') }}</Button>
            <Button class="settings-card-end" variant="text" :disabled="busy" @click="editorLayer.open(item.id)"><IconPencil aria-hidden="true" />{{ t('edit') }}</Button>
          </div>
        </li>
      </ul>
    </template>
  </section>
  <Modal mobile-page :mobile-page-exit="resultLayer.pageExit" :open="historyId !== undefined && resultId !== undefined"
    class="schedule-result-modal" :width="660" :z-index="1100" :title="t('scheduleResultTitle')" :close-label="t('close')"
    :mask-closable="!leavingResult" :keyboard="!leavingResult" :close-disabled="leavingResult"
    destroy-on-hidden @cancel="!leavingResult && resultLayer.close()">
    <div class="schedule-result-content" :aria-busy="resultLoading">
      <p v-if="result" class="schedule-note">
        <template v-if="historyItem?.name">{{ historyItem.name }} · </template>{{ format(result.run.dueAt, historyItem?.rule) }} · {{ runLabel(result.run) }}
      </p>
      <Alert v-if="resultError" type="error" role="alert" :message="resultError" />
      <p v-else-if="resultLoading && !result" role="status">{{ t('uiLoading') }}</p>
      <Empty v-else-if="result && !result.replies.length" :description="t('scheduleNoReply')" />
      <MessageMarkdown v-for="reply in result?.replies" :key="reply.id" :content="reply.content"
        role="assistant" :session-id="result?.run.sessionId" allow-html-reply />
      <Button v-if="resultError" @click="readResult(resultMore)">{{ t('retry') }}</Button>
      <Button v-else-if="result?.nextAfter" :disabled="resultLoading" @click="readResult(true)">{{ t('scheduleMoreReplies') }}</Button>
    </div>
    <template #footer>
      <Button v-if="result?.run.sessionId" variant="link" class="schedule-original" :disabled="leavingResult" @click="openResultConversation">{{ t('scheduleOpenConversation') }}</Button>
      <Button :disabled="leavingResult" @click="resultLayer.close">{{ t('close') }}</Button>
    </template>
  </Modal>
  <Modal mobile-page :mobile-page-exit="editorLayer.pageExit" :open="editorLayer.current.value !== undefined" class="schedule-editor-modal" :z-index="1100" :title="t(editorTitle)"
    :mask-closable="false" :keyboard="!saving" :close-disabled="saving" destroy-on-hidden @cancel="editorLayer.close">
    <Alert v-if="editorError || editorStale" type="error" :message="editorError || t('scheduleConflict')" />
    <p v-if="editorLoading" role="status">{{ t('uiLoading') }}</p>
    <form v-if="editor" id="schedule-form" class="schedule-editor" @submit.prevent="save">
      <p v-if="mobileServiceHint" class="schedule-summary">{{ t(mobileServiceHint) }}</p>
      <FieldRoot id="schedule-name" class="schedule-field" required :disabled="saving">
        <FieldLabel>{{ t('scheduleName') }}</FieldLabel>
        <FieldInput v-model="editor.name" class="ui-input" maxlength="200" />
      </FieldRoot>
      <FieldRoot id="schedule-message" class="schedule-field" required :disabled="saving">
        <FieldLabel>{{ t('scheduleMessage') }}</FieldLabel>
        <FieldTextarea v-model="editor.prompt" class="ui-input ui-textarea" :rows="3" />
      </FieldRoot>
      <div class="schedule-fields">
        <FieldRoot id="schedule-kind" class="schedule-field" :disabled="saving">
          <FieldLabel>{{ t('scheduleTiming') }}</FieldLabel>
          <Select id="schedule-kind" :value="editor.rule.kind" :options="kindOptions" :disabled="saving"
            @update:value="value => { if (editor && value) editor.rule.kind = value as ScheduleRule['kind'] }" />
        </FieldRoot>
        <FieldRoot v-if="editor.rule.kind === 'interval'" id="schedule-minutes" class="schedule-field" :disabled="saving">
          <FieldLabel>{{ t('scheduleMinutes') }}</FieldLabel>
          <InputNumber id="schedule-minutes" :value="editor.rule.minutes" :min="1" :max="525600" :precision="0" :disabled="saving"
            @update:value="value => { if (editor) editor.rule.minutes = value ?? undefined }" />
        </FieldRoot>
        <template v-else>
          <FieldRoot v-if="editor.rule.kind === 'weekly'" id="schedule-day" class="schedule-field" :disabled="saving">
            <FieldLabel>{{ t('scheduleWeekday') }}</FieldLabel>
            <Select id="schedule-day" :value="editor.rule.weekday" :options="days" :disabled="saving"
              @update:value="value => { if (editor && value !== undefined) editor.rule.weekday = Number(value) }" />
          </FieldRoot>
          <div class="schedule-field schedule-time-field">
            <template v-if="editor.rule.kind === 'once'">
              <label for="schedule-at">{{ t('scheduleTime') }}</label>
              <ScheduleDateTimeInput id="schedule-at" v-model:value="editor.rule.at" :time-zone="editor.rule.timezone" :disabled="saving" :invalid="!!inputError" />
            </template>
            <template v-else>
              <span id="schedule-clock-label">{{ t('scheduleTime') }}</span>
              <ScheduleClockInput v-model:value="editor.rule.time" aria-labelledby="schedule-clock-label" :disabled="saving" :invalid="!!inputError" />
            </template>
          </div>
        </template>
      </div>
      <p role="status" class="schedule-preview" :class="{ 'schedule-preview-error': inputError || previewError }">
        {{ inputError || previewError || (preview ? t('scheduleNext', { time: format(preview, editor.rule) }) : preview === 0 ? t('scheduleNoNext') : '') }}
      </p>
      <p v-if="!modelsReady" class="schedule-note" aria-live="polite">
        {{ t(stateConnection.phase === 'error' ? 'stateSyncFailed' : 'uiLoading') }}
      </p>
      <FieldRoot v-else-if="models.length" id="schedule-model" class="schedule-field" :disabled="saving">
        <FieldLabel>{{ t('model') }}</FieldLabel>
        <Select id="schedule-model" :value="editor.modelKey || (editor.id || defaultModelKey ? '' : undefined)" :options="modelOptions"
          :placeholder="t('chooseModel')" show-search option-filter-prop="searchText" option-label-prop="fullLabel"
          :disabled="saving" @update:value="value => { if (editor) editor.modelKey = typeof value === 'string' ? value : '' }" />
      </FieldRoot>
      <template v-if="modelsReady && !models.length">
        <p v-if="editor.id || editor.modelKey" class="schedule-note">{{ t('model') }}: {{ editor.modelKey ? modelName(editor.modelKey) : t('scheduleDefaultModel') }}</p>
        <p class="schedule-note" role="note">{{ t('scheduleNeedsModel') }}</p>
      </template>
      <p v-else-if="modelsReady && !modelAvailable && (editor.id || editor.modelKey)" class="schedule-note">{{ t('scheduleModelUnavailable') }}</p>
    </form>
    <template #footer>
      <Button :disabled="saving" @click="editorLayer.close">{{ t('cancel') }}</Button>
      <Button variant="primary" type="submit" form="schedule-form" :loading="saving" :disabled="!canSave">
        {{ t(editorTitle === 'edit' ? 'saveChanges' : 'scheduleEnable') }}
      </Button>
    </template>
  </Modal>
</template>

<style scoped>
.schedule-heading, .schedule-row:not(.settings-card) { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: .75rem; }
.schedule-row:not(.settings-card) { padding-block: .85rem; border-block-end: 1px solid var(--border-subtle); }
.schedule-heading h2 { margin: 0; font-size: 1.06rem; overflow-wrap: anywhere; }
.schedule-summary { color: var(--muted); }
.schedule-note { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
.schedule-row > div { min-width: 0; }
.schedule-row p { margin: .25rem 0; overflow-wrap: anywhere; }
.schedule-list { padding: 0; margin: .75rem 0; list-style: none; }
.schedule-plans { display: grid; gap: 12px; }
.schedule-status { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: var(--font-size-small); overflow-wrap: anywhere; }
.schedule-summary::before { content: ''; display: inline-block; width: 7px; height: 7px; margin-inline-end: 6px; vertical-align: .12em; border-radius: 50%; background: currentColor; }
.settings-card:not(.settings-card-off) .schedule-summary::before { background: var(--success); }
.schedule-blocked, .schedule-latest[data-tone=attention] { color: var(--warning); }
.schedule-latest[data-tone=failed] { color: var(--danger); }
.schedule-latest[data-tone=active] { color: var(--accent); }
.schedule-latest[data-tone=success] { color: var(--success); }
.schedule-editor { display: grid; gap: .85rem; }
.schedule-field { display: grid; gap: .35rem; min-width: 0; }
.schedule-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: .65rem; }
.schedule-time-field { grid-column: 1 / -1; }
.schedule-field :deep(.ui-input-number), .schedule-field :deep(.ui-select) { width: 100%; }
.schedule-preview { min-height: 1.4em; margin: 0; color: var(--muted); }
.schedule-preview-error { color: var(--danger); }
:global(.schedule-result-modal .ui-modal-container), :global(.schedule-editor-modal .ui-modal-container) { display: flex; flex-direction: column; max-height: calc(var(--viewport-height) - 32px); }
:global(.schedule-result-modal .ui-modal-body), :global(.schedule-editor-modal .ui-modal-body) { min-height: 0; overflow: auto; overscroll-behavior: contain; }
:global(.schedule-result-modal .ui-modal-footer), :global(.schedule-editor-modal .ui-modal-footer) { flex: none; }
.schedule-result-content { display: grid; gap: 14px; overflow-wrap: anywhere; }
.schedule-result-content > :deep(.markdown) { min-width: 0; }
.schedule-original { margin-inline-end: auto; }
@media (pointer: coarse) {
  .schedule-row:not(.settings-card) :deep(button), .schedule-actions :deep(button), .schedule-heading :deep(button),
  .schedule-field .ui-input, .schedule-field :deep(.ui-select-selector), .schedule-field :deep(.ui-input-number) { min-height: 44px; }
}
</style>
