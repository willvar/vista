<script setup lang="ts">
import { computed, nextTick, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { IconBrowser, IconBug, IconChevronRight, IconCpu, IconServer, IconTrash } from '@tabler/icons-vue'
import { Alert, Button, Modal, Switch, TabbedModal } from './ui'
import ConfirmPopover from './ConfirmPopover.vue'
import { layerTokens, useLeaveConfirmation, useRouteLayer } from './composables/routeLayers'
import { formatDiagnosticBytes, useDebugSettings } from './composables/useDebugSettings'
import { notifyResult } from './ui/resultToast'
import UserAgentSettings from './UserAgentSettings.vue'
import CapacitySettings from './CapacitySettings.vue'
import ServerConfigSettings from './ServerConfigSettings.vue'
import type { VistaClient, ServerStatus, StateTopic, WorkspaceSnapshots } from '@vista/client'

type StateSync = {
  subscribe: (
    topics: StateTopic[],
    receive: (topics: StateTopic[], signal: AbortSignal, snapshots: WorkspaceSnapshots, revisions: Record<StateTopic, number>) => Promise<void>,
  ) => () => void
}

const props = defineProps<{ open: boolean; narrow: boolean; client: VistaClient; stateSync: StateSync; status: ServerStatus | null; fixedListener?: boolean }>()
const emit = defineEmits<{ 'debug-saved': [enabled: boolean, revision: string] }>()
const layer = useRouteLayer('advanced', to => to.name === 'settings-about')
const sectionLayer = useRouteLayer('advanced-section', to => to.name === 'settings-about' && layerTokens(to).includes('advanced:'))
const { pending: discardOpen, ask: askDiscard, finish: finishDiscard } = useLeaveConfirmation()
const { t, n } = useI18n({ useScope: 'global' })
const tab = ref('user-agent'), saving = ref(false), childOpen = ref(false)
const clearConfirmOpen = ref(false)
const userAgent = ref<InstanceType<typeof UserAgentSettings>>()
const capacity = ref<InstanceType<typeof CapacitySettings>>()
const server = ref<InstanceType<typeof ServerConfigSettings>>()
const debugSettings = useDebugSettings({
  client: props.client,
  stateSync: props.stateSync,
  open: toRef(props, 'open'),
  status: toRef(props, 'status'),
  onSaved: (enabled, revision) => emit('debug-saved', enabled, revision),
  onCleared: () => {
    clearConfirmOpen.value = false
    notifyResult(t('debugDiagnosticsCleared'))
  },
})
const debug = debugSettings.enabled
const editors = computed(() => [
  { key: 'user-agent', label: 'User-Agent', icon: IconBrowser, editor: userAgent.value },
  { key: 'capacity', label: t('memorySettings'), icon: IconCpu, editor: capacity.value },
  ...(!props.fixedListener ? [{ key: 'server', label: t('serverConfig'), icon: IconServer, editor: server.value }] : []),
])
const section = computed(() => editors.value.find(({ key }) => key === sectionLayer.current.value))
const activeTab = computed(() => section.value?.key ?? tab.value)
const debugOpen = computed(() => props.open && sectionLayer.current.value === 'debug')
const debugDraft = ref(false)
const debugDraftTouched = ref(false)
const pageLayout = computed(() => props.narrow ? (section.value ? 'panel' : 'directory') : undefined)
const title = computed(() => props.narrow && section.value ? section.value.label : t('advancedSettings'))
const locked = computed(() => editors.value.some(({ key, editor }) => key === activeTab.value && editor?.dirty && !editor.valid))
const tabs = computed(() => [
  ...editors.value.map(({ key, label, icon, editor }) => ({ value: key, label, icon, invalid: !!editor?.dirty && !editor.valid })),
  { value: 'debug', label: t('debugMode'), icon: IconBug, invalid: false },
].map(item => ({ ...item, disabled: locked.value && item.value !== activeTab.value })))
const dirty = computed(() => debugSettings.dirty.value || editors.value.some(({ editor }) => editor?.dirty))
const ready = computed(() => (!debugSettings.dirty.value || debugSettings.ready.value) && editors.value.every(({ editor }) => editor?.ready))
const busy = computed(() => saving.value || childOpen.value || discardOpen.value || debugOpen.value || debugSettings.clearing.value)
const diagnosticsSummary = computed(() => {
  const stats = debugSettings.diagnostics.value
  if (!stats) return t('debugDiagnosticsUnavailable')
  return t('debugDiagnosticsUsage', {
    records: n(stats.records),
    used: formatDiagnosticBytes(stats.bytes),
    limit: formatDiagnosticBytes(stats.maxBytes),
    days: n(stats.retentionDays),
  })
})
watch(() => props.open, open => {
  if (open) tab.value = 'user-agent'
  clearConfirmOpen.value = false
})
watch(debugOpen, open => {
  clearConfirmOpen.value = false
  debugDraftTouched.value = false
  if (open) debugDraft.value = debug.value
}, { immediate: true })
watch(debug, value => {
  if (debugOpen.value && !debugDraftTouched.value) debugDraft.value = value
})
layer.onLeave(() => !saving.value && !childOpen.value && !debugSettings.clearing.value && (!dirty.value || askDiscard()))
sectionLayer.onLeave(() => !saving.value && !childOpen.value && !debugSettings.clearing.value)
watch([sectionLayer.current, () => props.fixedListener], ([key]) => {
  if (key === undefined || key === 'debug') return
  if (!section.value) sectionLayer.drop()
  else tab.value = key
}, { immediate: true })
watch(sectionLayer.current, async (key, previous) => {
  if (!props.narrow || !props.open || key === 'debug' || previous === 'debug') return
  await nextTick()
  const modal = document.querySelector('.about-advanced-modal')
  const entry = !key && previous ? modal?.querySelector<HTMLElement>(`[data-advanced-section="${CSS.escape(previous)}"]`) : null
  ;(entry ?? modal?.querySelector<HTMLElement>('.ui-modal-title'))?.focus({ preventScroll: true })
})
function close() { (section.value ? sectionLayer : layer).close() }
async function selectTab(key: string) {
  if (props.narrow) await sectionLayer.open(key)
  else if (key === 'debug') { tab.value = key; sectionLayer.close() }
  else if (section.value) await sectionLayer.open(key)
  else tab.value = key
}
function debugReturnFocus() {
  if (!props.open || section.value) return null
  const modal = document.querySelector('.about-advanced-modal')
  const control = props.narrow ? '[data-advanced-section="debug"]:not(:disabled)' : '.ui-tabs-tab[data-selected]'
  return modal?.querySelector<HTMLElement>(control) ?? modal?.querySelector<HTMLElement>('.ui-modal-title') ?? null
}
function setDebugDraft(checked: boolean) {
  debugDraftTouched.value = true
  debugDraft.value = checked
}
function confirmDebug() {
  if (debugSettings.ready.value) debug.value = debugDraft.value
  sectionLayer.close()
}
async function focusTab(key: string) {
  await selectTab(key)
  await nextTick()
  const panel = document.querySelector<HTMLElement>('.about-advanced-modal .ui-tabs-panel:not([hidden])')
  const field = panel?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? panel?.querySelector<HTMLElement>('input, button')
  field?.focus()
}
async function save() {
  if (!dirty.value || !ready.value || busy.value) return
  let invalid = editors.value.find(({ editor }) => !editor?.valid)
  if (invalid) { invalid.editor?.revealErrors?.(); await focusTab(invalid.key); return }
  if (server.value?.dirty && !await server.value.confirmSave()) return
  if (!props.open) return
  invalid = editors.value.find(({ editor }) => !editor?.valid)
  if (invalid) { invalid.editor?.revealErrors?.(); await focusTab(invalid.key); return }
  saving.value = true
  let failedKey: string | undefined
  try {
    // The port change may restart the service. Save the other drafts first.
    for (const section of editors.value.slice(0, 2)) {
      if (section.editor?.dirty && !await section.editor.save()) { failedKey = section.key; return }
      if (!props.open) return
    }
    if (debugSettings.dirty.value && !await debugSettings.save()) { failedKey = 'debug'; return }
    if (!props.open) return
    if (server.value?.dirty && !await server.value.save()) failedKey = 'server'
  } finally {
    saving.value = false
    if (failedKey) await focusTab(failedKey)
  }
}
</script>

<template>
  <TabbedModal mobile-page :mobile-page-exit="layer.pageExit" class="about-advanced-modal workspace-page-shell" :open="open" :title="title" :items="tabs" :active-key="activeTab" :page-layout="pageLayout" @update:active-key="selectTab"
    :styles="pageLayout === 'directory' ? { body: { padding: 0 } } : undefined"
    :z-index="1100" destroy-on-hidden :close-disabled="busy" :keyboard="!busy" :mask-closable="!busy"
    :ok-text="t('saveChanges')" :confirm-loading="saving" :ok-button-props="{ disabled: !dirty || !ready || busy }"
    :cancel-button-props="{ disabled: busy }" @cancel="close" @ok="save">
    <template #directory>
      <div class="settings-directory">
        <nav class="advanced-settings-directory settings-directory-list" :aria-label="t('advancedSettings')">
          <button v-for="item in tabs" :key="item.value" type="button" class="settings-directory-row" :data-advanced-section="item.value"
            :aria-invalid="item.invalid || undefined" :disabled="busy || item.disabled" :aria-label="item.label"
            :aria-haspopup="item.value === 'debug' ? 'dialog' : undefined"
            :aria-describedby="item.value === 'debug' ? 'advanced-debug-status' : undefined" @click="selectTab(item.value)">
            <component :is="item.icon" v-if="item.icon" aria-hidden="true" />
            <span>{{ item.label }}<span v-if="item.invalid" class="ui-tabs-error" aria-hidden="true"> •</span></span>
            <small v-if="item.value === 'debug'" id="advanced-debug-status" class="advanced-debug-status">{{ t(debug ? 'settingOn' : 'settingOff') }}</small>
            <IconChevronRight class="settings-nav-chevron" aria-hidden="true" />
          </button>
        </nav>
      </div>
    </template>
    <template v-if="narrow" #footer><Button variant="primary" :loading="saving" :disabled="!dirty || !ready || busy" @click="save">{{ t('saveChanges') }}</Button></template>
    <template #user-agent><UserAgentSettings v-if="open" ref="userAgent" :client="client" :disabled="saving" @submit="save" /></template>
    <template #capacity><CapacitySettings v-if="open" ref="capacity" :client="client" :status="status" :disabled="saving" @submit="save" /></template>
    <template #server><ServerConfigSettings v-if="open && !fixedListener" ref="server" :disabled="saving" @modal-open="childOpen = $event" @submit="save" /></template>
    <template #debug>
      <section class="debug-settings-panel" :aria-busy="debugSettings.loading.value || saving || debugSettings.clearing.value">
        <p v-if="debugSettings.loading.value && !debugSettings.settings.value" role="status" class="advanced-debug-hint">{{ t('debugModeLoading') }}</p>
        <template v-else>
          <div class="debug-mode-setting general-setting">
            <div><label for="debug-mode">{{ t('debugMode') }}</label><p id="debug-mode-hint">{{ t('debugModeHint') }}</p></div>
            <Switch id="debug-mode" v-model:checked="debug" :disabled="saving || !debugSettings.ready.value" :aria-label="t('debugMode')" aria-describedby="debug-mode-hint" />
          </div>
          <div v-if="debugSettings.settings.value" class="debug-diagnostics-storage general-setting">
            <div>
              <strong>{{ t('debugDiagnosticsStorage') }}</strong>
              <p class="debug-diagnostics-usage">{{ diagnosticsSummary }}</p>
            </div>
            <ConfirmPopover :show="clearConfirmOpen && !debugOpen" :message="t('debugDiagnosticsClearConfirm')" :cancel-text="t('cancel')" :confirm-text="t('debugDiagnosticsClear')"
              :busy="debugSettings.clearing.value" :error="debugSettings.clearError.value" :z-index="1300" popover-class="debug-clear-popover"
              @update:show="clearConfirmOpen = $event; if (!$event) debugSettings.clearError.value = ''" @confirm="debugSettings.clearDiagnostics">
              <template #trigger>
                <Button danger :disabled="saving || debugSettings.clearing.value || debugSettings.diagnostics.value?.records === 0" :loading="debugSettings.clearing.value">
                  <IconTrash aria-hidden="true" />{{ t('debugDiagnosticsClear') }}
                </Button>
              </template>
            </ConfirmPopover>
          </div>
        </template>
        <template v-if="debugSettings.conflict.value">
          <Alert type="warning" role="alert" :message="t('configEditorChanged')" />
          <Button :disabled="saving || debugSettings.loading.value" @click="debugSettings.load()">{{ t('configEditorReload') }}</Button>
        </template>
        <Alert v-if="debugSettings.error.value" type="error" role="alert" :message="debugSettings.error.value" />
        <Button v-if="debugSettings.error.value && !debugSettings.settings.value && !debugSettings.loading.value" :disabled="saving" @click="debugSettings.load()">{{ t('retry') }}</Button>
      </section>
    </template>
  </TabbedModal>
  <Modal history-back :open="debugOpen" :title="t('debugMode')" :z-index="1200" width="min(480px, calc(100vw - 2rem))" destroy-on-hidden
    :ok-text="t('done')" :ok-button-props="{ disabled: !debugSettings.ready.value || debugSettings.clearing.value }"
    :cancel-button-props="{ disabled: debugSettings.clearing.value }" :close-disabled="debugSettings.clearing.value"
    :keyboard="!debugSettings.clearing.value && !clearConfirmOpen" :mask-closable="!debugSettings.clearing.value && !clearConfirmOpen"
    :final-focus-el="debugReturnFocus" :styles="{ container: { display: 'flex', flexDirection: 'column', maxHeight: 'calc(var(--viewport-height) - 1rem)' }, body: { minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' } }"
    @cancel="sectionLayer.close" @ok="confirmDebug">
    <p v-if="debugSettings.loading.value && !debugSettings.settings.value" role="status" class="advanced-debug-hint">{{ t('debugModeLoading') }}</p>
    <template v-else>
      <p id="advanced-debug-hint" class="advanced-debug-hint">{{ t('debugModeHint') }}</p>
      <div class="advanced-debug-control">
        <label for="advanced-debug-toggle">{{ t('debugMode') }}</label>
        <Switch id="advanced-debug-toggle" :checked="debugDraft" :disabled="!debugSettings.ready.value || debugSettings.clearing.value"
          :aria-label="t('debugMode')" aria-describedby="advanced-debug-hint" @update:checked="setDebugDraft($event === true)" />
      </div>
      <div v-if="debugSettings.settings.value" class="debug-diagnostics-storage narrow-debug-storage">
        <div>
          <strong>{{ t('debugDiagnosticsStorage') }}</strong>
          <p class="debug-diagnostics-usage">{{ diagnosticsSummary }}</p>
        </div>
        <ConfirmPopover :show="clearConfirmOpen && debugOpen" :message="t('debugDiagnosticsClearConfirm')" :cancel-text="t('cancel')" :confirm-text="t('debugDiagnosticsClear')"
          :busy="debugSettings.clearing.value" :error="debugSettings.clearError.value" :z-index="1300" popover-class="debug-clear-popover"
          @update:show="clearConfirmOpen = $event; if (!$event) debugSettings.clearError.value = ''" @confirm="debugSettings.clearDiagnostics">
          <template #trigger>
            <Button danger :disabled="debugSettings.clearing.value || debugSettings.diagnostics.value?.records === 0" :loading="debugSettings.clearing.value">
              <IconTrash aria-hidden="true" />{{ t('debugDiagnosticsClear') }}
            </Button>
          </template>
        </ConfirmPopover>
      </div>
    </template>
    <template v-if="debugSettings.conflict.value">
      <Alert type="warning" role="alert" :message="t('configEditorChanged')" />
      <Button :disabled="saving || debugSettings.loading.value" @click="debugSettings.load()">{{ t('configEditorReload') }}</Button>
    </template>
    <Alert v-if="debugSettings.error.value" type="error" role="alert" :message="debugSettings.error.value" />
    <Button v-if="debugSettings.error.value && !debugSettings.settings.value && !debugSettings.loading.value" @click="debugSettings.load()">{{ t('retry') }}</Button>
  </Modal>
  <Modal :open="discardOpen" :title="t('networkDiscard')" :footer="null" :z-index="1300" @cancel="finishDiscard(false)">
    <p>{{ t('configEditorDiscard') }}</p>
    <div class="actions"><Button @click="finishDiscard(false)">{{ t('cancel') }}</Button><Button danger @click="finishDiscard(true)">{{ t('networkDiscard') }}</Button></div>
  </Modal>
</template>

<style>
.about-advanced-modal .user-agent-setting, .about-advanced-modal .memory-settings, .about-advanced-modal .server-config-setting { padding: 0 0 12px; border-bottom: 0; }
.about-advanced-modal .debug-mode-setting { padding: 0; border-bottom: 0; }
.debug-settings-panel { display: flex; flex-direction: column; gap: 16px; }
.debug-diagnostics-storage { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 14px; border-top: 1px solid var(--border); }
.debug-diagnostics-storage > div { flex: 1; min-width: 0; }
.debug-diagnostics-storage strong { display: block; font-size: var(--font-size-body); font-weight: 550; }
.debug-diagnostics-usage { margin: 4px 0 0; color: var(--muted); font-size: var(--font-size-small); line-height: 1.5; }
.debug-diagnostics-storage > .ui-btn { flex: none; }
.narrow-debug-storage { margin-top: 16px; flex-wrap: wrap; }
.advanced-debug-status, .advanced-debug-hint { color: var(--muted); }
.advanced-debug-hint { margin: 0 0 12px; }
.advanced-debug-control { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
</style>
