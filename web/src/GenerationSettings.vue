<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { IconUpload } from '@tabler/icons-vue'
import { Alert as VAlert, Button as VButton, Input as VInput, Modal as VModal, Select as VSelect, Switch as VSwitch } from './ui'
import type { VistaClient, createWorkspaceSync, GenerationKind, GenerationOption, ModelSettings } from '@vista/client'
import { displayModelName, modelPickerOptions } from './composables/usePresentation'
import { MAX_COMFY_WORKFLOW_BYTES, parseComfyWorkflow, pickImageField, pickPromptField, type ComfyWorkflowNode } from './state/comfyWorkflow'
import { notifyResult } from './ui/resultToast'

const props = defineProps<{ settings: ModelSettings; client: VistaClient; stateSync: ReturnType<typeof createWorkspaceSync>; disabled?: boolean }>()
const emit = defineEmits<{ saved: [ModelSettings]; 'workflow-open': [boolean] }>()
const { t, locale } = useI18n()
const kinds = ['image', 'video', 'decision'] as const
const labels = { image: 'generationImage', video: 'generationVideo', decision: 'generationDecision' } as const
const candidates = ref<GenerationOption[]>()
const pendingKinds = ref<GenerationKind[]>([])
const candidateError = ref('')
const saveError = ref('')
const busy = ref(false)
const workflowChoice = ref<GenerationOption>()
const workflowFileInput = ref<HTMLInputElement | null>(null)
const revision = ref('')
const workflowName = ref('')
const parsedNodes = ref<ComfyWorkflowNode[]>([])
const workflow = ref<{
  workflow?: unknown
  promptNode?: string
  promptField?: string
  outputNode?: string
  imageNode?: string
  imageField?: string
  cloud?: boolean
  randomizeSeed?: boolean
}>({})
const parsedNodeMap = computed(() => new Map(parsedNodes.value.map(node => [node.id, node])))
const promptNodeOptions = computed(() => parsedNodes.value
  .filter(node => node.stringFields.length > 0)
  .map(node => ({ label: node.label, value: node.id, searchText: `${node.id} ${node.classType} ${node.title}` })))
const outputNodeOptions = computed(() => parsedNodes.value
  .map(node => ({ label: node.label, value: node.id, searchText: `${node.id} ${node.classType} ${node.title}` })))
const selectedPromptFields = computed(() => {
  const node = workflow.value.promptNode ? parsedNodeMap.value.get(workflow.value.promptNode) : undefined
  return node ? node.stringFields.map(field => ({ label: field, value: field })) : []
})
const selectedImageFields = computed(() => {
  const node = workflow.value.imageNode ? parsedNodeMap.value.get(workflow.value.imageNode) : undefined
  return node ? node.stringFields.map(field => ({ label: field, value: field })) : []
})
const conflict = computed(() => !!workflowChoice.value && props.settings.settingsRevision !== revision.value)
const saved = (kind: GenerationKind) => props.settings.generation?.find(item => item.kind === kind)
const valueKey = (connection: string | undefined, model: string) => JSON.stringify([connection || '', model])
const byKind = computed(() => Object.fromEntries(kinds.map(kind => {
  const rows = (candidates.value || []).filter(row => row.kind === kind)
  const options = modelPickerOptions(rows.map(row => ({ key: valueKey(row.connection, row.model), id: row.model, modelName: row.name, connectionId: row.connection, name: row.connectionName, provider: '' })), locale.value,
    model => model.name || '', model => `${model.name} · ${displayModelName(model)}`)
  return [kind, { rows, options }]
})) as Record<GenerationKind, { rows: GenerationOption[]; options: ReturnType<typeof modelPickerOptions> }>)
const selected = (kind: GenerationKind) => {
  const binding = saved(kind)
  return binding ? byKind.value[kind].rows.find(row => row.connection === binding.connection && row.model === binding.model) : undefined
}
let rosterRevision = ''
const stop = props.stateSync.subscribe(['models', 'catalog'], async (topics, signal, snapshots) => {
  const catalog = snapshots.catalog
  const catalogRevision = catalog && !catalog.updating ? `${catalog.revision}:${catalog.mediaRevision || ''}` : ''
  if (candidates.value && !topics.includes('models') && (!catalogRevision || catalogRevision === rosterRevision)) return
  try {
    const result = await props.client.request<{ options: GenerationOption[]; pending: GenerationKind[] }>('/generation-roster', { signal })
    if (signal.aborted) return
    candidates.value = result.options
    pendingKinds.value = result.pending
    candidateError.value = ''
    if (catalogRevision) rosterRevision = catalogRevision
  } catch (cause) {
    if (!signal.aborted) candidateError.value = String(cause)
    throw cause
  }
})
let disposed = false
onScopeDispose(() => { disposed = true; stop(); emit('workflow-open', false) })

function closeWorkflow() { workflowChoice.value = undefined; parsedNodes.value = []; emit('workflow-open', false) }
function editWorkflow(choice: GenerationOption) {
  const prior = saved(choice.kind)
  const same = prior?.model === choice.model && prior.connection === choice.connection
  const restored = same ? (prior?.options as typeof workflow.value | undefined) : undefined
  workflow.value = restored ? { ...restored, randomizeSeed: restored.randomizeSeed !== false } : { randomizeSeed: true }
  workflowName.value = ''
  parsedNodes.value = []
  revision.value = props.settings.settingsRevision || ''
  workflowChoice.value = choice
  saveError.value = ''
  emit('workflow-open', true)
}
function selectPromptNode(id: unknown) {
  const next = typeof id === 'string' ? id : ''
  workflow.value.promptNode = next
  const node = parsedNodeMap.value.get(next)
  if (node && (!workflow.value.promptField || !node.stringFields.includes(workflow.value.promptField))) {
    workflow.value.promptField = pickPromptField(node.stringFields) || 'text'
  }
}
function selectImageNode(id: unknown) {
  const next = typeof id === 'string' ? id : ''
  workflow.value.imageNode = next || undefined
  if (!next) {
    workflow.value.imageField = undefined
    return
  }
  const node = parsedNodeMap.value.get(next)
  if (node && (!workflow.value.imageField || !node.stringFields.includes(workflow.value.imageField))) {
    workflow.value.imageField = pickImageField(node.stringFields) || 'image'
  }
}
async function loadWorkflow(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0], current = workflowChoice.value
  input.value = ''
  if (!file || !current) return
  try {
    if (file.size > MAX_COMFY_WORKFLOW_BYTES) throw new Error(t('generationWorkflowInvalid'))
    const payload = JSON.parse(await file.text())
    const parsed = parseComfyWorkflow(payload, current.kind === 'video' ? 'video' : 'image')
    if (current !== workflowChoice.value) return
    if (!parsed.ok) {
      parsedNodes.value = []
      workflow.value.workflow = undefined
      workflowName.value = ''
      saveError.value = t(parsed.error === 'ui_format' ? 'generationWorkflowUiFormat' : 'generationWorkflowInvalid')
      return
    }
    const byId = new Map(parsed.nodes.map(node => [node.id, node]))
    workflow.value.workflow = parsed.workflow
    parsedNodes.value = parsed.nodes
    workflowName.value = file.name
    const existingPrompt = workflow.value.promptNode ? byId.get(workflow.value.promptNode) : undefined
    if (existingPrompt && existingPrompt.stringFields.length > 0) {
      if (!workflow.value.promptField || !existingPrompt.stringFields.includes(workflow.value.promptField)) {
        workflow.value.promptField = pickPromptField(existingPrompt.stringFields) || 'text'
      }
    } else {
      workflow.value.promptNode = parsed.suggested.promptNode || ''
      workflow.value.promptField = parsed.suggested.promptField || 'text'
    }
    if (!workflow.value.outputNode || !byId.has(workflow.value.outputNode)) {
      workflow.value.outputNode = parsed.suggested.outputNode || ''
    }
    if (current.kind === 'video') {
      const existingImage = workflow.value.imageNode ? byId.get(workflow.value.imageNode) : undefined
      if (existingImage && existingImage.stringFields.length > 0) {
        if (!workflow.value.imageField || !existingImage.stringFields.includes(workflow.value.imageField)) {
          workflow.value.imageField = pickImageField(existingImage.stringFields) || 'image'
        }
      } else {
        workflow.value.imageNode = parsed.suggested.imageNode
        workflow.value.imageField = parsed.suggested.imageField
      }
    }
    saveError.value = ''
  } catch {
    if (current === workflowChoice.value) {
      parsedNodes.value = []
      workflow.value.workflow = undefined
      workflowName.value = ''
      saveError.value = t('generationWorkflowInvalid')
    }
  }
}
function workflowPayload() {
  const promptNode = (workflow.value.promptNode || '').trim()
  const promptField = (workflow.value.promptField || '').trim()
  const outputNode = (workflow.value.outputNode || '').trim()
  const imageNode = (workflow.value.imageNode || '').trim()
  const imageField = (workflow.value.imageField || '').trim()
  return {
    ...(workflow.value.workflow ? { workflow: workflow.value.workflow } : {}),
    promptNode,
    ...(promptField ? { promptField } : {}),
    outputNode,
    ...(imageNode ? { imageNode, ...(imageField ? { imageField } : {}) } : {}),
    ...(workflow.value.cloud ? { cloud: true } : {}),
    randomizeSeed: workflow.value.randomizeSeed !== false,
  }
}
async function persist(kind: GenerationKind, choice?: GenerationOption, automatic = false) {
  if (busy.value || conflict.value || props.disabled) return false
  busy.value = true
  saveError.value = ''
  try {
    const generation = choice ? { kind, model: choice.model, connection: choice.connection, ...(choice.workflow ? { options: workflowPayload() } : {}) } : { kind, model: '' }
    const result = await props.client.request<ModelSettings>('/model-config', {
      method: 'PATCH', body: JSON.stringify({ generation, revision: choice?.workflow ? revision.value : props.settings.settingsRevision }),
    })
    if (disposed) return false
    if (!automatic) closeWorkflow()
    emit('saved', result)
    if (!automatic) notifyResult(t(choice ? 'resultGenerationUpdated' : 'resultGenerationCleared', { purpose: t(labels[kind]) }))
    return true
  } catch (error) { saveError.value = error instanceof Error ? error.message : String(error); return false }
  finally { busy.value = false }
}
function choose(kind: GenerationKind, value: unknown) {
  if (value === undefined || value === '') { if (saved(kind)) void persist(kind); return }
  const choice = byKind.value[kind].rows.find(row => valueKey(row.connection, row.model) === value)
  if (!choice) return
  if (choice.workflow) editWorkflow(choice)
  else if (choice !== selected(kind)) void persist(kind, choice)
}
const pendingSet = computed(() => new Set(pendingKinds.value))
const staleKinds = computed(() => candidates.value ? kinds.filter(kind => !!saved(kind) && !selected(kind) && !pendingSet.value.has(kind)) : [])
function placeholder(kind: GenerationKind) {
  if (!candidates.value) return t('uiLoading')
  if (saved(kind) && !selected(kind) && pendingSet.value.has(kind)) return t('uiLoading')
  if (!byKind.value[kind].options.length) return t(pendingSet.value.has(kind) ? 'uiLoading' : 'generationUnavailable')
  return t('generationUnconfigured')
}
let autoClearing = false
async function clearStale() {
  if (autoClearing || busy.value || conflict.value || props.disabled || workflowChoice.value) return
  if (!staleKinds.value.length) return
  autoClearing = true
  try {
    while (!disposed && !conflict.value && !props.disabled && !workflowChoice.value) {
      const kind = staleKinds.value[0]
      if (!kind || !await persist(kind, undefined, true)) break
      await nextTick()
    }
  } finally { autoClearing = false }
}
watch([() => staleKinds.value.join(','), () => props.settings.settingsRevision, () => props.disabled, () => !!workflowChoice.value],
  clearStale, { immediate: true, flush: 'post' })
const keepsWorkflow = computed(() => !!workflowChoice.value && !!saved(workflowChoice.value.kind)?.hasWorkflow &&
  saved(workflowChoice.value.kind)?.connection === workflowChoice.value.connection && saved(workflowChoice.value.kind)?.model === workflowChoice.value.model)
</script>

<template>
  <section class="generation-settings">
    <h3>{{ t('generationModels') }}</h3>
    <p class="generation-models-hint">{{ t('generationModelsHint') }}</p>
    <slot />
    <div v-for="kind in kinds" :key="kind" class="generation-binding" :data-generation-purpose="kind">
      <label :for="`generation-${kind}-model`">{{ t(labels[kind]) }}</label>
      <div class="generation-selection">
        <v-select :id="`generation-${kind}-model`" :aria-label="t(labels[kind])" :value="selected(kind) ? valueKey(selected(kind)!.connection, selected(kind)!.model) : undefined"
          :options="byKind[kind].options" show-search option-filter-prop="searchText" option-label-prop="fullLabel" allow-clear
          :disabled="busy || disabled || !byKind[kind].options.length" :placeholder="placeholder(kind)" @update:value="choose(kind, $event)" />
        <small v-if="selected(kind)?.noFirstFrame" class="generation-note">{{ t('generationNoFirstFrame') }}</small>
        <v-button v-if="selected(kind)?.workflow" :disabled="busy || disabled" @click="editWorkflow(selected(kind)!)">{{ t('edit') }}</v-button>
      </div>
    </div>
    <v-alert v-if="candidateError || saveError && !workflowChoice" type="error" role="alert" :message="candidateError || saveError" />
    <v-modal v-if="workflowChoice" :open="true" centered :z-index="1200" width="min(520px, calc(100vw - 2rem))" destroy-on-hidden
      :styles="{ body: { maxHeight: 'calc(var(--viewport-height) - 10rem)', overflowY: 'auto', overscrollBehavior: 'contain' } }"
      :title="t(labels[workflowChoice.kind])" :ok-text="t('saveChanges')" :cancel-text="t('cancel')"
      :confirm-loading="busy" :closable="!busy" :close-disabled="busy" :keyboard="!busy" :mask-closable="!busy"
      :cancel-button-props="{ disabled: busy }"
      :ok-button-props="{ disabled: conflict || (!keepsWorkflow && !workflow.workflow) || !(workflow.promptNode || '').trim() || !(workflow.outputNode || '').trim() }"
      @cancel="closeWorkflow" @ok="persist(workflowChoice.kind, workflowChoice)">
      <v-alert v-if="saveError || conflict" type="error" role="alert" :message="saveError || t('generationSettingsChanged')" />
      <div class="generation-fields">
        <div class="workflow-file-field">
          <input ref="workflowFileInput" class="visually-hidden" type="file" accept=".json,application/json" tabindex="-1" aria-hidden="true" :disabled="busy" @change="loadWorkflow" />
          <div class="workflow-file-control">
            <v-button type="button" :disabled="busy" @click="workflowFileInput?.click()"><IconUpload aria-hidden="true" />{{ t('generationWorkflow') }}</v-button>
            <span v-if="workflowName" class="generation-note workflow-file-name">{{ workflowName }}</span>
          </div>
          <small v-if="!workflowName && keepsWorkflow" class="generation-note">{{ t('generationWorkflowSaved') }}</small>
        </div>
        <div class="generation-field">
          <label for="generation-prompt-node">{{ t('generationPromptNode') }}</label>
          <v-select v-if="promptNodeOptions.length" id="generation-prompt-node" :aria-label="t('generationPromptNode')" :value="workflow.promptNode || undefined" :options="promptNodeOptions" show-search option-filter-prop="searchText" :disabled="busy" @update:value="selectPromptNode" />
          <v-input v-else id="generation-prompt-node" v-model:value="workflow.promptNode" :disabled="busy" />
        </div>
        <div class="generation-field">
          <label for="generation-prompt-field">{{ t('generationPromptField') }}</label>
          <v-select v-if="selectedPromptFields.length" id="generation-prompt-field" :aria-label="t('generationPromptField')" :value="workflow.promptField || undefined" :options="selectedPromptFields" :disabled="busy" @update:value="workflow.promptField = String($event || '')" />
          <v-input v-else id="generation-prompt-field" v-model:value="workflow.promptField" placeholder="text" :disabled="busy" />
        </div>
        <div class="generation-field">
          <label for="generation-output-node">{{ t('generationOutputNode') }}</label>
          <v-select v-if="outputNodeOptions.length" id="generation-output-node" :aria-label="t('generationOutputNode')" :value="workflow.outputNode || undefined" :options="outputNodeOptions" show-search option-filter-prop="searchText" :disabled="busy" @update:value="workflow.outputNode = String($event || '')" />
          <v-input v-else id="generation-output-node" v-model:value="workflow.outputNode" :disabled="busy" />
        </div>
        <template v-if="workflowChoice.kind === 'video'">
          <div class="generation-field">
            <label for="generation-image-node">{{ t('generationImageNode') }}</label>
            <v-select v-if="promptNodeOptions.length" id="generation-image-node" :aria-label="t('generationImageNode')" :value="workflow.imageNode || undefined" :options="promptNodeOptions" show-search allow-clear option-filter-prop="searchText" :disabled="busy" @update:value="selectImageNode" />
            <v-input v-else id="generation-image-node" v-model:value="workflow.imageNode" :disabled="busy" />
          </div>
          <div v-if="(workflow.imageNode || '').trim()" class="generation-field">
            <label for="generation-image-field">{{ t('generationImageField') }}</label>
            <v-select v-if="selectedImageFields.length" id="generation-image-field" :aria-label="t('generationImageField')" :value="workflow.imageField || undefined" :options="selectedImageFields" :disabled="busy" @update:value="workflow.imageField = String($event || '')" />
            <v-input v-else id="generation-image-field" v-model:value="workflow.imageField" placeholder="image" :disabled="busy" />
          </div>
        </template>
        <div class="workflow-option">
          <label for="generation-randomize-seed">{{ t('generationRandomizeSeed') }}</label>
          <v-switch id="generation-randomize-seed" :checked="workflow.randomizeSeed !== false" :disabled="busy" :aria-label="t('generationRandomizeSeed')" @update:checked="workflow.randomizeSeed = $event" />
        </div>
        <div class="workflow-option">
          <label for="generation-comfy-cloud">Comfy Cloud</label>
          <v-switch id="generation-comfy-cloud" :checked="!!workflow.cloud" :disabled="busy" aria-label="Comfy Cloud" @update:checked="workflow.cloud = $event" />
        </div>
      </div>
    </v-modal>
  </section>
</template>

<style scoped>
.generation-settings{margin-block:14px 20px}
.generation-models-hint{margin:0 0 4px;color:var(--muted);font-size:var(--font-size-small)}
.generation-binding,:slotted(.generation-binding){display:grid;grid-template-columns:minmax(0,1fr);gap:6px;padding-block:8px}
.generation-binding>label,:slotted(.generation-binding)>label{font-weight:500}
.generation-selection{display:grid;gap:5px;min-width:0}
.generation-selection .ui-select{width:100%}
.generation-note{color:var(--muted)}
.generation-fields{display:grid;gap:14px;margin-block:12px}
.generation-field,.workflow-file-field{display:grid;gap:6px;min-width:0}
.generation-field>label,.workflow-option>label{font-weight:500}
.generation-field .ui-select,.generation-field .ui-input{width:100%}
.workflow-file-control{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.workflow-file-name{min-width:0;overflow-wrap:anywhere}
.workflow-option{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-block:2px}
.workflow-option>label{cursor:pointer}
</style>
