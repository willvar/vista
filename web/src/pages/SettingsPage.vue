<script setup lang="ts">
import GenerationSettings from '../GenerationSettings.vue'
import { visibleModels } from '../state/modelVisibility'
import { reasoningChoiceLabel } from '../ui/reasoning'
import BranchingSettings from '../BranchingSettings.vue'
import { computed, defineAsyncComponent, h, nextTick, reactive, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { layerTokens, returnToParent, useLeaveConfirmation, useRouteLayer, withLayers } from '../composables/routeLayers'
import { useI18n } from 'vue-i18n'
import { IconChevronRight, IconSparkle2, IconUser, IconPlugConnected, IconInfoCircle, IconSearch, IconLink, IconBook2, IconSun, IconMoon, IconDeviceDesktop, IconDatabase, IconAlertCircle, IconMaximize, IconMinimize, IconPlus, IconFileImport, IconRefresh, IconRobot, IconRobotFace, IconUsers, IconCompass, IconTool, IconMessage, IconFolderOpen, IconFolder, IconFileText, IconPencil, IconAdjustments, IconClock } from '@tabler/icons-vue'
import { Empty as VEmpty, Alert as VAlert, Button as VButton, Checkbox as VCheckbox, Input as VInput, Modal as VModal, Select as VSelect, Switch as VSwitch, Tooltip as VTooltip } from '../ui'
import WorkspaceModal from '../WorkspaceModal.vue'
import ConfirmPopover from '../ConfirmPopover.vue'
import SearchSettings from '../SearchSettings.vue'
import MCPSettings from '../MCPSettings.vue'
import SkillsSettings from '../SkillsSettings.vue'
import ResourceStorageSettings from '../ResourceStorageSettings.vue'
import ProviderLogin from '../ProviderLogin.vue'
import ConfigurationImport from '../ConfigurationImport.vue'
import ModelCatalogSettings from '../ModelCatalogSettings.vue'
import AboutAdvancedSettings from '../AboutAdvancedSettings.vue'
import EnvironmentCheckSettings from '../EnvironmentCheckSettings.vue'
import ResetVistaSettings from '../ResetVistaSettings.vue'
import RestartVistaSettings from '../RestartVistaSettings.vue'
import SchemaForm from '../SchemaForm.vue'
import NetworkSettings from '../NetworkSettings.vue'
import ProxySelection from '../ProxySelection.vue'
import { useNetworkConfig } from '../composables/useNetworkConfig'
import ConnectionUsage from '../ConnectionUsage.vue'
import type { ModelInfo, ModelSetting } from '@vista/client'
import VistaMark from '../VistaMark.vue'
import { IconChartBar, IconReload } from '@tabler/icons-vue'
import { useWorkspace } from '../composables/useWorkspace'
import { useProviderSettings } from '../composables/useProviderSettings'
import { displayModelName } from '../composables/usePresentation'
import { useAppearance, type Appearance } from '../ui/appearance'
import { notifyResult } from '../ui/resultToast'
import { replyUsageFields, setReplyUsage, showsReplyUsage, type ReplyUsageField } from '../ui/replyUsagePreferences'
import { readClientRuntime } from '../state/clientRuntime'
import { hostCapabilities } from '../state/hostCapabilities'

const ScheduleSettings = defineAsyncComponent(() => import('../ScheduleSettings.vue'))
const StatisticsSettings = defineAsyncComponent({
  loader: () => import('../StatisticsSettings.vue'),
  loadingComponent: () => h('p', { class: 'settings-content', role: 'status' }, t('statisticsLoading')),
})
const route = useRoute()
const { t } = useI18n({ useScope: 'global' })
const clientRuntime = ref(readClientRuntime())
const runtimeLabelKeys = { desktop: 'runtimeDesktopApp', ios: 'runtimeIOSApp', android: 'runtimeAndroidApp' } as const
const fixedListener = computed(() => clientRuntime.value?.kind === 'ios' || clientRuntime.value?.kind === 'android')
const clientRuntimeLabel = computed(() => clientRuntime.value
  ? [t(runtimeLabelKeys[clientRuntime.value.kind]), ...clientRuntime.value.details].join(' · ')
  : t('runtimeBrowser'))
const runtimeEvents = ['wails:runtime-config-ready', 'vista:android-runtime-ready']
let pendingDesktopLogin: boolean | undefined
function updateClientRuntime(event?: Event) {
  clientRuntime.value = readClientRuntime()
  if (pendingDesktopLogin === undefined || event?.type !== 'wails:runtime-config-ready') return
  const login = clientRuntime.value?.login
  if (login?.failed) pendingDesktopLogin = undefined
  else if (login?.available && login.enabled === pendingDesktopLogin) {
    pendingDesktopLogin = undefined
    if (route.name === 'settings-general') notifyResult(t(login.enabled ? 'resultEnabled' : 'resultDisabled', { item: t('desktopLaunchAtLogin') }))
  }
}
function toggleDesktopLogin(checked: boolean) {
  const login = clientRuntime.value?.login
  if (!login?.available || checked === login.enabled) return
  const action = checked ? 'enable' : 'disable'
  pendingDesktopLogin = checked
  window.location.assign(`/__vista_desktop_login/${login.token}/${action}`)
}
onMounted(() => {
  for (const event of runtimeEvents) window.addEventListener(event, updateClientRuntime)
  updateClientRuntime()
})
onUnmounted(() => { for (const event of runtimeEvents) window.removeEventListener(event, updateClientRuntime) })
const { appearance, setAppearance } = useAppearance()
function reportLocalSetting(saved: boolean, message: string) {
  notifyResult(saved ? message : t('resultNotPersisted'), saved ? 'success' : 'info')
}
const appearanceReceipts = { light: 'resultLightMode', dark: 'resultDarkMode', system: 'resultSystemMode' } as const
function chooseAppearance(mode: Appearance) {
  const saved = setAppearance(mode)
  if (saved !== undefined) reportLocalSetting(saved, t(appearanceReceipts[mode]))
}
function chooseReplyUsage(field: ReplyUsageField, visible: boolean) {
  if (showsReplyUsage(field) !== visible) {
    const saved = setReplyUsage(field, visible)
    reportLocalSetting(saved, t(visible ? 'resultShowing' : 'resultHidden', { item: t(replyUsageFields[field]) }))
  }
}
const appearances = [{ value: 'light', icon: IconSun }, { value: 'dark', icon: IconMoon }, { value: 'system', icon: IconDeviceDesktop }] as const
const replyFormats = [
  { id: 'markdown', label: 'Markdown', hint: 'htmlRepliesMarkdownHint', htmlReplies: false },
  { id: 'html', label: 'HTML', hint: 'htmlRepliesHint', htmlReplies: true },
] as const
const delegationExamples = ['delegationDepthSolo', 'delegationDepthMain', 'delegationDepthNested'] as const
const delegationNodes = [
  { x: 50, y: 14, level: 0 },
  { x: 25, y: 50, level: 1 }, { x: 75, y: 50, level: 1 },
  { x: 12.5, y: 86, level: 2 }, { x: 37.5, y: 86, level: 2 },
  { x: 62.5, y: 86, level: 2 }, { x: 87.5, y: 86, level: 2 },
]
const workspace = useWorkspace()
const { modelCatalog, defaultModelChoices, modelNameById, closeSettings, debugMode, serverStatus, stateConnection } = workspace
const canRestartFromTray = computed(() => clientRuntime.value?.restartFromTray && stateConnection.value.phase === 'ready')
const sections = [
  { name: 'settings-general', label: 'desktopGeneral', icon: IconSparkle2 },
  { name: 'settings-personalization', label: 'personalizationSettings', icon: IconUser },
  { name: 'settings', label: 'modelConnections', icon: IconPlugConnected },
  { name: 'settings-search', label: 'searchSettings', icon: IconSearch },
  { name: 'settings-mcp', label: 'mcpSettings', icon: IconLink },
  { name: 'settings-skills', label: 'skillsSettings', icon: IconBook2 },
  { name: 'settings-schedules', label: 'scheduledTasks', icon: IconClock },
  { name: 'settings-network', label: 'networkSettings', icon: IconCompass },
  { name: 'settings-statistics', label: 'statisticsSettings', icon: IconChartBar },
  { name: 'settings-storage', label: 'storageSettings', icon: IconDatabase },
  { name: 'settings-about', label: 'aboutSettings', icon: IconInfoCircle },
]
const visibleSections = sections.filter(section => !hostCapabilities.iosApp || section.name !== 'settings-mcp')
const sessionQuery = computed(() => route.query.session ? { session: route.query.session } : {})
const hasLayer = computed(() => layerTokens(route).length > 0)
const settingsIndex = computed(() => route.name === 'settings-index')
const importKinds: Partial<Record<string, 'providers' | 'mcp' | 'skills'>> = {
  settings: 'providers', 'settings-mcp': 'mcp', 'settings-skills': 'skills',
}
const importKind = computed(() => hostCapabilities.openCodeImport ? importKinds[String(route.name)] : undefined)
const settingsLayerKinds: Record<string, string[]> = {
  'settings-about': ['advanced', 'catalog-history'],
  settings: ['connection', 'connection-usage'],
  'settings-personalization': ['instructions', 'delegation'],
  'settings-skills': ['skill'],
  'settings-mcp': hostCapabilities.iosApp ? [] : ['mcp-editor'],
  'settings-network': ['proxy-profile'],
  'settings-storage': ['storage-config'],
  'settings-search': ['search-key'],
  'settings-schedules': ['schedule-editor', 'schedule-history'],
}
watch([() => route.name, () => route.query.layer], ([name, raw]) => {
  if (raw === undefined || route.meta.workspaceOverlay !== 'settings') return
  const tokens = layerTokens(route)
  const first = tokens[0]
  const allowed = settingsLayerKinds[String(name)] || []
  const valid = first && (allowed.some(kind => first.startsWith(kind + ':'))
    || (importKind.value && first.startsWith('import:'))) ? [first] : []
  if (valid[0]?.startsWith('skill:') && tokens[1]?.startsWith('skill-file:')) valid.push(tokens[1])
  if (valid[0] === 'advanced:' && tokens[1]?.startsWith('advanced-section:')) valid.push(tokens[1])
  const count = Array.isArray(raw) ? raw.length : 1
  if (valid.length !== count) void workspace.router.replace(withLayers(route, valid))
}, { immediate: true })
const settingsTitle = computed(() => t(sections.find(section => section.name === route.name)?.label || 'settings'))
const mobileViewport = window.matchMedia('(max-width: 830px)')
const mobile = ref(mobileViewport.matches)
const modal = ref<InstanceType<typeof WorkspaceModal>>()
function updateViewport() { mobile.value = mobileViewport.matches }
onMounted(() => mobileViewport.addEventListener('change', updateViewport))
onUnmounted(() => mobileViewport.removeEventListener('change', updateViewport))
watch([settingsIndex, mobile], ([index, small]) => {
  if (workspace.scopeActive() && index && !small) void workspace.router.replace({ name: 'settings-general', query: sessionQuery.value })
}, { immediate: true })
watch(() => route.name, async () => {
  if (!mobile.value) return
  await nextTick()
  modal.value?.focusTitle()
}, { flush: 'post' })
function back() {
  const layers = layerTokens(route)
  if (layers.length) return returnToParent(workspace.router, withLayers(route, layers.slice(0, -1)))
  if (!mobile.value || settingsIndex.value) return closeSettings()
  returnToParent(workspace.router, { name: 'settings-index', query: sessionQuery.value })
}
const mcpModalOpen = ref(false)
const skillModalOpen = ref(false)
const searchModalOpen = ref(false)
const networkModalOpen = ref(false)
const storageModalOpen = ref(false)
const resetModalOpen = ref(false)
const restartModalOpen = ref(false)
const statisticsModalOpen = ref(false)
const providerImportOpen = ref(false)
const providerImport = ref<InstanceType<typeof ConfigurationImport>>()
const instructionsLayer = useRouteLayer('instructions', to => to.name === 'settings-personalization')
const instructionsEditorOpen = computed(() => instructionsLayer.current.value !== undefined)
const instructionsReloadOpen = ref(false)
const delegationLayer = useRouteLayer('delegation', to => to.name === 'settings-personalization')
const delegationEditorOpen = computed(() => delegationLayer.current.value !== undefined)
const advancedLayer = useRouteLayer('advanced', to => to.name === 'settings-about')
const aboutAdvancedOpen = computed(() => advancedLayer.current.value !== undefined)
const environmentCheckOpen = ref(false)
const instructionsDocument = computed<Record<string, unknown>>({ get: () => ({ instructions: agentInstructions.value }), set: value => { if (typeof value.instructions === 'string') agentInstructions.value = value.instructions } })
const instructionsSchema = computed(() => ({ type: 'object' as const, additionalProperties: false, required: ['instructions'], properties: { instructions: { type: 'string' as const, title: t('globalInstructions') } } }))
const instructionsUISchema = computed(() => ({ type: 'Control' as const, scope: '#/properties/instructions', options: { multi: true, rows: 24, placeholder: t('globalInstructionsPlaceholder') } }))
function instructionsFocus() { return document.getElementById('fullscreen-agent-instructions-instructions-input') }
const {
  languagePreference, languageChoice, languageOptions, regionOptions, settingsBusy, settingsError,
  showUnrecognizedModels, visibilityBusy, setShowUnrecognizedModels,
  providerChange, providerChangeOpen, providerImpact, providerChangeError, providerChangeDetail,
  previewProviderChange, loadProviderImpact, cancelProviderChange, confirmProviderChange, settings, acceptModelSettings,
  modelSettingsReady, modelSettingsLoadError,
  agentInstructions,
  maxDelegationDepth,
  agentSettingsDraft, agentSettingsSchema,
  agentSettingsResetKeys, canSaveAgentField,
  agentSettingsBusy, agentSettingsLoading, agentSettingsError, agentInstructionsConflict,
  replyPreference, replyPreferenceError, loadAgentSettings, saveAgentSettings, modelDraft, modelFormOpen, chosenModels,
  providerDraftVersion, providerConflict, manualModelIDs, canReuseHeader, editingProvider, providerOptions, canSaveProvider,
  providerChoice, providerChoiceSchema, providerChoiceUISchema,
  deploymentModelSelection, providerModelOptions, usesAPIKey, authenticationHeader,
  modelConfig, modelConfigSchema, modelConfigUISchema, modelConfigValid, modelConfigDirty, modelConfigResetKey, normalizeModelConfigDraft,
  modelCredentials, modelCredentialsSchema, modelCredentialsUISchema, modelCredentialsValid, showModelCredentials,
  updateSelectedModels, changeProvider,
  startProviderConnection, cancelModelForm, loadModelSettings, editProvider, providerGroups,
  saveProvider, clearCustomModels, setDefaultModel, setDefaultReasoning, enableProvider, changingProvider,
} = useProviderSettings(workspace, () => route.name === 'settings-personalization')
const hasModelConfiguration = computed(() => !!(settings.value.models.length || settings.value.default || settings.value.generation?.length))
const modelSettingsProblem = computed(() => modelSettingsLoadError.value || (
  !modelSettingsReady.value && stateConnection.value.phase === 'error' ? t('stateSyncFailed') : ''
))
const disablingProvider = computed(() => providerChange.value?.action === 'disable')
const providerChangeTitle = computed(() => t(disablingProvider.value ? 'disableProviderConnection' : 'disconnectProvider'))
const providerReplacementLabel = computed(() => {
  const replacement = providerImpact.value?.replacement
  return replacement ? [replacement.name?.trim(), displayModelName(replacement)].filter(Boolean).join(' · ') : ''
})
const purposeLabels = { image: 'generationImage', video: 'generationVideo', decision: 'generationDecision' } as const
watch(() => route.fullPath, cancelProviderChange)
const missingDefaultModel = computed(() => !!settings.value.default && !modelCatalog.value.models.some(model => model.key === settings.value.default))
const defaultModelKey = computed(() => modelCatalog.value.conversationDefault ?? modelCatalog.value.default)
const defaultReasoningModel = computed(() => visibleModels(modelCatalog.value)
  .find(model => model.key === defaultModelKey.value && (model.reasoningOptions?.length || 0) > 1))
function effortChoices(model: ModelInfo) {
  return (model.reasoningOptions || []).map(value => ({ value, label: reasoningChoiceLabel(value, t) }))
}
const networkConfigData = useNetworkConfig(workspace, () => route.name === 'settings')
const providerLayer = useRouteLayer('connection', to => to.name === 'settings')
const usageLayer = useRouteLayer('connection-usage', to => to.name === 'settings')
const usageConnection = computed(() => providerGroups.value.find(group => group.models[0]?.key === usageLayer.current.value && usageLayer.current.value !== undefined))
const usageDays = ref(30)
const usagePeriods = computed(() => [7, 30, 90].map(value => ({ value, label: t('statisticsPeriodDays', { count: value }) })))
function openConnectionUsage(model: ModelSetting) { void usageLayer.open(model.key) }
const proxyProfiles = computed(() => networkConfigData.value.value?.config.profiles || [])
const providerProxyValid = ref(true), providerCredentialDirty = ref(false), providerBaseline = ref('')
const providerSnapshot = computed(() => JSON.stringify({ draft: modelDraft.value, models: chosenModels.value, manual: manualModelIDs.value }))
const { pending: providerDiscardOpen, ask: askProviderDiscard, finish: finishProviderDiscard } = useLeaveConfirmation()
const proxyBindingTarget = ref<ModelSetting>(), proxyBindingValue = ref(''), proxyBindingBase = ref(''), proxyBindingRevision = ref(''), proxyBindingValid = ref(true), proxyBindingError = ref('')
const proxyBindingDirty = computed(() => !!proxyBindingTarget.value && proxyBindingValue.value !== proxyBindingBase.value)
const proxyBindingConflict = computed(() => !!proxyBindingTarget.value && proxyBindingRevision.value !== settings.value.settingsRevision)
function editProxyBinding(model: ModelSetting) { proxyBindingTarget.value = model; proxyBindingValue.value = model.proxyId || ''; proxyBindingBase.value = proxyBindingValue.value; proxyBindingRevision.value = settings.value.settingsRevision || ''; proxyBindingError.value = '' }
async function saveProxyBinding() {
  const target = proxyBindingTarget.value; if (!target || !proxyBindingValid.value || proxyBindingConflict.value) return
  const close = providerLayer.captureClose()
  const value = proxyBindingValue.value
  settingsBusy.value = true; proxyBindingError.value = ''
  try {
    await workspace.client.request('/provider-config', { method: 'PATCH', body: JSON.stringify({ key: target.key, proxyId: value, revision: proxyBindingRevision.value }) })
    proxyBindingBase.value = value
  } catch (cause) { proxyBindingError.value = cause instanceof Error ? cause.message : String(cause); return }
  finally { settingsBusy.value = false }
  close()
}
async function reloadProviderDraft() { if (providerDirty.value && !await askProviderDiscard()) return; const latest = settings.value.models.find(model => model.key === modelDraft.value.key); if (latest) { editProvider(latest); providerBaseline.value = providerSnapshot.value; providerCredentialDirty.value = false } }
async function reloadProxyBinding() { if (proxyBindingDirty.value && !await askProviderDiscard()) return; const latest = settings.value.models.find(model => model.key === proxyBindingTarget.value?.key); if (latest) editProxyBinding(latest) }

const providerDirty = computed(() => providerCredentialDirty.value || modelConfigDirty.value || providerSnapshot.value !== providerBaseline.value)
function acceptProviderDraft() {
  providerBaseline.value = providerSnapshot.value
  providerCredentialDirty.value = false
  modelConfigDirty.value = false
}
providerLayer.onLeave(() => !settingsBusy.value && (!(modelFormOpen.value && providerDirty.value) && !proxyBindingDirty.value || askProviderDiscard()))

// Normalize old connection links without adding a second history entry.
watch([() => route.name, () => route.query.connection], ([name, key]) => {
  if (name !== 'settings' || typeof key !== 'string' || providerLayer.current.value !== undefined) return
  const { connection: _, ...query } = route.query
  void workspace.router.replace(withLayers({ ...route, query }, ['connection:' + key]))
}, { immediate: true })
let initializedConnection: string | undefined
watch([providerLayer.current, () => route.query.session, () => settings.value.models, () => settings.value.settingsRevision], ([key, session], previous) => {
  if (key === initializedConnection && session === previous?.[1]) return
  if (key) {
    const model = settings.value.models.find(item => item.key === key)
    if (!model) {
      if (settings.value.settingsRevision) providerLayer.drop()
      return
    }
    initializedConnection = key
    cancelModelForm()
    proxyBindingTarget.value = undefined
    if (model.editable) editProvider(model)
    else editProxyBinding(model)
  } else {
    initializedConnection = key
    proxyBindingTarget.value = undefined
    if (key === '') startProviderConnection()
    else cancelModelForm()
  }
  acceptProviderDraft()
}, { immediate: true })
watch([usageLayer.current, () => settings.value.settingsRevision], ([key, revision]) => {
  if (key && revision && !usageConnection.value) usageLayer.drop()
}, { immediate: true })
async function saveProviderAndClose() {
  const close = providerLayer.captureClose()
  if (!await saveProvider()) return
  acceptProviderDraft()
  close()
}
function providerConnected() { acceptProviderDraft(); providerLayer.close() }
const agentFieldValidity = reactive({ instructions: true, delegationDepth: true, automaticTitles: true })
const agentFieldSchemas = computed(() => Object.fromEntries(['instructions', 'delegationDepth', 'automaticTitles'].map(field => [field, {
  type: 'object', additionalProperties: false, required: [field], properties: { [field]: agentSettingsSchema.value.properties![field] },
}])))
const delegationUISchema = { type: 'Control' as const, scope: '#/properties/delegationDepth' }
const delegationDocument = computed<Record<string, unknown>>({ get: () => ({ delegationDepth: agentSettingsDraft.value.delegationDepth }), set: value => { agentSettingsDraft.value = { ...agentSettingsDraft.value, delegationDepth: value.delegationDepth } } })
const titlesDocument = computed<Record<string, unknown>>({ get: () => ({ automaticTitles: agentSettingsDraft.value.automaticTitles }), set: value => { agentSettingsDraft.value = { ...agentSettingsDraft.value, automaticTitles: value.automaticTitles }; void saveAgentSettings('automaticTitles') } })

type HeaderAction = { label: string; run: () => unknown; disabled: boolean; loading: boolean }
const sectionActions = ref<{ headerAction?: HeaderAction } | null>(null)
const importTitleKey = computed(() => importKind.value === 'providers' ? 'providerImport' : importKind.value === 'mcp' ? 'mcpImport' : 'skillsImport')
const headerAction = computed<HeaderAction | undefined>(() => route.name === 'settings'
  ? { label: 'connectProvider', run: () => providerLayer.open(), disabled: settingsBusy.value, loading: false }
  : ['settings-mcp', 'settings-network', 'settings-schedules', 'settings-storage', 'settings-about', 'settings-statistics'].includes(String(route.name)) ? sectionActions.value?.headerAction : undefined)
const generationWorkflowOpen = ref(false)
const loginBusy = ref(false)
watch(() => modelDraft.value.kind, () => { loginBusy.value = false })
function providerTypeLabel(kind: string, protocol: string) {
  return providerOptions.value.find(option => option.value === kind)?.label || protocol
}
// These full-screen views edit drafts owned by Personalization. Closing the
// view doesn't discard the draft; leaving the owning page is different.
instructionsLayer.onLeave(() => !agentSettingsBusy.value)
delegationLayer.onLeave(() => !agentSettingsBusy.value)

watch([() => route.name, () => route.query.session], () => {
  if (route.name !== 'settings-general') pendingDesktopLogin = undefined
  if (route.name === 'settings-personalization' || route.name === 'settings-general') void loadAgentSettings()
  else if (route.name === 'settings') void loadModelSettings()
}, { immediate: true })
</script>

<template>
<WorkspaceModal ref="modal" :open="true" width="max-content" :title="settingsTitle" :page-class="settingsIndex ? 'settings-page settings-index' : 'settings-page'"
  :close-label="t('closeSettings')" :back-label="t(settingsIndex ? 'backToConversation' : 'backToSettings')"
  :keyboard="!hasLayer && !generationWorkflowOpen && !providerChangeOpen && !providerImportOpen && !mcpModalOpen && !skillModalOpen && !searchModalOpen && !networkModalOpen && !providerDiscardOpen && !storageModalOpen && !resetModalOpen && !restartModalOpen && !statisticsModalOpen && !environmentCheckOpen" @cancel="back" @back="back">
        <template #header-actions>
            <v-button v-if="route.name === 'settings-about'" variant="text" class="icon-button" :aria-label="t('advancedSettings')" :title="t('advancedSettings')" @click="advancedLayer.open()"><template #icon><IconAdjustments aria-hidden="true" /></template></v-button>
            <EnvironmentCheckSettings v-if="route.name === 'settings-about'" :client="workspace.client" @modal-open="environmentCheckOpen = $event" />
            <v-button v-if="importKind" variant="text" class="icon-button" :aria-label="t(importTitleKey)" :title="t(importTitleKey)" :disabled="importKind === 'providers' ? settingsBusy : headerAction?.disabled" @click="providerImport?.show()"><template #icon><IconFileImport aria-hidden="true" /></template></v-button>
            <v-button v-if="headerAction" variant="text" class="icon-button" :aria-label="t(headerAction.label)" :title="t(headerAction.label)" :disabled="headerAction.disabled" :loading="headerAction.loading" @click="headerAction.run()">
              <template #icon><IconPlus v-if="route.name === 'settings' || route.name === 'settings-mcp' || route.name === 'settings-network' || route.name === 'settings-schedules' || route.name === 'settings-storage'" aria-hidden="true" /><IconReload v-else-if="route.name === 'settings-statistics'" aria-hidden="true" /><IconRefresh v-else aria-hidden="true" /></template>
            </v-button>
        </template>
        <div class="settings-body ui-page-stack">
        <nav class="settings-nav ui-page-underlay" :class="{ 'settings-directory': mobile }" :inert="mobile && !settingsIndex" :aria-label="t('settings')">
          <router-link v-for="section in visibleSections" :key="section.name" class="settings-directory-row" :to="{ name: section.name, query: sessionQuery }" :replace="!mobile" :class="{ active: route.name === section.name }" :aria-current="route.name === section.name ? 'page' : undefined"><component :is="section.icon" aria-hidden="true" /><span>{{ t(section.label) }}</span><IconChevronRight class="settings-nav-chevron" aria-hidden="true" /></router-link>
        </nav>
        <Transition name="ui-page-pane" :css="mobile">
        <div v-if="!settingsIndex" class="settings-panel ui-page-pane">
        <NetworkSettings ref="sectionActions" v-if="route.name === 'settings-network'" @modal-open="networkModalOpen = $event" />
        <SearchSettings v-if="route.name === 'settings-search'" @modal-open="searchModalOpen = $event" />
        <ScheduleSettings ref="sectionActions" v-if="route.name === 'settings-schedules'" />
        <StatisticsSettings ref="sectionActions" v-if="route.name === 'settings-statistics'" @modal-open="statisticsModalOpen = $event" />
        <MCPSettings ref="sectionActions" v-if="route.name === 'settings-mcp' && !hostCapabilities.iosApp" @modal-open="mcpModalOpen = $event" />
        <div v-else-if="route.name === 'settings-mcp'" class="settings-content">
          <v-alert type="info" show-icon :message="t('mcpIOSUnavailable')" />
        </div>
        <SkillsSettings v-if="route.name === 'settings-skills'" @modal-open="skillModalOpen = $event" />
        <ResourceStorageSettings ref="sectionActions" v-if="route.name === 'settings-storage'" @modal-open="storageModalOpen = $event" />
        <ConfigurationImport v-if="importKind" :key="importKind" ref="providerImport" :kind="importKind" @modal-open="providerImportOpen = $event" />
        <div v-if="route.name === 'settings-general'" class="settings-content appearance-settings-content">
          <div class="general-setting appearance-setting"><label id="appearance-label">{{ t('colorMode') }}</label><div class="appearance-options settings-preview-options" role="group" aria-labelledby="appearance-label"><button v-for="mode in appearances" :key="mode.value" type="button" class="settings-preview-option" :class="{ selected: appearance === mode.value }" :aria-pressed="appearance === mode.value" @click="chooseAppearance(mode.value)"><span class="appearance-preview" :data-mode="mode.value"><i></i><span><b></b><b></b><b></b></span></span><span class="appearance-option-label"><component :is="mode.icon" aria-hidden="true" />{{ t(`appearance${mode.value[0]!.toUpperCase()}${mode.value.slice(1)}`) }}</span></button></div></div>
          <div class="locale-settings general-setting" :class="{ 'locale-settings-auto': regionOptions.length <= 1 }">
            <div class="language-setting"><label for="interface-language">{{ t('language') }}</label><v-select id="interface-language" v-model:value="languageChoice" :options="languageOptions" show-search option-filter-prop="searchText" :aria-label="t('language')" /></div>
            <div v-if="regionOptions.length > 1" class="region-setting"><label for="interface-region">{{ t('countryRegion') }}</label><v-select id="interface-region" v-model:value="languagePreference" :options="regionOptions" show-search option-filter-prop="searchText" :aria-label="t('countryRegion')" /></div>
          </div>
          <section class="general-setting" aria-labelledby="reply-usage-heading">
            <h3 id="reply-usage-heading">{{ t('replyUsageSummary') }}</h3>
            <p>{{ t('replyUsageHint') }}</p>
            <div class="reply-usage-options">
              <v-checkbox v-for="(label, field) in replyUsageFields" :key="field" :checked="showsReplyUsage(field)" @update:checked="chooseReplyUsage(field, $event)">{{ t(label) }}</v-checkbox>
            </div>
          </section>
          <section v-if="clientRuntime?.login" class="general-setting" aria-labelledby="desktop-startup">
            <h3 id="desktop-startup">{{ t('desktopStartup') }}</h3>
            <div class="desktop-login-row">
              <div><label for="desktop-login">{{ t('desktopLaunchAtLogin') }}</label><p id="desktop-login-hint">{{ t('desktopLaunchAtLoginHint') }}</p></div>
              <v-switch id="desktop-login" :checked="clientRuntime.login.enabled" :disabled="!clientRuntime.login.available" :aria-label="t('desktopLaunchAtLogin')" aria-describedby="desktop-login-hint" @update:checked="toggleDesktopLogin" />
            </div>
            <v-alert v-if="clientRuntime.login.failed" type="error" role="alert" :message="t('desktopLoginFailed')" />
          </section>
          <div class="automatic-title-setting general-setting">
            <v-alert v-if="agentSettingsError" type="error" role="alert" :message="agentSettingsError" />
            <SchemaForm id="title-settings" v-model="titlesDocument" :schema="agentFieldSchemas.automaticTitles" :disabled="agentSettingsLoading || agentSettingsBusy"
              :reset-key="agentSettingsResetKeys.automaticTitles" @validity="agentFieldValidity.automaticTitles = $event" />
          </div>
        </div>
        <div v-if="route.name === 'settings-personalization'" class="settings-content personalization-settings-content">
          <v-alert v-if="agentSettingsError" type="error" role="alert" :message="agentSettingsError" />
          <section class="agent-instructions-form" aria-labelledby="global-instructions-heading">
            <div class="general-setting">
              <div class="agent-instructions-heading"><h3 id="global-instructions-heading">{{ t('globalInstructions') }}</h3><v-button :disabled="agentSettingsLoading || agentSettingsBusy" @click="instructionsLayer.open()"><IconMaximize aria-hidden="true" />{{ t('fullscreenEdit') }}</v-button></div>
              <p>{{ t('longTermInstructionsHint') }}</p>
              <figure id="global-instructions-hint" class="personalization-figure instructions-figure" :aria-label="t('instructionsFigureLabel')">
                <div class="instructions-figure-heading"><span>{{ t('instructionsFramework') }}</span><small>{{ t('instructionsGlobalScope') }}</small></div>
                <div class="instructions-workflow">
                  <div class="personalization-figure-node"><IconCompass aria-hidden="true" /><span>{{ t('instructionsUnderstand') }}</span></div>
                  <span class="personalization-figure-link" aria-hidden="true"></span>
                  <div class="personalization-figure-node"><IconTool aria-hidden="true" /><span>{{ t('instructionsAct') }}</span></div>
                  <span class="personalization-figure-link" aria-hidden="true"></span>
                  <div class="personalization-figure-node"><IconMessage aria-hidden="true" /><span>{{ t('instructionsRespond') }}</span></div>
                </div>
              </figure>

            </div>
            <aside class="instructions-local-example" aria-labelledby="instructions-local-heading">
              <div id="instructions-local-heading" class="instructions-local-heading">{{ t('instructionsDirectoryTitle') }}</div>
              <div class="instructions-local-flow">
                <div class="instructions-directory">
                  <div class="instructions-directory-name"><IconFolderOpen aria-hidden="true" /><span>{{ t('instructionsExampleDirectory') }}</span></div>
                  <div class="instructions-directory-entries">
                    <div class="instructions-directory-entry instructions-directory-file"><IconFileText aria-hidden="true" /><div><code>AGENTS.md</code><small>{{ t('instructionsCreateFile') }}</small></div></div>
                    <div class="instructions-directory-entry"><IconFolder aria-hidden="true" /><span>{{ t('instructionsSubdirectory') }}</span></div>
                  </div>
                </div>
                <span class="personalization-figure-link" aria-hidden="true"></span>
                <div class="personalization-figure-node"><IconRobot aria-hidden="true" /><span>{{ t('instructionsReadLocalRules') }}</span></div>
              </div>
              <p class="instructions-local-scope">{{ t('instructionsLocalScope') }}</p>
            </aside>
          </section>
          <section class="delegation-depth-setting general-setting" aria-labelledby="delegation-heading">
            <div class="agent-instructions-heading"><h3 id="delegation-heading">{{ t('delegationDepth') }}</h3><v-button :disabled="agentSettingsLoading || agentSettingsBusy" @click="delegationLayer.open()"><IconPencil aria-hidden="true" />{{ t('edit') }}</v-button></div>
            <div class="general-setting">
              <p id="delegation-depth-intro">{{ t('delegationDepthIntro') }}</p>
              <figure id="delegation-depth-hint" class="delegation-depth-figure" :aria-label="t('delegationDepthHint', { max: maxDelegationDepth })">
                <div class="delegation-depth-examples">
                  <div v-for="(label, depth) in delegationExamples" :key="depth" class="delegation-depth-example">
                    <strong>{{ depth }}</strong>
                    <div class="delegation-tree" aria-hidden="true">
                      <svg viewBox="0 0 100 100" preserveAspectRatio="none">
                        <path v-if="depth >= 1" d="M50 24V32 M25 40V32H75V40" />
                        <path v-if="depth >= 2" d="M25 60V68 M12.5 76V68H37.5V76 M75 60V68 M62.5 76V68H87.5V76" />
                      </svg>
                      <span v-for="node in delegationNodes.filter(node => node.level <= depth)" :key="`${node.level}-${node.x}`" class="delegation-tree-agent" :class="{ 'delegation-tree-main': node.level === 0 }" :style="{ left: `${node.x}%`, top: `${node.y}%` }"><IconRobotFace /></span>
                    </div>
                    <span>{{ t(label) }}</span>
                  </div>
                </div>
                <div class="delegation-depth-tradeoffs">
                  <div><IconUsers aria-hidden="true" /><p>{{ t('delegationDepthBenefit') }}</p></div>
                  <div class="delegation-depth-cost"><IconAlertCircle aria-hidden="true" /><p>{{ t('delegationDepthCost') }}</p></div>
                </div>
                <figcaption>{{ t('delegationDepthImpact') }}</figcaption>
              </figure>
            </div>
          </section>
          <BranchingSettings />
          <section class="general-setting" aria-labelledby="html-replies-heading">
            <v-alert v-if="replyPreferenceError" type="error" role="alert" :message="replyPreferenceError" />
            <h3 id="html-replies-heading">{{ t('htmlReplies') }}</h3>
            <div class="settings-preview-options" role="group" aria-labelledby="html-replies-heading">
              <button v-for="format in replyFormats" :key="format.id" type="button" class="settings-preview-option"
                :class="{ selected: replyPreference?.htmlReplies === format.htmlReplies }"
                :aria-pressed="replyPreference?.htmlReplies === format.htmlReplies" :aria-labelledby="`html-replies-${format.id}`"
                :aria-describedby="`html-replies-${format.id}-hint html-replies-scope`"
                :disabled="!replyPreference || agentSettingsLoading" :aria-disabled="agentSettingsBusy || undefined"
                @click="saveAgentSettings('htmlReplies', format.htmlReplies)">
                <span class="reply-format-preview" :data-format="format.id" aria-hidden="true"><i></i><b></b><b></b></span>
                <span :id="`html-replies-${format.id}`" class="settings-preview-label">{{ format.label }}</span>
                <span :id="`html-replies-${format.id}-hint`" class="settings-preview-hint">{{ t(format.hint) }}</span>
              </button>
            </div>
            <p id="html-replies-scope">{{ t('htmlRepliesScope') }}</p>
          </section>
        </div>
        <div v-if="route.name === 'settings'" class="settings-content">
          <div v-if="settings.models.length" class="settings-toolbar"><p>{{ t('manageProvidersHint') }}</p></div>
          <v-empty v-else-if="modelSettingsReady && !hasModelConfiguration && !modelSettingsProblem" class="vista-empty-state provider-empty-state">
            <template #description><h3>{{ t('chooseProviderHint') }}</h3><p>{{ t('addProviderHint') }}</p></template>
          </v-empty>
          <p v-else-if="!modelSettingsReady && !modelSettingsProblem" role="status">{{ t('uiLoading') }}</p>
          <v-alert v-if="!modelFormOpen && (settingsError || modelSettingsProblem)" type="error" role="alert" :message="settingsError || modelSettingsProblem" />
          <GenerationSettings v-if="hasModelConfiguration" :settings="settings" :client="workspace.client" :state-sync="workspace.stateSync" :disabled="settingsBusy" @saved="acceptModelSettings" @workflow-open="generationWorkflowOpen = $event">
            <div class="generation-binding" data-generation-purpose="chat">
              <div class="chat-model-controls" :class="{ 'with-reasoning': defaultReasoningModel }">
                <div class="default-model-setting">
                  <label for="generation-chat-model">{{ t('generationChat') }}</label>
                  <v-select id="generation-chat-model" :value="defaultModelKey" :options="defaultModelChoices" show-search wide-dropdown option-filter-prop="searchText" option-label-prop="fullLabel" :placeholder="t('chooseModel')" :disabled="settingsBusy || !defaultModelChoices.length" @update:value="setDefaultModel(String($event))" />
                </div>
                <div v-if="defaultReasoningModel" class="default-reasoning-setting">
                  <label for="default-reasoning-effort">{{ t('defaultReasoningEffort') }}</label>
                  <v-select id="default-reasoning-effort" :key="defaultReasoningModel.key" :value="defaultReasoningModel.defaultReasoningEffort" :options="effortChoices(defaultReasoningModel)"
                    :disabled="settingsBusy"
                    @update:value="defaultReasoningModel && setDefaultReasoning(defaultReasoningModel.key, String($event))" />
                </div>
                <p v-if="missingDefaultModel" class="provider-help" role="status">{{ t('modelUnavailable') }} · {{ t('chooseModel') }}</p>
                <div class="model-visibility-setting general-setting">
                  <div>
                    <label for="show-unrecognized-models">{{ t('showUnrecognizedModels') }}</label>
                    <p id="model-visibility-hint">{{ t('showUnrecognizedModelsHint') }}</p>
                  </div>
                  <v-switch id="show-unrecognized-models" :checked="showUnrecognizedModels" :loading="visibilityBusy" :aria-label="t('showUnrecognizedModels')" aria-describedby="model-visibility-hint" @update:checked="setShowUnrecognizedModels($event === true)" />
                </div>
              </div>
            </div>
          </GenerationSettings>
          <div v-if="providerGroups.length" class="configured-providers">
            <h3>{{ t('connectedProviders') }}</h3>
            <p v-if="settings.models.some(model => model.connectionKey)" id="provider-availability-hint" class="provider-availability-hint">{{ t('providerAvailabilityHint') }}</p>
            <div v-for="group in providerGroups" :key="group.key" class="configured-provider">
              <div class="provider-heading">
                <div class="provider-identity">
                  <div class="provider-title">
                    <strong>{{ group.name }}</strong>
                    <v-switch v-if="group.models[0]!.connectionKey" :checked="!group.models[0]!.disabled" :disabled="settingsBusy"
                      :loading="changingProvider === group.key" :aria-label="t('providerEnable', { name: group.name })"
                      aria-describedby="provider-availability-hint" @update:checked="$event ? enableProvider(group.key) : previewProviderChange(group.key, group.name, 'disable')" />
                    <span v-if="group.models[0]!.disabled" class="provider-disabled">{{ t('providerDisabled') }}</span>
                  </div>
                  <small class="provider-type">{{ providerTypeLabel(group.kind, group.protocol) }}</small>
                  <small v-if="group.baseUrl">{{ group.baseUrl }}</small>
                </div>
                <div class="actions">
                  <v-button @click="openConnectionUsage(group.models[0]!)">{{ t('connectionUsage') }}</v-button>
                  <template v-if="group.models.every(model => model.editable)">
                    <v-button :disabled="settingsBusy" @click="providerLayer.open(group.models[0]!.key)">{{ t('edit') }}</v-button>
                    <v-button danger :disabled="settingsBusy" @click="previewProviderChange(group.key, group.name, 'remove')">{{ t('disconnectProvider') }}</v-button>
                  </template>
                  <v-button v-else :disabled="settingsBusy" @click="providerLayer.open(group.models[0]!.key)">{{ t('networkProxy') }}</v-button>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div v-if="route.name === 'settings-about'" class="settings-content about-settings-content">
          <div class="about-brand">
            <VistaMark />
            <h3>Vista<small v-if="serverStatus?.version" class="about-version">{{ serverStatus.version }}</small></h3>
            <p class="about-tagline">{{ t('vistaTagline') }}</p>
          </div>
          <ModelCatalogSettings ref="sectionActions" :client="workspace.client" />
          <ResetVistaSettings v-if="debugMode" @modal-open="resetModalOpen = $event" />
          <RestartVistaSettings v-if="(!fixedListener && !canRestartFromTray) || restartModalOpen" @modal-open="restartModalOpen = $event" />
          <dl class="about-build-info">
            <template v-if="serverStatus?.binaryHash">
              <dt>{{ t('binaryHash') }}</dt>
              <dd><code :title="serverStatus.binaryHash">{{ serverStatus.binaryHash.slice(0, 12) }}</code></dd>
            </template>
            <template v-if="serverStatus?.sourceCommit">
              <dt>{{ t('sourceCommit') }}</dt>
              <dd><code :title="serverStatus.sourceCommit">{{ serverStatus.sourceCommit.slice(0, 12) }}<template v-if="serverStatus.sourceModified">-dirty</template></code></dd>
            </template>
            <template v-if="serverStatus?.hostOS">
              <dt>{{ t('hostOS') }}</dt>
              <dd>{{ serverStatus.hostOS }}</dd>
            </template>
            <dt>{{ t('runtimeEnvironment') }}</dt>
            <dd>{{ clientRuntimeLabel }}</dd>
          </dl>
        </div>
        </div>
        </Transition>
        </div>
      </WorkspaceModal>

  <v-modal :open="providerChangeOpen" :title="providerChangeTitle" :ok-text="providerChangeTitle" :z-index="1200" :width="480" class="provider-change-modal" destroy-on-hidden
    :keyboard="!settingsBusy" :mask-closable="!settingsBusy" :close-disabled="settingsBusy" :confirm-loading="settingsBusy"
    :ok-button-props="{ danger: true, disabled: !providerImpact }" :cancel-button-props="{ disabled: settingsBusy }"
    :styles="{ container: { display: 'flex', flexDirection: 'column', maxHeight: 'calc(var(--viewport-height) - 2rem)' }, body: { minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' } }"
    @cancel="!settingsBusy && cancelProviderChange()" @ok="confirmProviderChange">
    <div v-if="providerChange" class="provider-change-summary">
      <p>{{ t(disablingProvider ? 'disableProviderConfirm' : 'disconnectProviderConfirm', { name: providerChange.name }) }}</p>
      <template v-if="providerChangeError">
        <v-alert type="error" :message="t(providerChangeError)" :description="providerChangeDetail || undefined" />
        <v-button @click="loadProviderImpact">{{ t('retry') }}</v-button>
      </template>
      <template v-else-if="providerImpact">
        <p v-if="providerImpact.clearsDefault">{{ t('providerImpactClearsDefault') }} {{ t('providerImpactSessions') }}</p>
        <p v-else>{{ providerReplacementLabel ? t('providerImpactReplacement', { model: providerReplacementLabel }) : t('providerImpactDefaultUnchanged') }}</p>
        <div v-if="providerImpact.purposes?.length">
          <p>{{ t('providerImpactPurposeSelections') }}</p>
          <ul><li v-for="purpose in providerImpact.purposes" :key="purpose">{{ t(purposeLabels[purpose]) }}</li></ul>
        </div>
        <p v-if="!providerImpact.clearsDefault">{{ t('providerImpactSessions') }}</p>
      </template>
      <p v-else role="status">{{ t('providerImpactLoading') }}</p>
    </div>
  </v-modal>
  <AboutAdvancedSettings :narrow="mobile" :fixed-listener="fixedListener" :open="aboutAdvancedOpen" :client="workspace.client" :status="serverStatus" v-model:debug-mode="debugMode" />
  <v-modal history-back :open="instructionsEditorOpen" :title="t('globalInstructions')" :closable="false" :close-disabled="agentSettingsBusy" :keyboard="!agentSettingsBusy && !instructionsReloadOpen" :mask-closable="!agentSettingsBusy && !instructionsReloadOpen" :z-index="1200" width="100%"
    class="instructions-editor-modal" wrap-class-name="instructions-editor-wrap" destroy-on-hidden :initial-focus-el="instructionsFocus"
    @cancel="instructionsLayer.close()">
    <template #header-actions><v-button :disabled="agentSettingsBusy" @click="instructionsLayer.close()"><IconMinimize aria-hidden="true" />{{ t('exitFullscreenEdit') }}</v-button></template>
    <v-alert v-if="agentSettingsError" type="error" role="alert" :message="agentSettingsError" />
    <ConfirmPopover v-if="agentInstructionsConflict" popover-class="instructions-reload-popover" :z-index="1300" :show="instructionsReloadOpen" :message="t('configEditorDiscard')" :confirm-text="t('configEditorReload')" :cancel-text="t('cancel')" @update:show="instructionsReloadOpen = $event" @confirm="instructionsReloadOpen = false; loadAgentSettings(true)">
            <template #trigger><v-button @click="instructionsReloadOpen = true">{{ t('configEditorReload') }}</v-button></template>
          </ConfirmPopover>
    <template #footer><v-button variant="primary" :loading="agentSettingsBusy" :disabled="!agentFieldValidity.instructions || !canSaveAgentField('instructions')" @click="saveAgentSettings('instructions')">{{ t('saveChanges') }}</v-button></template>
    <SchemaForm id="fullscreen-agent-instructions" v-model="instructionsDocument" :schema="instructionsSchema" :uischema="instructionsUISchema" class="instructions-editor-input"
      :disabled="agentSettingsLoading || agentSettingsBusy" :reset-key="agentSettingsResetKeys.instructions" @validity="agentFieldValidity.instructions = $event" />
  </v-modal>
  <v-modal history-back :open="delegationEditorOpen" :title="t('delegationDepth')" centered :z-index="1200" width="min(480px, calc(100vw - 2rem))" :footer="null" :close-disabled="agentSettingsBusy" :keyboard="!agentSettingsBusy" :mask-closable="!agentSettingsBusy" destroy-on-hidden @cancel="delegationLayer.close()">
    <form class="delegation-depth-form" :aria-label="t('delegationDepth')" @submit.prevent="agentFieldValidity.delegationDepth && saveAgentSettings('delegationDepth')">
      <v-alert v-if="agentSettingsError" type="error" role="alert" :message="agentSettingsError" />
      <SchemaForm id="delegation-settings" v-model="delegationDocument" :schema="agentFieldSchemas.delegationDepth" :uischema="delegationUISchema" :disabled="agentSettingsLoading || agentSettingsBusy" :reset-key="agentSettingsResetKeys.delegationDepth" @validity="agentFieldValidity.delegationDepth = $event" />
      <div class="agent-instructions-footer"><v-button type="submit" variant="primary" :loading="agentSettingsBusy" :disabled="!agentFieldValidity.delegationDepth || !canSaveAgentField('delegationDepth')">{{ t('saveChanges') }}</v-button></div>
    </form>
  </v-modal>
  <v-modal mobile-page :open="modelFormOpen" :mobile-page-exit="providerLayer.pageExit" centered :z-index="1200" width="min(640px, calc(100vw - 2rem))"
    class="provider-connection-modal" :title="editingProvider ? t('editProviderConnection') : t('connectProvider')"
    :footer="null" :close-disabled="settingsBusy" :keyboard="!settingsBusy && !providerDiscardOpen" :mask-closable="!settingsBusy && !providerDiscardOpen" destroy-on-hidden
    :styles="{ body: { maxHeight: 'calc(var(--viewport-height) - 10rem)', overflowY: 'auto', overscrollBehavior: 'contain' } }"
    @cancel="providerLayer.close">
    <form v-if="modelFormOpen" class="model-form" @submit.prevent="!loginBusy && saveProviderAndClose()">
      <v-alert v-if="settingsError || modelSettingsProblem" type="error" role="alert" :message="settingsError || modelSettingsProblem" />
      <template v-if="providerConflict"><v-alert type="warning" role="alert" :message="t('networkConflict')" /><v-button type="button" @click="reloadProviderDraft">{{ t('networkReload') }}</v-button></template>
      <div v-if="editingProvider" class="provider-kind-field"><span>{{ t('provider') }}</span><span class="provider-kind-value">{{ providerTypeLabel(modelDraft.kind, editingProvider.provider) }}</span></div>
      <SchemaForm v-else id="provider-choice" class="provider-kind-select" v-model="providerChoice" :schema="providerChoiceSchema" :uischema="providerChoiceUISchema" :disabled="settingsBusy" />
      <p v-if="modelDraft.kind && modelDraft.credentialMode !== 'oauth' && !manualModelIDs" class="provider-help">{{ t(deploymentModelSelection ? 'azureModelHint' : 'providerModelsAutomatic') }}</p>
      <SchemaForm v-if="modelDraft.kind" id="model-connection-config" class="provider-public-config" v-model="modelConfig"
        :schema="modelConfigSchema" :uischema="modelConfigUISchema" :disabled="settingsBusy || loginBusy" :reset-key="modelConfigResetKey" :normalize-draft="normalizeModelConfigDraft"
        @validity="modelConfigValid = $event" @dirty="modelConfigDirty = $event" />
      <p v-if="hostCapabilities.iosApp && modelConfigSchema.properties?.baseUrl" class="provider-help">{{ t('iosLocalNetworkHint') }}</p>
      <p v-if="modelDraft.kind" class="provider-help">{{ t('configEditorPrivateHint') }}</p>
      <div v-if="modelDraft.kind" class="provider-proxy-field">
        <v-alert v-if="networkConfigData.error.value" type="error" role="alert" :message="networkConfigData.error.value" />
        <ProxySelection id="provider-proxy" v-model="modelDraft.proxyId" :profiles="proxyProfiles" :disabled="settingsBusy || loginBusy || !networkConfigData.value.value" @validity="providerProxyValid = $event" />
      </div>
      <p v-if="modelDraft.kind === 'github-copilot'" class="provider-help">{{ t('copilotAdvancedHint') }}</p>
      <fieldset v-if="modelDraft.credentialMode === 'oauth'" class="provider-login-workflow" :disabled="providerConflict || !modelConfigValid || !providerProxyValid || !networkConfigData.value.value || settingsBusy">
        <ProviderLogin :key="`${modelDraft.kind}:${modelDraft.key}`" :kind="modelDraft.kind === 'github-copilot' ? 'copilot' : 'codex'" :client="workspace.client" :name="modelDraft.name" :connection-key="modelDraft.key" :proxy-id="modelDraft.proxyId" :revision="editingProvider ? providerDraftVersion : undefined" :copilot-auth="modelDraft.copilotAuth" @busy="loginBusy = $event" @connected="providerConnected" />
      </fieldset>
      <div v-if="modelDraft.kind === 'custom'" class="provider-auth-heading provider-auth-info">
        <span>{{ t('providerAuthentication') }}</span>
        <v-tooltip :trigger="['hover', 'focus']" placement="topRight" :styles="{ root: { maxWidth: 'min(360px, calc(100vw - 32px))' } }">
          <template #title><div class="provider-auth-tooltip">
            <template v-if="authenticationHeader"><p>{{ t('customAuthHeader') }}</p><code>{{ authenticationHeader }}</code></template>
            <p v-else>{{ t('customAuthNone') }}</p>
            <p>{{ t('customAuthOverrideHint') }}</p>
          </div></template>
          <v-button class="icon-button provider-auth-help" type="button" variant="text" :aria-label="t('apiKeyHelp')"><IconAlertCircle /></v-button>
        </v-tooltip>
      </div>
      <p v-if="modelDraft.credentialMode === 'default' && (modelDraft.kind === 'amazon-bedrock' || modelDraft.kind === 'google-vertex')" class="provider-help">{{ t(modelDraft.kind === 'amazon-bedrock' ? 'awsCredentialsHint' : 'googleCredentialsHint') }}</p>
      <SchemaForm v-if="showModelCredentials" id="model-credentials" class="provider-public-config" v-model="modelCredentials" :schema="modelCredentialsSchema" :uischema="modelCredentialsUISchema"
        :disabled="settingsBusy || loginBusy" :reset-key="`${modelConfigResetKey}:${modelDraft.credentialMode}`" @validity="modelCredentialsValid = $event" @dirty="providerCredentialDirty = $event" />
      <label v-if="deploymentModelSelection" class="catalog-model-field">{{ t('model') }}<v-select :value="chosenModels[0]" :options="providerModelOptions" show-search option-filter-prop="searchText" allow-clear :placeholder="t('chooseModel')" @update:value="updateSelectedModels($event ? [String($event)] : [])" /></label>
      <v-button v-if="modelDraft.kind === 'custom' && !manualModelIDs" type="button" variant="link" :disabled="settingsBusy" @click="manualModelIDs = true">{{ t('manualModelIds') }}</v-button>
      <div v-if="manualModelIDs && modelDraft.kind === 'custom'" class="model-discovery-fallback">
        <label class="model-list-field">{{ t('manualModelIds') }}<v-select :value="chosenModels" :options="chosenModels.map(id => ({ label: modelNameById(id), searchText: `${id} ${modelNameById(id)}`, value: id }))" mode="tags" show-search option-filter-prop="searchText" allow-clear :placeholder="t('selectOrTypeModel')" :disabled="settingsBusy" @update:value="updateSelectedModels(Array.isArray($event) ? $event.map(String) : [])" /><small>{{ t('manualModelIdsHint') }}</small></label>
        <v-button type="button" variant="link" :disabled="settingsBusy" @click="clearCustomModels">{{ t('autoMode') }}</v-button>
      </div>
      <small v-if="editingProvider && modelDraft.kind === 'custom'">{{ t('changeAddressHint') }}</small>
      <div class="actions"><v-button type="button" :disabled="settingsBusy" @click="providerLayer.close">{{ t('cancel') }}</v-button><v-button v-if="modelDraft.kind && (modelDraft.credentialMode !== 'oauth' || editingProvider)" type="submit" variant="primary" :loading="settingsBusy" :disabled="settingsBusy || loginBusy || !canSaveProvider || !providerProxyValid || !networkConfigData.value.value">{{ editingProvider ? t('saveChanges') : t('connectProvider') }}</v-button></div>
    </form>
  </v-modal>
  <v-modal mobile-page :open="!!usageConnection" :mobile-page-exit="usageLayer.pageExit" :title="t('connectionUsageTitle', { name: usageConnection?.name || '' })" :footer="null"
    class="connection-usage-modal" :width="860" :z-index="1200" destroy-on-hidden @cancel="usageLayer.close()">
    <template #header-actions>
      <v-select v-model:value="usageDays" class="connection-usage-period" :options="usagePeriods" :aria-label="t('statisticsPeriod')" />
    </template>
    <ConnectionUsage v-if="usageConnection" :key="`${usageConnection.models[0]!.key}:${usageDays}`" :model-key="usageConnection.models[0]!.key" :days="usageDays" :profiles="proxyProfiles" />
  </v-modal>
  <v-modal history-back :open="!!proxyBindingTarget" :title="t('networkProxy')" :footer="null" :z-index="1200" :close-disabled="settingsBusy" :keyboard="!settingsBusy && !providerDiscardOpen" :mask-closable="!settingsBusy && !providerDiscardOpen" @cancel="providerLayer.close">
    <p>{{ proxyBindingTarget?.name }}</p><router-link :to="{ name: 'settings-network', query: sessionQuery }">{{ t('networkSettings') }}</router-link>
    <ProxySelection id="advanced-provider-proxy" v-model="proxyBindingValue" :profiles="proxyProfiles" :disabled="settingsBusy || !networkConfigData.value.value" @validity="proxyBindingValid = $event" />
    <v-alert v-if="proxyBindingConflict" type="warning" role="alert" :message="t('networkConflict')" /><v-button v-if="proxyBindingConflict" @click="reloadProxyBinding">{{ t('networkReload') }}</v-button>
    <v-alert v-if="proxyBindingError" type="error" role="alert" :message="proxyBindingError" />
    <div class="actions"><v-button :disabled="settingsBusy" @click="providerLayer.close">{{ t('cancel') }}</v-button><v-button variant="primary" :loading="settingsBusy" :disabled="!proxyBindingDirty || !proxyBindingValid || proxyBindingConflict" @click="saveProxyBinding">{{ t('saveChanges') }}</v-button></div>
  </v-modal>
  <v-modal :open="providerDiscardOpen" :title="t('networkDiscard')" :footer="null" :z-index="1400" @cancel="finishProviderDiscard(false)"><p>{{ t('configEditorDiscard') }}</p><div class="actions"><v-button @click="finishProviderDiscard(false)">{{ t('cancel') }}</v-button><v-button danger @click="finishProviderDiscard(true)">{{ t('networkDiscard') }}</v-button></div></v-modal>
</template>
<style scoped>
.reply-usage-options {
  display: flex;
  flex-wrap: wrap;
  column-gap: 1rem;
}
.reply-usage-options :deep(.ui-checkbox-wrapper) {
  display: inline-flex;
  align-items: center;
  margin: 0;
  min-height: 36px;
}
@media (pointer: coarse) {
  .reply-usage-options :deep(.ui-checkbox-wrapper) { min-height: 44px; }
}

.settings-nav { overflow-y: auto; }
.settings-nav > a { flex: none; }
.settings-panel { display: contents; }
@media (max-width: 830px) {
  .settings-body.ui-page-stack { display: grid; }
  .settings-panel { display: flex; flex-direction: column; overflow: hidden; }
}
.chat-model-controls { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px 10px; }
.chat-model-controls.with-reasoning { grid-template-columns: minmax(0, 1fr) minmax(8rem, .6fr); }
.chat-model-controls :is(.default-model-setting, .default-reasoning-setting) { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; margin: 0; }
.chat-model-controls.with-reasoning > :is(.default-model-setting, .default-reasoning-setting) { grid-row: span 2; grid-template-rows: subgrid; }
.chat-model-controls label { color: var(--text-secondary); font-size: var(--font-size-body); font-weight: 500; }
.chat-model-controls > :is(.provider-help, .model-visibility-setting) { grid-column: 1 / -1; }
.chat-model-controls .ui-select { width: 100%; }
.model-visibility-setting { margin: 0; gap: 8px; }
.provider-kind-select,.provider-kind-field,.provider-public-config,.provider-auth-info,.provider-login-workflow { grid-column: 1 / -1; min-width: 0; }
.provider-proxy-field { grid-column: 1 / -1; min-width: 0; }
.provider-login-workflow { margin: 0; padding: 0; border: 0; }
.provider-availability-hint { margin: 0; color: var(--muted); font-size: var(--font-size-small); }
:global(.provider-change-modal > .ui-modal-container > .ui-modal-footer) { flex: none; flex-wrap: wrap; }
.provider-change-summary { display: grid; justify-items: start; gap: 8px; overflow-wrap: anywhere; }
.provider-change-summary p, .provider-change-summary ul { margin: 0; }
.provider-change-summary ul { padding-inline-start: 1.5em; }
.provider-identity { min-width: 0; }
.provider-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; overflow-wrap: anywhere; }
.provider-disabled { color: var(--muted); font-size: var(--font-size-small); }
:global(.connection-usage-modal .ui-modal-container) {
  display: flex;
  flex-direction: column;
  max-height: calc(var(--viewport-height) - 32px);
  padding: 16px clamp(12px, 3vw, 24px);
}
:global(.connection-usage-modal .ui-modal-body) { min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 2px; }
:global(.connection-usage-modal .ui-modal-title) { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.connection-usage-period { width: clamp(7.25rem, 32vw, 10rem); }
@media (max-height: 480px) {
  :global(.connection-usage-modal .ui-modal-container) { padding-block: 10px; }
  :global(.connection-usage-modal .ui-modal-header) { margin-bottom: 8px; }
}
</style>

<style scoped>
.desktop-login-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.reply-format-preview{
  display:grid;
  grid-template-rows:6px repeat(2,minmax(0,1fr));
  gap:6px;
  box-sizing:border-box;
  width:100%;
  height:68px;
  padding:10px 12px;
  border:1px solid var(--border-subtle);
  border-radius:6px;
  background:var(--surface);
}
.reply-format-preview>i,.reply-format-preview>b{border-radius:3px;background:var(--border)}
.reply-format-preview>i{width:36%;background:var(--muted)}
.reply-format-preview[data-format="html"]{
  grid-template-columns:repeat(2,minmax(0,1fr));
  grid-template-rows:6px minmax(0,1fr) 8px;
}
.reply-format-preview[data-format="html"]>i{grid-column:1/-1}
.reply-format-preview[data-format="html"]>b{background:color-mix(in srgb,var(--accent) 18%,var(--surface))}
.reply-format-preview[data-format="html"]::after{
  content:"";
  grid-column:1/-1;
  width:28%;
  border:1px dashed var(--accent);
  border-radius:3px;
}
</style>
