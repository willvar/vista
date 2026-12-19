<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { IconBrowser, IconBug, IconChevronRight, IconCpu, IconServer } from '@tabler/icons-vue'
import { Button, Modal, Switch, TabbedModal } from './ui'
import { layerTokens, useLeaveConfirmation, useRouteLayer } from './composables/routeLayers'
import UserAgentSettings from './UserAgentSettings.vue'
import CapacitySettings from './CapacitySettings.vue'
import ServerConfigSettings from './ServerConfigSettings.vue'
import type { VistaClient, ServerStatus } from '@vista/client'

const props = defineProps<{ open: boolean; narrow: boolean; client: VistaClient; status: ServerStatus | null; debugMode: boolean; fixedListener?: boolean }>()
const emit = defineEmits<{ 'update:debugMode': [enabled: boolean] }>()
const layer = useRouteLayer('advanced', to => to.name === 'settings-about')
const sectionLayer = useRouteLayer('advanced-section', to => to.name === 'settings-about' && layerTokens(to).includes('advanced:'))
const { pending: discardOpen, ask: askDiscard, finish: finishDiscard } = useLeaveConfirmation()
const { t } = useI18n({ useScope: 'global' })
const tab = ref('user-agent'), saving = ref(false), childOpen = ref(false)
const debug = ref(props.debugMode)
const userAgent = ref<InstanceType<typeof UserAgentSettings>>()
const capacity = ref<InstanceType<typeof CapacitySettings>>()
const server = ref<InstanceType<typeof ServerConfigSettings>>()
const editors = computed(() => [
  { key: 'user-agent', label: 'User-Agent', icon: IconBrowser, editor: userAgent.value },
  { key: 'capacity', label: t('memorySettings'), icon: IconCpu, editor: capacity.value },
  ...(!props.fixedListener ? [{ key: 'server', label: t('serverConfig'), icon: IconServer, editor: server.value }] : []),
])
const section = computed(() => editors.value.find(({ key }) => key === sectionLayer.current.value))
const activeTab = computed(() => section.value?.key ?? tab.value)
const debugOpen = computed(() => props.open && sectionLayer.current.value === 'debug')
const debugDraft = ref(false)
const pageLayout = computed(() => props.narrow ? (section.value ? 'panel' : 'directory') : undefined)
const title = computed(() => props.narrow && section.value ? section.value.label : t('advancedSettings'))
const locked = computed(() => editors.value.some(({ key, editor }) => key === activeTab.value && editor?.dirty && !editor.valid))
const tabs = computed(() => [
  ...editors.value.map(({ key, label, icon, editor }) => ({ value: key, label, icon, invalid: !!editor?.dirty && !editor.valid })),
  { value: 'debug', label: t('debugMode'), icon: IconBug, invalid: false },
].map(item => ({ ...item, disabled: locked.value && item.value !== activeTab.value })))
const dirty = computed(() => debug.value !== props.debugMode || editors.value.some(({ editor }) => editor?.dirty))
const ready = computed(() => editors.value.every(({ editor }) => editor?.ready))
const busy = computed(() => saving.value || childOpen.value || discardOpen.value || debugOpen.value)
watch(() => props.open, open => { if (open) { tab.value = 'user-agent'; debug.value = props.debugMode } })
watch(() => props.debugMode, (value, previous) => { if (debug.value === previous) debug.value = value })
watch(debugOpen, open => { if (open) debugDraft.value = debug.value }, { immediate: true })
layer.onLeave(() => !saving.value && !childOpen.value && (!dirty.value || askDiscard()))
sectionLayer.onLeave(() => !saving.value && !childOpen.value)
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
function confirmDebug() {
  debug.value = debugDraft.value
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
    if (debug.value !== props.debugMode) emit('update:debugMode', debug.value)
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
      <div class="debug-mode-setting general-setting"><div><label for="debug-mode">{{ t('debugMode') }}</label><p id="debug-mode-hint">{{ t('debugModeHint') }}</p></div><Switch id="debug-mode" v-model:checked="debug" :disabled="saving" :aria-label="t('debugMode')" aria-describedby="debug-mode-hint" /></div>
    </template>
  </TabbedModal>
  <Modal history-back :open="debugOpen" :title="t('debugMode')" :z-index="1200" width="min(480px, calc(100vw - 2rem))" destroy-on-hidden
    :ok-text="t('done')" :final-focus-el="debugReturnFocus" :styles="{ body: { maxHeight: 'calc(var(--viewport-height) - 10rem)', overflowY: 'auto', overscrollBehavior: 'contain' } }"
    @cancel="sectionLayer.close" @ok="confirmDebug">
    <p id="advanced-debug-hint" class="advanced-debug-hint">{{ t('debugModeHint') }}</p>
    <div class="advanced-debug-control">
      <label for="advanced-debug-toggle">{{ t('debugMode') }}</label>
      <Switch id="advanced-debug-toggle" v-model:checked="debugDraft" :aria-label="t('debugMode')" aria-describedby="advanced-debug-hint" />
    </div>
  </Modal>
  <Modal :open="discardOpen" :title="t('networkDiscard')" :footer="null" :z-index="1300" @cancel="finishDiscard(false)">
    <p>{{ t('configEditorDiscard') }}</p>
    <div class="actions"><Button @click="finishDiscard(false)">{{ t('cancel') }}</Button><Button danger @click="finishDiscard(true)">{{ t('networkDiscard') }}</Button></div>
  </Modal>
</template>

<style>
.about-advanced-modal .user-agent-setting, .about-advanced-modal .memory-settings, .about-advanced-modal .server-config-setting { padding: 0 0 12px; border-bottom: 0; }
.about-advanced-modal .debug-mode-setting { padding: 0; border-bottom: 0; }
.advanced-debug-status, .advanced-debug-hint { color: var(--muted); }
.advanced-debug-hint { margin: 0 0 12px; }
.advanced-debug-control { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
</style>
