import { computed, onScopeDispose, reactive, ref, shallowRef, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ControlElement, JsonSchema7, UISchemaElement } from '@jsonforms/core'
import { pageVersionAtLeast, VistaAPIError } from '@vista/client'
import type { VistaClient, createWorkspaceSync, AgentSettings, AgentSettingsSnapshot, AgentSettingsUpdate, AgentSettingsUpdateResult, GenerationKind, ModelCatalog, ModelInfo, ModelSetting, ModelSettings, PromptCaching, ProviderSetup } from '@vista/client'
import { languages } from '../i18n/languages.ts'
import { notifyResult } from '../ui/resultToast'
import { readLanguagePreference, setLanguagePreference, type LanguagePreference } from '../i18n'

type ProviderImpact = {
  settingsRevision: string
  replacement?: Pick<ModelInfo, 'key' | 'id' | 'name' | 'modelName'>
  purposes: GenerationKind[]
  clearsDefault: boolean
}
type ProviderChange = { key: string; name: string; action: 'disable' | 'remove' }
type ProviderChangeError = 'providerImpactFailed' | 'providerChangeConflict' | 'providerChangeFailed'

type SettingsDependencies = {
  client: VistaClient
  scopeActive: () => boolean
  stateSync: ReturnType<typeof createWorkspaceSync>
  modelCatalog: Ref<ModelCatalog>
}

export function useProviderSettings({ client, scopeActive, stateSync, modelCatalog }: SettingsDependencies, personalizationActive: () => boolean) {
  const { t, locale } = useI18n({ useScope: 'global' })
  const lifetime = new AbortController()
  let agentSettingsRevision = 0
  onScopeDispose(() => { agentSettingsRevision++; lifetime.abort() })
  const canReport = () => scopeActive() && !lifetime.signal.aborted
  function reportSaved(message: string) {
    if (canReport()) notifyResult(message)
  }
  function api<T = unknown>(path: string, options?: RequestInit) { return client.request<T>(path, options) }
  const languagePreference = ref<LanguagePreference>(readLanguagePreference())
  const languageChoice = computed({
    get: () => languages.find(language => language.value === languagePreference.value)?.language ?? 'auto',
    set: (value: string) => {
      if (value === 'auto') languagePreference.value = 'auto'
      else {
        const first = languages.find(language => language.language === value)
        if (first) languagePreference.value = first.value
      }
    },
  })
  const languageOptions = computed(() => [
    { label: t('automaticLanguage'), value: 'auto', searchText: `${t('automaticLanguage')} Auto 自动 自動` },
    ...[...new Set(languages.map(language => language.language))].map(value => {
      const variants = languages.filter(language => language.language === value)
      const label = variants[0]!.label
      return { label, value, searchText: `${label} ${label.normalize('NFD').replace(/\p{M}/gu, '')} ${variants.map(language => `${language.value} ${language.aliases}`).join(' ')}` }
    }),
  ])
  const regionOptions = computed(() => {
    const names = new Intl.DisplayNames([locale.value], { type: 'region' })
    return languages.filter(language => language.language === languageChoice.value).map(language => {
      const label = names.of(language.region)!
      return { label, value: language.value, searchText: `${label} ${language.region}` }
    })
  })
  let languageRevision = 0
  watch(languagePreference, async preference => {
    const revision = ++languageRevision
    try {
      const saved = await setLanguagePreference(preference)
      if (saved !== undefined && canReport() && revision === languageRevision) {
        notifyResult(t(saved ? 'resultLanguageUpdated' : 'resultNotPersisted'), saved ? 'success' : 'info')
      }
    }
    catch (cause) {
      if (revision !== languageRevision) return
      window.dispatchEvent(new CustomEvent('vista:asset-error', { detail: cause }))
    }
  })

  const settingsBusy = ref(false)
  const settingsError = ref('')
  const visibilityBusy = ref(false)
  const showUnrecognizedModels = computed(() => !!modelCatalog.value.showUnrecognizedModels)
  async function setShowUnrecognizedModels(enabled: boolean) {
    if (visibilityBusy.value || showUnrecognizedModels.value === enabled) return
    visibilityBusy.value = true
    settingsError.value = ''
    try {
      await api('/preferences', { method: 'PATCH', body: JSON.stringify({ showUnrecognizedModels: enabled }) })
      reportSaved(t(enabled ? 'resultShowing' : 'resultHidden', { item: t('resultUnrecognizedModels') }))
    }
    catch (cause) { settingsError.value = cause instanceof Error ? cause.message : String(cause) }
    finally { visibilityBusy.value = false }
  }
  const settings = ref<ModelSettings>({ default: '', models: [] })
  const modelSettingsReady = ref(false)
  const modelSettingsLoadError = ref('')
  const agentInstructions = ref('')
  const agentInstructionsPath = ref('')
  const savedAgentInstructions = ref('')
  const agentInstructionsSHA256 = ref('missing')
  const agentInstructionsConflict = ref(false)
  const delegationDepth = ref(1)
  const savedDelegationDepth = ref(1)
  const maxDelegationDepth = ref(8)
  const automaticTitles = ref(true)
  const savedAutomaticTitles = ref(true)
  const replyPreference = shallowRef<AgentSettingsSnapshot>()
  const replyPreferenceError = ref('')
  const agentSettingsBusy = ref(false)
  const agentSettingsLoading = ref(false)
  const agentSettingsError = ref('')
  const agentSettingsResetKey = ref(0)
  type AgentField = 'instructions' | 'delegationDepth' | 'automaticTitles'
  const agentSettingsResetKeys = reactive<Record<AgentField, number>>({ instructions: 0, delegationDepth: 0, automaticTitles: 0 })
  function canSaveAgentField(field: AgentField) {
    return !agentSettingsLoading.value && !agentSettingsBusy.value && !(field === 'instructions' && agentInstructionsConflict.value) && (field === 'instructions' ? agentInstructions.value !== savedAgentInstructions.value : field === 'delegationDepth' ? delegationDepth.value !== savedDelegationDepth.value : automaticTitles.value !== savedAutomaticTitles.value)
  }
  const agentSettingsDraft = computed<Record<string, unknown>>({
    get: () => ({ instructions: agentInstructions.value, delegationDepth: delegationDepth.value, automaticTitles: automaticTitles.value }),
    set: value => {
      if (typeof value.instructions === 'string') agentInstructions.value = value.instructions
      if (typeof value.delegationDepth === 'number') delegationDepth.value = value.delegationDepth
      if (typeof value.automaticTitles === 'boolean') automaticTitles.value = value.automaticTitles
    },
  })
  const agentSettingsSchema = computed<JsonSchema7>(() => ({
    type: 'object', additionalProperties: false,
    required: ['instructions', 'delegationDepth', 'automaticTitles'],
    properties: {
      instructions: { type: 'string', title: t('globalInstructions') },
      delegationDepth: { type: 'integer', minimum: 0, maximum: maxDelegationDepth.value, title: t('delegationDepth'), description: t('delegationDepthHint', { max: maxDelegationDepth.value }) },
      automaticTitles: { type: 'boolean', title: t('automaticTitles'), description: t('automaticTitlesHint') },
    },
  }))
  let agentSettingsRead: Promise<AgentSettings> | undefined
  function readAgentSettings() {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])
    return agentSettingsRead ??= api<AgentSettings>('/agent-settings', { signal }).finally(() => { agentSettingsRead = undefined })
  }
  function acceptReplyPreference({ htmlReplies, version }: Partial<AgentSettingsSnapshot>) {
    if (typeof htmlReplies !== 'boolean' || typeof version !== 'string') return
    const current = replyPreference.value?.version
    if (current !== version && pageVersionAtLeast(current, version)) return
    replyPreference.value = { htmlReplies, version }
    replyPreferenceError.value = ''
  }
  watch(personalizationActive, (active, _, onCleanup) => {
    if (!active) return
    onCleanup(stateSync.subscribe(['agent-settings'], async (_, signal, point) => {
      if (point.agentSettings) { acceptReplyPreference(point.agentSettings); return }
      const target = `${point.epoch}:${point.revisions['agent-settings']}`
      if (pageVersionAtLeast(replyPreference.value?.version, target)) return
      // Initial loads share the existing GET. A missing push only recovers the
      // reply preference, never the instructions or delegation editor drafts.
      const pending = agentSettingsRead
      try {
        let saved = await readAgentSettings()
        if (pending && !signal.aborted && saved.version && !pageVersionAtLeast(saved.version, target)) saved = await readAgentSettings()
        if (!signal.aborted) acceptReplyPreference(saved)
      } catch (e) {
        if (signal.aborted) return
        if (!pending) replyPreferenceError.value = String(e)
        // Do not acknowledge a revision that was not recovered. Reuse the stream retry.
        throw new Error('Could not recover the reply preference', { cause: e })
      }
    }))
  }, { immediate: true })
  async function loadAgentSettings(onlyInstructions = false) {
    const revision = ++agentSettingsRevision
    agentSettingsLoading.value = true
    agentSettingsError.value = ''
    try {
      const result = await readAgentSettings()
      if (revision !== agentSettingsRevision) return
      agentInstructions.value = result.instructions
      agentInstructionsPath.value = result.instructionsPath
      agentInstructionsSHA256.value = result.instructionsSha256
      agentInstructionsConflict.value = false
      savedAgentInstructions.value = result.instructions
      agentSettingsResetKeys.instructions++
      if (!onlyInstructions) {
        if (personalizationActive()) acceptReplyPreference(result)
        delegationDepth.value = result.delegationDepth
        savedDelegationDepth.value = result.delegationDepth
        maxDelegationDepth.value = result.maxDelegationDepth
        automaticTitles.value = result.automaticTitles
        savedAutomaticTitles.value = result.automaticTitles
        agentSettingsResetKey.value++
        agentSettingsResetKeys.delegationDepth++
        agentSettingsResetKeys.automaticTitles++
      }
    } catch (e) { if (revision === agentSettingsRevision) agentSettingsError.value = String(e) }
    finally { if (revision === agentSettingsRevision) agentSettingsLoading.value = false }
  }
  async function saveAgentSettings(field: AgentField | 'htmlReplies', enabled?: boolean) {
    // Keep partial-update semantics: unchanged fields may have been edited elsewhere.
    const input: AgentSettingsUpdate = {}
    if (field === 'htmlReplies') {
      if (agentSettingsLoading.value || agentSettingsBusy.value || !replyPreference.value || enabled === undefined || enabled === replyPreference.value.htmlReplies) return
      input.htmlReplies = enabled
    } else if (!canSaveAgentField(field)) return
    if (field === 'instructions' && agentInstructions.value !== savedAgentInstructions.value) { input.instructions = agentInstructions.value; input.expectedSha256 = agentInstructionsSHA256.value }
    if (field === 'delegationDepth' && delegationDepth.value !== savedDelegationDepth.value) input.delegationDepth = delegationDepth.value
    if (field === 'automaticTitles' && automaticTitles.value !== savedAutomaticTitles.value) input.automaticTitles = automaticTitles.value
    const revision = agentSettingsRevision
    const replyEpoch = replyPreference.value?.version.split(':')[0]
    agentSettingsBusy.value = true
    agentSettingsError.value = ''
    try {
      const saved = await api<AgentSettingsUpdateResult>('/agent-settings', { method: 'PUT', body: JSON.stringify(input) })
      if (revision !== agentSettingsRevision) return
      if (input.instructions !== undefined) { savedAgentInstructions.value = input.instructions; agentInstructionsSHA256.value = saved!.instructionsSha256! }
      if (input.delegationDepth !== undefined) savedDelegationDepth.value = input.delegationDepth
      if (input.automaticTitles !== undefined) savedAutomaticTitles.value = input.automaticTitles
      let current = true
      if (input.htmlReplies !== undefined) {
        if (typeof saved?.htmlReplies !== 'boolean' || typeof saved.version !== 'string') throw new Error('Invalid agent settings acknowledgement')
        const currentEpoch = replyPreference.value?.version.split(':')[0], savedEpoch = saved.version.split(':')[0]
        if (currentEpoch === replyEpoch || currentEpoch === savedEpoch) acceptReplyPreference(saved)
        const applied = replyPreference.value
        current = !!applied && applied.version.split(':')[0] === savedEpoch && applied.htmlReplies === input.htmlReplies && saved.htmlReplies === input.htmlReplies
      }
      agentSettingsResetKey.value++
      for (const key of ['instructions', 'delegationDepth', 'automaticTitles'] as const) if (input[key] !== undefined) agentSettingsResetKeys[key]++
      if (current) {
        if (input.htmlReplies !== undefined) reportSaved(t('resultReplyFormat', { format: input.htmlReplies ? 'HTML' : 'Markdown' }))
        else if (input.automaticTitles !== undefined) reportSaved(t(input.automaticTitles ? 'resultEnabled' : 'resultDisabled', { item: t('automaticTitles') }))
        else reportSaved(t('resultSavedNextRun', { item: t(field === 'instructions' ? 'globalInstructions' : 'delegationDepth') }))
      }
    } catch (e) { if (revision === agentSettingsRevision) {
      if (field === 'instructions' && e instanceof VistaAPIError && e.status === 409) { agentInstructionsConflict.value = true; agentSettingsError.value = t('configEditorChanged') }
      else agentSettingsError.value = String(e)
    } }
    finally { agentSettingsBusy.value = false }
  }
  const emptyDraft = () => ({ promptCaching: {} as PromptCaching, proxyId: '', key: '', kind: '', apiFormat: 'openai-chat', headers: [] as { name: string; value: string }[], copilotAuth: { enterpriseUrl: '', clientId: '' }, name: '', providerId: '', baseUrl: '', apiKey: '', credentialMode: 'apiKey', accessToken: '', region: '', project: '', location: '', resourceName: '', deploymentId: '', apiVersion: '' })
  const modelDraft = ref(emptyDraft())
  const providerSetups = ref<ProviderSetup[]>([])
  const modelFormOpen = ref(false)
  const providerDraftVersion = ref('')
  const providerConflict = computed(() => !!modelDraft.value.key && !!providerDraftVersion.value && settings.value.settingsRevision !== providerDraftVersion.value)
  const chosenModels = ref<string[]>([])
  const manualModelIDs = ref(false)
  let draftRevision = 0
  let connectionRequest: AbortController | undefined
  onScopeDispose(() => { draftRevision++; connectionRequest?.abort() })
  watch(modelDraft, () => { draftRevision++ }, { deep: true, flush: 'sync' })
  watch(() => [modelDraft.value.proxyId, modelDraft.value.baseUrl, modelDraft.value.apiFormat, modelDraft.value.apiKey, modelDraft.value.credentialMode, JSON.stringify(modelDraft.value.headers)], () => {
    if (modelDraft.value.kind !== 'custom') return
    manualModelIDs.value = false
    chosenModels.value = []
    settingsError.value = ''
  }, { flush: 'sync' })
  const editingProvider = computed(() => settings.value.models.find(model => model.key === modelDraft.value.key))
  const providerOptions = computed(() => providerSetups.value
    // Prefer the shared native setup. A media-only entry for the same service
    // is still editable when it already exists (e.g. previously saved URLs).
    .filter(setup => !setup.generationOnly || setup.id === modelDraft.value.kind || !providerSetups.value.some(other => other.id === setup.id.slice('media-'.length)))
    .map(setup => ({ label: setup.id === 'custom' ? t('customProvider') : setup.name, value: setup.id, searchText: `${setup.id} ${setup.name} ${setup.aliases || ''} ${setup.id === 'custom' ? t('customProvider') : ''}` }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' })))
  const providerChoice = computed<Record<string, unknown>>({ get: () => ({ kind: modelDraft.value.kind }), set: value => { if (typeof value.kind === 'string' && value.kind !== modelDraft.value.kind) changeProvider(value.kind) } })
  const providerChoiceSchema = computed<JsonSchema7>(() => ({ type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { type: 'string', title: t('provider'), enum: ['', ...providerOptions.value.map(option => option.value)] } } }))
  const providerChoiceUISchema = computed<ControlElement>(() => ({ type: 'Control', scope: '#/properties/kind', options: {
    showSearch: true, placeholder: t('chooseProvider'), enumLabels: { '': t('chooseProvider'), ...Object.fromEntries(providerOptions.value.map(option => [option.value, option.label])) },
    enumSearchText: Object.fromEntries(providerOptions.value.map(option => [option.value, option.searchText])),
  } }))
  const selectedSetup = computed(() => providerSetups.value.find(setup => setup.id === modelDraft.value.kind))
  const deploymentModelSelection = computed(() => modelDraft.value.kind === 'azure')
  const providerModelOptions = computed(() => selectedSetup.value?.models?.map(model => ({ label: model.name || model.id, value: model.id, searchText: `${model.name} ${model.id}` })) || [])
  const apiFormatLabels: Record<string, string> = { 'openai-chat': 'OpenAI Chat Completions', 'openai-responses': 'OpenAI Responses', anthropic: 'Anthropic Messages', gemini: 'Google Gemini generateContent', cohere: 'Cohere Chat v2' }
  const apiFormatOptions = computed(() => (selectedSetup.value?.apiFormats || []).map(value => ({ value, label: apiFormatLabels[value] || value })))
  const credentialOptions = computed(() => (selectedSetup.value?.credentialModes || []).map(mode => ({ value: mode, label: mode === 'bearer' ? 'Bearer' : mode === 'x-api-key' || mode === 'x-goog-api-key' ? mode : t(mode === 'apiKey' ? 'apiKey' : mode === 'none' ? 'noAuthentication' : mode === 'accessToken' ? 'providerAccessToken' : modelDraft.value.kind === 'amazon-bedrock' ? 'awsDefaultCredentials' : modelDraft.value.kind === 'google-vertex' ? 'googleDefaultCredentials' : 'noAuthentication') })))
  const usesAPIKey = computed(() => modelDraft.value.credentialMode === 'apiKey' || modelDraft.value.kind === 'custom' && modelDraft.value.credentialMode !== 'none')
  const authenticationHeader = computed(() => modelDraft.value.credentialMode === 'none' ? '' : modelDraft.value.credentialMode === 'bearer' ? 'Authorization: Bearer API_KEY' : `${modelDraft.value.credentialMode}: API_KEY`)
  const cacheFormatOptions = computed(() => ['none', ...(
    modelDraft.value.apiFormat === 'openai-chat' ? ['openai', 'anthropic', 'alibaba']
      : modelDraft.value.apiFormat === 'openai-responses' ? ['openai']
        : modelDraft.value.apiFormat === 'anthropic' ? ['anthropic']
          : modelDraft.value.apiFormat === 'gemini' ? ['gemini'] : [])])
  const cacheKeyEnabled = computed(() => {
    const form = modelDraft.value, options = form.promptCaching
    if (options.format === 'none') return false
    if (options.key !== undefined) return options.key
    if (options.format === 'openai') return true
    const saved = editingProvider.value
    return form.apiFormat === 'openai-responses' && form.baseUrl === saved?.baseUrl && saved.provider === form.apiFormat && !!saved.responsesRoute
  })
  const cacheFormat = computed(() => {
    const options = modelDraft.value.promptCaching
    if (options.format && options.format !== 'auto') return options.format
    if (options.cachedContent && modelDraft.value.apiFormat === 'gemini') return 'gemini'
    return cacheKeyEnabled.value ? 'openai' : 'none'
  })
  const modelConfigValid = ref(true)
  const modelConfigDirty = ref(false)
  const modelConfigResetKey = ref(0)
  // This allowlist is deliberately separate from the credential-bearing connection draft.
  const publicModelFields = {
    name: { label: 'providerName', maxLength: 64 },
    baseUrl: { label: 'baseUrl', maxLength: 2048 },
    region: { label: 'providerRegion', maxLength: 64 },
    project: { label: 'googleCloudProject', maxLength: 128 },
    location: { label: 'providerLocation', maxLength: 64 },
    resourceName: { label: 'azureResourceName', maxLength: 128 },
    deploymentId: { label: 'azureDeploymentName', maxLength: 128 },
    apiVersion: { label: 'azureApiVersion', maxLength: 32 },
  } as const
  type PublicModelField = keyof typeof publicModelFields
  const modelConfigFields = computed(() => ['name', ...(selectedSetup.value?.fields || [])]
    .filter((field): field is PublicModelField => Object.hasOwn(publicModelFields, field)
      && (field !== 'baseUrl' || modelDraft.value.credentialMode !== 'oauth')))
  const modelConfigSchema = computed<JsonSchema7>(() => {
    const properties: Record<string, JsonSchema7> = {}
    for (const field of modelConfigFields.value) {
      properties[field] = { type: 'string', title: t(publicModelFields[field].label), maxLength: publicModelFields[field].maxLength }
      if (field === 'baseUrl' || field === 'resourceName' || field === 'deploymentId') properties[field]!.pattern = '\\S'
    }
    if (modelDraft.value.kind === 'custom') properties.apiFormat = { type: 'string', title: t('conversationAPIFormat'), enum: apiFormatOptions.value.length ? apiFormatOptions.value.map(option => option.value) : [modelDraft.value.apiFormat] }
    if (credentialOptions.value.length && modelDraft.value.credentialMode !== 'oauth') {
      properties.credentialMode = { type: 'string', title: t('providerAuthentication'), enum: credentialOptions.value.map(option => option.value) }
    }
    if (modelDraft.value.kind === 'custom') {
      properties.cacheFormat = { type: 'string', title: t('promptCacheCompatibility'), description: t('promptCacheCompatibilityHint'), enum: cacheFormatOptions.value }
    }
    if (modelDraft.value.kind === 'github-copilot') properties.copilotAuth = {
      type: 'object', title: t('advancedSettings'), additionalProperties: false, required: ['enterpriseUrl', 'clientId'],
      properties: {
        enterpriseUrl: { type: 'string', title: t('copilotEnterpriseURL'), maxLength: 2048 },
        clientId: { type: 'string', title: 'OAuth Client ID', maxLength: 200 },
      },
    }
    return {
      type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
      ...(modelDraft.value.kind === 'google-vertex' ? {
        if: { properties: { credentialMode: { not: { const: 'apiKey' } } }, required: ['credentialMode'] },
        then: { properties: { project: { pattern: '\\S' } } },
      } : {}),
    }
  })
  const modelConfigUISchema = computed<UISchemaElement>(() => {
    const control = (field: string, options?: Record<string, unknown>): ControlElement => ({ type: 'Control', scope: `#/properties/${field}`, ...(options ? { options } : {}) })
    const elements: UISchemaElement[] = modelConfigFields.value.map(field => control(field, {
      placeholder: field === 'name' ? modelDraft.value.kind === 'custom' ? t('providerNameExample') : selectedSetup.value?.name
        : field === 'baseUrl' ? selectedSetup.value?.baseUrl || 'https://provider.example/v1' : undefined,
    }))
    if (modelDraft.value.kind === 'custom') elements.push(control('apiFormat', { enumLabels: Object.fromEntries(apiFormatOptions.value.map(option => [option.value, option.label])) }))
    if (credentialOptions.value.length && modelDraft.value.credentialMode !== 'oauth') elements.push(control('credentialMode', { enumLabels: Object.fromEntries(credentialOptions.value.map(option => [option.value, option.label])) }))
    if (modelDraft.value.kind === 'custom') elements.push({
      type: 'Group', label: t('advancedSettings'), elements: [
        control('cacheFormat', { enumLabels: { none: t('promptCacheNoHints'), openai: 'OpenAI', anthropic: 'Anthropic', alibaba: 'Alibaba Qwen', gemini: 'Gemini' } }),
      ],
    } as UISchemaElement)
    if (modelDraft.value.kind === 'github-copilot') elements.push({
      type: 'Group', label: t('advancedSettings'), elements: [
        control('copilotAuth/properties/enterpriseUrl', { placeholder: 'company.ghe.com' }),
        control('copilotAuth/properties/clientId', { placeholder: t('copilotDefaultClient') }),
      ],
    } as UISchemaElement)
    return { type: 'VerticalLayout', elements }
  })
  const modelConfig = computed<Record<string, unknown>>({
    get: () => {
      const form = modelDraft.value
      const value: Record<string, unknown> = Object.fromEntries(modelConfigFields.value.map(field => [field, form[field]]))
      if (modelDraft.value.kind === 'custom') {
        value.apiFormat = form.apiFormat
        value.cacheFormat = cacheFormat.value
      }
      if (credentialOptions.value.length && form.credentialMode !== 'oauth') value.credentialMode = form.credentialMode
      if (form.kind === 'github-copilot') value.copilotAuth = { enterpriseUrl: form.copilotAuth.enterpriseUrl, clientId: form.copilotAuth.clientId }
      return value
    },
    set: value => {
      const changedDestination = modelDraft.value.kind === 'custom' && (
        typeof value.apiFormat === 'string' && value.apiFormat !== modelDraft.value.apiFormat
        || typeof value.baseUrl === 'string' && value.baseUrl !== modelDraft.value.baseUrl)
      if (changedDestination) modelDraft.value.promptCaching = {}
      if (typeof value.credentialMode === 'string' && value.credentialMode !== modelDraft.value.credentialMode) changeCredentialMode(value.credentialMode)
      if (typeof value.baseUrl === 'string' && value.baseUrl !== modelDraft.value.baseUrl) changeCustomBaseURL(value.baseUrl)
      for (const field of modelConfigFields.value) {
        if (field !== 'baseUrl' && typeof value[field] === 'string') modelDraft.value[field] = value[field]
      }
      if (modelDraft.value.kind === 'custom' && typeof value.apiFormat === 'string') modelDraft.value.apiFormat = value.apiFormat
      if (modelDraft.value.kind === 'custom' && !changedDestination) {
        const options = { ...modelDraft.value.promptCaching }
        if (typeof value.cacheFormat === 'string' && value.cacheFormat !== cacheFormat.value) {
          delete options.key; delete options.ttl; delete options.retention; delete options.cachedContent
          options.format = value.cacheFormat as PromptCaching['format']
        }
        if (JSON.stringify(modelDraft.value.promptCaching) !== JSON.stringify(options)) modelDraft.value.promptCaching = options
      }
      const auth = value.copilotAuth as Record<string, unknown> | undefined
      if (modelDraft.value.kind === 'github-copilot' && auth) {
        if (typeof auth.enterpriseUrl === 'string') modelDraft.value.copilotAuth.enterpriseUrl = auth.enterpriseUrl
        if (typeof auth.clientId === 'string') modelDraft.value.copilotAuth.clientId = auth.clientId
      }
    },
  })
  function normalizeModelConfigDraft(value: Record<string, unknown>) {
    if (modelDraft.value.kind !== 'custom') return value
    // Normalize before SchemaForm validates and emits. Normalizing only in the
    // setter would leave its active editor with stale values and a conflict.
    if (value.apiFormat !== modelDraft.value.apiFormat || value.baseUrl !== modelDraft.value.baseUrl) {
      return { ...value, cacheFormat: 'none' }
    }
    return value
  }
  function resetModelConfigEditor() {
    modelConfigDirty.value = false
    modelConfigResetKey.value++
  }
  watch([modelConfigValid, modelConfigDirty], () => { draftRevision++ }, { flush: 'sync' })
  function sameCredentialDestination() {
    const previous = editingProvider.value
    const form = modelDraft.value
    const base = (url: string) => form.kind === 'github-copilot' ? url.replace(/\/+$/, '').replace(/\/v1$/, '') : url.trim()
    return !!previous && base(previous.baseUrl || '') === base(form.baseUrl) && ['resourceName', 'region', 'project', 'location'].every(field => (previous[field as keyof ModelSetting] || '') === form[field as keyof typeof form])
  }
  function canReuseHeader(name: string) {
    return sameCredentialDestination() && !!editingProvider.value?.headerNames?.some(saved => saved.toLowerCase() === name.trim().toLowerCase())
  }
  const modelCredentialsValid = ref(true)
  const showModelCredentials = computed(() => !!modelDraft.value.kind && (usesAPIKey.value || modelDraft.value.credentialMode === 'accessToken' || modelDraft.value.kind === 'custom'))
  const modelCredentials = computed<Record<string, unknown>>({
    get: () => ({ apiKey: modelDraft.value.apiKey, accessToken: modelDraft.value.accessToken, headers: modelDraft.value.headers.map(header => ({ ...header })) }),
    set: value => { modelDraft.value.apiKey = value.apiKey as string; modelDraft.value.accessToken = value.accessToken as string; modelDraft.value.headers = value.headers as { name: string; value: string }[] },
  })
  const modelCredentialsSchema = computed<JsonSchema7>(() => ({ type: 'object', additionalProperties: false, required: ['apiKey', 'accessToken', 'headers'], properties: {
    apiKey: { type: 'string', title: t(modelDraft.value.kind === 'opencode' || modelDraft.value.kind === 'opencode-go' ? 'opencodeApiKey' : 'providerApiKey'), writeOnly: true, minLength: usesAPIKey.value && !(editingProvider.value?.hasApiKey && sameCredentialDestination()) ? 1 : 0, maxLength: 4096 },
    accessToken: { type: 'string', title: t('providerAccessToken'), writeOnly: true, minLength: modelDraft.value.credentialMode === 'accessToken' && !(editingProvider.value?.hasAccessToken && sameCredentialDestination()) ? 1 : 0, maxLength: 4096 },
    headers: { type: 'array', title: t('customHeaders'), maxItems: 32, items: { type: 'object', additionalProperties: false, required: ['name', 'value'], properties: {
      name: { type: 'string', title: t('headerName'), minLength: 1, maxLength: 256, default: '' },
      value: { type: 'string', title: t('headerValue'), writeOnly: true, maxLength: 8192, default: '' },
    } } },
  } }))
  const modelCredentialsUISchema = computed<UISchemaElement>(() => {
    const elements: ControlElement[] = []
    if (usesAPIKey.value) elements.push({ type: 'Control', scope: '#/properties/apiKey', options: { placeholder: editingProvider.value?.hasApiKey ? t('reuseSavedKey') : t('enterApiKey') } })
    if (modelDraft.value.credentialMode === 'accessToken') elements.push({ type: 'Control', scope: '#/properties/accessToken', options: { placeholder: editingProvider.value?.hasAccessToken ? t('reuseSavedKey') : t('enterAccessToken') } })
    if (modelDraft.value.kind === 'custom') elements.push({ type: 'Control', scope: '#/properties/headers', options: { showErrorsOnBlur: true, detail: {
      type: 'HorizontalLayout', elements: ['name', 'value'].map(name => ({ type: 'Control', scope: `#/properties/${name}`, options: { showErrorsOnBlur: true, hideLabel: true, placeholder: name === 'name' ? `${t('headerName')} *` : t('headerValue') } })),
    } } })
    return { type: 'VerticalLayout', elements }
  })
  const canSaveProvider = computed(() => {
    if (providerConflict.value) return false
    const form = modelDraft.value
    if (!modelConfigValid.value || !selectedSetup.value || showModelCredentials.value && !modelCredentialsValid.value) return false
    const headerNames = form.headers.map(header => header.name.trim().toLowerCase())
    if (new Set(headerNames).size !== headerNames.length || form.headers.some(header => !header.name.trim() || !header.value && !canReuseHeader(header.name))) return false
    if ((manualModelIDs.value || deploymentModelSelection.value) && (!chosenModels.value.length || chosenModels.value.length > (form.kind === 'azure' ? 1 : 16) || chosenModels.value.some(id => !id.trim() || id.length > 200))) return false
    const previous = editingProvider.value
    if (form.credentialMode === 'oauth') return !!previous && (form.kind !== 'github-copilot'
      || form.copilotAuth.enterpriseUrl.trim() === (previous.copilotAuth?.enterpriseUrl || '') && form.copilotAuth.clientId.trim() === (previous.copilotAuth?.clientId || ''))
    if (form.credentialMode === 'default' || form.credentialMode === 'none') return true
    if (form.credentialMode === 'accessToken') return !!form.accessToken || !!(previous?.hasAccessToken && sameCredentialDestination())
    return !!form.apiKey || !!(previous?.hasApiKey && sameCredentialDestination())
  })
  function updateSelectedModels(ids: string[]) { chosenModels.value = [...new Set(ids.map(id => id.trim()).filter(Boolean))] }
  function clearCustomModels() { manualModelIDs.value = false; chosenModels.value = []; settingsError.value = '' }
  function setManualModelIDs(enabled: boolean) {
    if (enabled) { manualModelIDs.value = true; return }
    clearCustomModels()
  }
  function changeProvider(kind: string) {
    const setup = providerSetups.value.find(item => item.id === kind)
    modelDraft.value = { ...emptyDraft(), kind, baseUrl: setup?.baseUrl || '', credentialMode: setup?.credentialModes?.[0] || 'apiKey', region: kind === 'amazon-bedrock' ? 'us-east-1' : '', location: kind === 'google-vertex' ? 'us-central1' : '' }
    resetModelConfigEditor()
    clearCustomModels()
  }
  function changeCustomBaseURL(value: string) { modelDraft.value.baseUrl = value; if (modelDraft.value.kind === 'custom') { clearCustomModels() } }
  function changeCredentialMode(mode: string) {
    modelDraft.value.credentialMode = mode
    if (modelDraft.value.kind !== 'custom' || mode === 'none') modelDraft.value.apiKey = ''
    modelDraft.value.accessToken = ''
  }
  function settingProviderName(model: Pick<ModelInfo, 'name' | 'providerId' | 'provider'>) {
    return model.name || providerSetups.value.find(setup => setup.id === model.providerId)?.name || model.providerId || model.provider
  }
  function resetModelDraft() {
    modelDraft.value = emptyDraft()
    resetModelConfigEditor()
    clearCustomModels()
  }
  function showModelForm() {
    providerDraftVersion.value = settings.value.settingsRevision || ''
    modelFormOpen.value = true
  }
  function startProviderConnection() { resetModelDraft(); showModelForm() }
  function cancelModelForm() { resetModelDraft(); modelFormOpen.value = false }
  let settingsRevision = 0
  let setupsRevision = 0
  let catalogRevision = ''
  let unsubscribeModels: (() => void) | undefined
  function acceptModelSettings(models: ModelSettings) {
    const [epoch, revision] = models.settingsRevision?.split(':') ?? []
    const [previousEpoch, previousRevision] = settings.value.settingsRevision?.split(':') ?? []
    if (epoch && epoch === previousEpoch && Number(revision) < Number(previousRevision)) return
    settingsRevision++
    settings.value = models
    modelSettingsReady.value = true
  }
  async function readModelSettings(signal?: AbortSignal) {
    const revision = ++settingsRevision
    const models = await api<ModelSettings>('/model-config', { signal })
    if (signal?.aborted || revision !== settingsRevision) return
    acceptModelSettings(models)
  }
  async function readProviderSetups(signal?: AbortSignal) {
    const revision = ++setupsRevision
    const setups = await api<ProviderSetup[]>('/provider-config', { signal })
    if (!signal?.aborted && revision === setupsRevision) providerSetups.value = setups
  }
  onScopeDispose(() => { settingsRevision++; setupsRevision++; unsubscribeModels?.() })
  async function loadModelSettings() {
    if (unsubscribeModels) return
    unsubscribeModels = stateSync.subscribe(['models', 'catalog'], async (topics, signal, snapshots) => {
      const catalog = snapshots.catalog
      const nextRevision = catalog ? `${catalog.revision}:${catalog.mediaRevision || ''}` : ''
      const settingsRevision = snapshots.models?.settingsRevision
      try {
        await Promise.all([
          topics.includes('models') && (!settingsRevision || settingsRevision !== settings.value.settingsRevision) ? readModelSettings(signal) : Promise.resolve(),
          (!providerSetups.value.length || topics.includes('catalog') && !catalog?.updating && (!nextRevision || nextRevision !== catalogRevision))
            ? readProviderSetups(signal) : Promise.resolve(),
        ])
        if (signal.aborted) return
        if (catalog && !catalog.updating) catalogRevision = nextRevision
        modelSettingsLoadError.value = ''
      } catch (cause) {
        if (!signal.aborted) modelSettingsLoadError.value = cause instanceof Error ? cause.message : String(cause)
        throw cause
      }
    })
  }
  function editProvider(model: ModelSetting) {
    clearCustomModels()
    modelDraft.value = { ...emptyDraft(), promptCaching: JSON.parse(JSON.stringify(model.promptCaching || {})) as PromptCaching, proxyId: model.proxyId || '', key: model.key, kind: model.kind || '', apiFormat: model.provider, headers: (model.headerNames || []).map(name => ({ name, value: '' })), copilotAuth: { enterpriseUrl: model.copilotAuth?.enterpriseUrl || '', clientId: model.copilotAuth?.clientId || '' }, name: model.name || '', providerId: model.providerId || '', baseUrl: model.baseUrl || '', credentialMode: model.credentialMode || 'apiKey', region: model.region || '', project: model.project || '', location: model.location || '', resourceName: model.resourceName || '', deploymentId: model.deploymentId || '', apiVersion: model.apiVersion || '' }
    chosenModels.value = settings.value.models.filter(item => model.connectionId ? item.connectionId === model.connectionId : item.key === model.key).map(item => item.id).filter(Boolean)
    manualModelIDs.value = modelDraft.value.kind === 'custom' && chosenModels.value.length > 0
    settingsError.value = ''
    resetModelConfigEditor()
    showModelForm()
  }
  const providerGroups = computed(() => {
    const groups = new Map<string, { key: string; name: string; kind: string; protocol: string; baseUrl: string; models: ModelSetting[] }>()
    for (const model of settings.value.models) {
      const kind = model.kind || ''
      const key = model.connectionKey || model.connectionId || (kind === 'custom' ? `custom:${model.provider}:${model.baseUrl || ''}` : kind || `${model.provider}:${model.providerId || ''}:${model.baseUrl || ''}`)
      if (!groups.has(key)) groups.set(key, { key, name: settingProviderName(model), kind, protocol: model.provider, baseUrl: model.baseUrl || '', models: [] })
      groups.get(key)!.models.push(model)
    }
    return [...groups.values()]
  })
  const changingProvider = ref('')
  async function enableProvider(key: string) {
    const revision = settings.value.settingsRevision
    if (settingsBusy.value || !revision) return
    settingsBusy.value = true
    changingProvider.value = key
    settingsError.value = ''
    try {
      const saved = await api<ModelSettings>('/provider-config', { method: 'PATCH', body: JSON.stringify({ key, disabled: false, revision }) })
      acceptModelSettings(saved)
      reportSaved(t('resultConnectionEnabled'))
    } catch (cause) { settingsError.value = cause instanceof Error ? cause.message : String(cause) }
    finally { changingProvider.value = ''; settingsBusy.value = false }
  }
  async function saveProvider() {
    if (settingsBusy.value || !canSaveProvider.value) return
    const form = modelDraft.value
    const revision = draftRevision
    const request = new AbortController()
    connectionRequest = request
    settingsBusy.value = true
    settingsError.value = ''
    try {
      const saved = await api<ModelSettings>('/provider-config', { method: editingProvider.value ? 'PUT' : 'POST', signal: request.signal, body: JSON.stringify({
        key: form.key, name: form.name.trim(), proxyId: form.proxyId, revision: editingProvider.value ? providerDraftVersion.value : undefined,
        provider: selectedSetup.value?.generationOnly ? 'generation' : form.kind === 'custom' ? form.apiFormat : 'catalog',
        headers: form.kind === 'custom' ? Object.fromEntries(form.headers.map(header => [header.name.trim(), header.value])) : undefined,
        providerId: selectedSetup.value?.generationOnly ? form.kind.slice('media-'.length) : form.kind,
        promptCaching: form.kind === 'custom' ? form.promptCaching : undefined,
        baseUrl: form.baseUrl.trim(), apiKey: usesAPIKey.value ? form.apiKey : '',
        credentialMode: form.credentialMode, accessToken: form.credentialMode === 'accessToken' ? form.accessToken : '',
        region: form.region.trim(), project: form.project.trim(), location: form.location.trim(),
        resourceName: form.resourceName.trim(), deploymentId: form.deploymentId.trim(), apiVersion: form.apiVersion.trim(),
        ids: manualModelIDs.value || deploymentModelSelection.value ? chosenModels.value : [],
        clearManualModels: form.kind === 'custom' && editingProvider.value && !manualModelIDs.value ? true : undefined,
      }) })
      if (request.signal.aborted) return
      acceptModelSettings(saved)
      return revision === draftRevision
    } catch (e) {
      if (revision !== draftRevision) return
      settingsError.value = e instanceof Error ? e.message : String(e)
    }
    finally { if (connectionRequest === request) connectionRequest = undefined; settingsBusy.value = false }
  }
  const providerChange = shallowRef<ProviderChange>()
  const providerChangeOpen = ref(false)
  const providerImpact = shallowRef<ProviderImpact>()
  const providerChangeError = ref<ProviderChangeError>()
  const providerChangeDetail = ref('')
  let impactRequest: AbortController | undefined
  function cancelProviderChange() {
    impactRequest?.abort()
    impactRequest = undefined
    // Keep the summary stable during the dialog's exit animation.
    providerChangeOpen.value = false
  }
  onScopeDispose(cancelProviderChange)
  function changeError(cause: unknown, fallback: ProviderChangeError): ProviderChangeError {
    if (cause instanceof VistaAPIError) {
      if (cause.status === 409) return 'providerChangeConflict'
    }
    return fallback
  }
  function changeErrorDetail(cause: unknown, kind: ProviderChangeError): string {
    if (kind === 'providerChangeConflict') return ''
    if (cause instanceof VistaAPIError) {
      const detail = cause.message.trim()
      if (detail && !/^HTTP \d+$/.test(detail)) return detail
    }
    return ''
  }
  async function loadProviderImpact() {
    const target = providerChange.value
    if (!providerChangeOpen.value || !target || impactRequest || settingsBusy.value) return
    const request = new AbortController()
    impactRequest = request
    providerImpact.value = undefined
    providerChangeError.value = undefined
    providerChangeDetail.value = ''
    try {
      const impact = await api<ProviderImpact>(`/provider-config/impact?${new URLSearchParams({ key: target.key })}`, { signal: request.signal })
      if (request.signal.aborted) return
      if (impact?.settingsRevision) providerImpact.value = impact
      else providerChangeError.value = 'providerImpactFailed'
    } catch (cause) {
      if (!request.signal.aborted) {
        const kind = changeError(cause, 'providerImpactFailed')
        providerChangeError.value = kind
        providerChangeDetail.value = changeErrorDetail(cause, kind)
      }
    } finally { if (impactRequest === request) impactRequest = undefined }
  }
  function previewProviderChange(key: string, name: string, action: ProviderChange['action']) {
    if (providerChangeOpen.value || settingsBusy.value) return
    providerChange.value = { key, name, action }
    providerChangeOpen.value = true
    void loadProviderImpact()
  }
  async function confirmProviderChange() {
    const target = providerChange.value, impact = providerImpact.value
    if (!providerChangeOpen.value || !target || !impact || settingsBusy.value) return
    const input = { key: target.key, revision: impact.settingsRevision, expectedReplacement: impact.replacement?.key ?? '',
      expectedClearsDefault: impact.clearsDefault }
    settingsBusy.value = true
    settingsError.value = ''
    providerChangeDetail.value = ''
    const stillOpen = () => providerChangeOpen.value && providerChange.value === target
    try {
      if (target.action === 'disable') {
        const saved = await api<ModelSettings>('/provider-config', { method: 'PATCH', body: JSON.stringify({ ...input, disabled: true }) })
        if (stillOpen()) acceptModelSettings(saved)
      } else await api('/provider-config', { method: 'DELETE', body: JSON.stringify(input) })
      if (stillOpen()) { reportSaved(t(target.action === 'disable' ? 'resultConnectionDisabled' : 'resultConnectionRemoved')); cancelProviderChange() }
    } catch (cause) {
      if (!stillOpen()) return
      providerImpact.value = undefined
      const kind = changeError(cause, 'providerChangeFailed')
      providerChangeError.value = kind
      providerChangeDetail.value = changeErrorDetail(cause, kind)
    } finally { settingsBusy.value = false }
  }
  async function setDefaultModel(key: string) {
    if (settingsBusy.value || key === (modelCatalog.value.conversationDefault ?? modelCatalog.value.default)) return
    settingsBusy.value = true
    settingsError.value = ''
    try {
      await api('/model-config', { method: 'PATCH', body: JSON.stringify({ key }) })
      reportSaved(t('resultDefaultModelUpdated'))
    } catch (e) { settingsError.value = e instanceof Error ? e.message : String(e) }
    finally { settingsBusy.value = false }
  }
  async function setDefaultReasoning(key: string, effort: string) {
    if (settingsBusy.value || modelCatalog.value.models.find(model => model.key === key)?.defaultReasoningEffort === effort) return
    settingsBusy.value = true
    settingsError.value = ''
    try {
      await api('/preferences', { method: 'PATCH', body: JSON.stringify({ reasoningByModelKey: { [key]: effort } }) })
      reportSaved(t('resultUpdated', { item: t('defaultReasoningEffort') }))
    } catch (e) { settingsError.value = e instanceof Error ? e.message : String(e) }
    finally { settingsBusy.value = false }
  }
  return {
    languagePreference, languageChoice, languageOptions, regionOptions, settingsBusy, settingsError,
    showUnrecognizedModels, visibilityBusy, setShowUnrecognizedModels,
    providerChange, providerChangeOpen, providerImpact, providerChangeError, providerChangeDetail,
    previewProviderChange, loadProviderImpact, cancelProviderChange, confirmProviderChange, settings, modelSettingsReady, modelSettingsLoadError,
    agentInstructions, agentInstructionsPath, savedAgentInstructions,
    maxDelegationDepth,
    agentSettingsDraft, agentSettingsSchema, agentSettingsResetKey,
    agentSettingsResetKeys, canSaveAgentField,
    agentSettingsBusy, agentSettingsLoading, agentSettingsError, agentInstructionsConflict,
    replyPreference, replyPreferenceError, loadAgentSettings, saveAgentSettings, modelDraft, modelFormOpen, chosenModels,
    acceptModelSettings,
    providerDraftVersion, providerConflict, manualModelIDs, canReuseHeader, editingProvider, providerOptions, canSaveProvider,
    providerChoice, providerChoiceSchema, providerChoiceUISchema,
    selectedSetup, deploymentModelSelection, providerModelOptions, usesAPIKey, authenticationHeader,
    modelConfig, modelConfigSchema, modelConfigUISchema, modelConfigValid, modelConfigDirty, modelConfigResetKey, normalizeModelConfigDraft,
    modelCredentials, modelCredentialsSchema, modelCredentialsUISchema, modelCredentialsValid, showModelCredentials,
    updateSelectedModels, changeProvider, clearCustomModels, setManualModelIDs,
    startProviderConnection, cancelModelForm, loadModelSettings, editProvider, providerGroups,
    saveProvider, setDefaultModel, setDefaultReasoning, enableProvider, changingProvider,
  }
}
