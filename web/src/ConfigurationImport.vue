<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Empty as VEmpty, Alert as VAlert, Button as VButton, Checkbox as VCheckbox, Collapsible as VCollapsible, Input as VInput, Select as VSelect, Spin as VSpin } from './ui'
import BatchOperationModal from './BatchOperationModal.vue'
import { IconRefresh } from '@tabler/icons-vue'
import { useRouteLayer } from './composables/routeLayers'
import { useWorkspace } from './composables/useWorkspace'
import { notifyResult } from './ui/resultToast'

type ImportConnection = { id: string; name: string; providerId?: string; baseUrl?: string; reason?: string; description?: string; location?: string; warning?: string; disabled?: boolean; fileCount?: number; credentialSource?: string; credentialGroup?: string }
type Preview = { configPaths: string[]; credentialPaths?: string[]; directory?: string; fingerprint: string; connections: ImportConnection[]; plugins?: string[]; entries?: ImportConnection[] }
const props = withDefaults(defineProps<{ kind?: 'providers' | 'mcp' | 'skills' }>(), { kind: 'providers' })
const titleKey = computed(() => props.kind === 'providers' ? 'providerImport' : props.kind === 'mcp' ? 'mcpImport' : 'skillsImport')
const endpoint = computed(() => props.kind === 'providers' ? '/provider-import' : '/extension-import')
const { t } = useI18n({ useScope: 'global' })
const { client } = useWorkspace()
const emit = defineEmits<{ 'modal-open': [open: boolean] }>()
const layer = useRouteLayer('import', to => to.name === ({ providers: 'settings', mcp: 'settings-mcp', skills: 'settings-skills' })[props.kind])
const open = computed(() => layer.current.value !== undefined)
const source = ref('opencode')
const configPath = ref('')
const credentialPath = ref('')
const directory = ref('')
const preview = ref<Preview>()
const selected = ref<string[]>([])
const reading = ref(false)
const importing = ref(false)
const phase = ref<'confirm' | 'running' | 'complete'>('confirm')
const error = ref('')
const busy = computed(() => reading.value || importing.value)
let request: AbortController | undefined
const reasons: Record<string, string> = {
  existing: 'providerImportExisting', credentials: 'providerImportCredentials',
  oauth: 'providerImportOAuth', unsupported: 'providerImportUnsupported', invalid: 'providerImportInvalid',
  reference: 'providerImportReference', limit: 'providerImportLimit',
}
const extensionReasons: Record<string, string> = { existing: 'extensionImportExisting', unsupported: 'extensionImportUnsupported', invalid: 'extensionImportInvalid', files: 'extensionImportFiles', command: 'extensionImportCommand', remote: 'extensionImportRemote', format: 'extensionImportFormat', duplicate: 'extensionImportDuplicate', reference: 'providerImportReference' }
function reasonKey(reason: string) { return (props.kind === 'providers' ? reasons : extensionReasons)[reason] || 'extensionImportUnsupported' }
function requestBody(action: string) {
  return { source: source.value, action, configPath: configPath.value, ...(props.kind === 'providers' ? { credentialPath: credentialPath.value } : { kind: props.kind, directory: directory.value }) }
}
function invalidate() { preview.value = undefined; selected.value = []; error.value = '' }
function toggle(id: string, checked: boolean) {
  const group = preview.value?.connections.find(entry => entry.id === id)?.credentialGroup
  const alternatives = new Set(group ? preview.value?.connections.filter(entry => entry.credentialGroup === group).map(entry => entry.id) : [id])
  selected.value = checked ? [...selected.value.filter(value => !alternatives.has(value)), id] : selected.value.filter(value => value !== id)
}
function cancel() { layer.close() }
layer.onLeave(() => !importing.value)
async function read() {
  if (busy.value) return
  invalidate()
  reading.value = true
  const controller = new AbortController()
  request = controller
  try {
    const result = await client.request<Preview>(endpoint.value, {
      method: 'POST', signal: controller.signal,
      body: JSON.stringify(requestBody('preview')),
    })
    if (controller.signal.aborted) return
    preview.value = { ...result, connections: result.connections || result.entries || [] }
    selected.value = preview.value.connections.filter(entry => !entry.reason && !entry.credentialGroup).map(entry => entry.id)
  } catch (failure) { if (!controller.signal.aborted) error.value = failure instanceof Error ? failure.message : String(failure) }
  finally { if (request === controller) { reading.value = false; request = undefined } }
}
async function confirm() {
  if (busy.value || !preview.value || !selected.value.length) return
  const close = layer.captureClose()
  importing.value = true
  phase.value = 'running'
  error.value = ''
  const controller = new AbortController()
  request = controller
  try {
    const result = await client.request<{ imported: number }>(endpoint.value, {
      method: 'POST', signal: controller.signal,
      body: JSON.stringify({ ...requestBody('import'),
        fingerprint: preview.value.fingerprint, ids: selected.value }),
    })
    if (controller.signal.aborted) return
    importing.value = false
    phase.value = 'complete'
    // The mobile Back handler must see the unlocked dialog before traversing.
    await nextTick()
    if (controller.signal.aborted) return
    close()
    if (result.imported > 0) notifyResult(t(props.kind === 'providers' ? 'providerImportSuccess' : 'resultImported', { count: result.imported }))
  } catch (failure) {
    if (!controller.signal.aborted) { error.value = failure instanceof Error ? failure.message : String(failure); phase.value = 'confirm' }
  }
  finally { importing.value = false; if (request === controller) request = undefined }
}
function show() { void layer.open() }
watch(open, active => {
  emit('modal-open', active)
  if (!active) { request?.abort(); request = undefined; reading.value = false; return }
  source.value = 'opencode'
  configPath.value = ''
  credentialPath.value = ''
  directory.value = ''
  invalidate()
  phase.value = 'confirm'
}, { immediate: true })
onBeforeUnmount(() => { request?.abort(); emit('modal-open', false) })
defineExpose({ show })
</script>

<template>
  <BatchOperationModal mobile-page :mobile-page-exit="layer.pageExit" :open="open" :phase="phase" width="min(580px, calc(100vw - 2rem))"
    class="provider-import-modal" :title="t(titleKey)" :confirm-text="t('providerImportConfirm', { count: selected.length })"
    :total="selected.length" :confirm-disabled="busy"
    :progress-label="t(props.kind === 'providers' ? 'providerImportProgress' : 'extensionImportProgress')"
    @confirm="confirm" @cancel="cancel">
    <template #confirmation>
    <div class="provider-import-content" :aria-busy="busy">
      <v-alert type="info" show-icon :message="t(props.kind === 'providers' ? 'providerImportRecommendation' : 'extensionImportRecommendation')" />
      <label class="provider-import-source"><span>{{ t('providerImportSource') }}</span><v-select v-model:value="source" :disabled="busy" :options="[{ label: 'OpenCode', value: 'opencode' }]" :aria-label="t('providerImportSource')" /></label>
      <p class="provider-import-hint">{{ t(props.kind === 'providers' ? 'providerImportScope' : 'extensionImportScope') }}<template v-if="preview?.plugins?.length"> {{ t('providerImportAgentHint') }}</template></p>
      <v-collapsible class="provider-import-paths" :title="t('providerImportPaths')">
        <label><span>{{ t('providerImportConfigPath') }}</span><v-input v-model:value="configPath" :disabled="busy" :placeholder="preview?.configPaths.join(', ') || t('providerImportAutomatic')" :aria-label="t('providerImportConfigPath')" @update:value="invalidate" /></label>
        <label v-if="props.kind === 'providers'"><span>{{ t('providerImportAuthPath') }}</span><v-input v-model:value="credentialPath" :disabled="busy" :placeholder="preview?.credentialPaths?.join(', ') || t('providerImportAutomatic')" :aria-label="t('providerImportAuthPath')" @update:value="invalidate" /></label>
        <template v-if="props.kind !== 'providers'"><label><span>{{ t('extensionImportDirectory') }}</span><v-input v-model:value="directory" :disabled="busy" :placeholder="preview?.directory || t('providerImportAutomatic')" :aria-label="t('extensionImportDirectory')" @update:value="invalidate" /></label><p class="provider-import-hint">{{ t(props.kind === 'mcp' ? 'mcpImportDirectoryHint' : 'skillsImportDirectoryHint') }}</p></template>
      </v-collapsible>
      <div class="provider-import-read"><v-button :disabled="busy" :loading="reading" @click="read"><template #icon><IconRefresh aria-hidden="true" /></template>{{ t('providerImportRead') }}</v-button></div>
      <div v-if="reading" class="provider-import-loading" role="status"><v-spin />{{ t('providerImportReading') }}</div>
      <template v-else-if="preview">
        <p v-if="preview.connections.some(entry => entry.credentialGroup && !entry.reason)" class="provider-import-hint">{{ t('providerImportCredentialConflict') }}</p>
        <v-empty v-if="!preview.connections.length" class="vista-empty-state" :description="t(props.kind === 'providers' ? 'providerImportEmpty' : 'extensionImportEmpty')" role="status" />
        <div v-else class="provider-import-list" :aria-label="t(props.kind === 'providers' ? 'providerImportConnections' : titleKey)">
          <v-checkbox v-for="entry in preview.connections" :key="entry.id" :checked="selected.includes(entry.id)" :disabled="!!entry.reason || busy" @change="toggle(entry.id, $event.target.checked)">
            <span class="provider-import-entry"><strong>{{ entry.name }}</strong><small>{{ entry.baseUrl || entry.location || entry.providerId || entry.credentialGroup || entry.id }}</small><small v-if="entry.credentialSource">{{ t('providerImportCredentialSource', { source: entry.credentialSource }) }}</small><small v-if="entry.description">{{ entry.description }}</small><small v-if="entry.fileCount">{{ t('extensionImportFileCount', { count: entry.fileCount }) }}</small><small v-if="entry.disabled">{{ t('mcpDisabled') }}</small><small v-if="entry.warning">{{ t(entry.warning === 'oauth' ? 'extensionImportOAuth' : 'extensionImportAuth') }}</small><small v-if="entry.reason" class="provider-import-reason">{{ t(reasonKey(entry.reason)) }}</small></span>
          </v-checkbox>
        </div>
      </template>
      <v-alert v-if="error" type="error" role="alert" :message="error" />
    </div>
    </template>
  </BatchOperationModal>
</template>

<style>
.provider-import-content { display: flex; flex-direction: column; gap: 16px; }
.provider-import-source { display: flex; align-items: center; gap: 16px; }
.provider-import-source > .ui-select { flex: 1; min-width: 0; }
.provider-import-hint { margin: 0; color: var(--text-secondary); line-height: 1.65; }
.provider-import-paths > .ui-collapsible-trigger { cursor: pointer; color: var(--text-secondary); }
.provider-import-paths > .ui-collapsible-content > label { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; }
.provider-import-list { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 10px; }
.provider-import-list > .ui-checkbox-wrapper { align-items: flex-start; margin: 0; padding: 12px; }
.provider-import-list > .ui-checkbox-wrapper + .ui-checkbox-wrapper { border-top: 1px solid var(--border); }
.provider-import-list .ui-checkbox { margin-top: 4px; }
.provider-import-list .ui-checkbox + span { min-width: 0; }
.provider-import-entry { display: flex; flex-direction: column; gap: 3px; overflow-wrap: anywhere; }
.provider-import-entry > strong { font-weight: 600; }
.provider-import-entry > small { color: var(--text-secondary); font-size: var(--font-size-small); }
.provider-import-loading { display: flex; align-items: center; gap: 10px; color: var(--text-secondary); }
</style>
