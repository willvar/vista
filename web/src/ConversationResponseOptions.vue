<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { IconAdjustmentsHorizontal } from '@tabler/icons-vue'
import { Button as VButton, Popover as VPopover, Select as VSelect } from './ui'
import { useWorkspace } from './composables/useWorkspace'
import { displayModelName } from './composables/usePresentation'
import { visibleModels } from './state/modelVisibility'

const { t } = useI18n({ useScope: 'global' })
const { conversation, busy, senderDisabled, route, mobileSessionsOpen, modelCatalog, modelChoices, modelsReady } = useWorkspace()
const { selectedModel, selectedModelInfo, selectedReasoning, reasoningChoices, selectedProcessingTier, processingTiers, chooseProcessingTier,
  modelOverrideKey, chooseModelOverride, canChooseModel, pendingModelLocked, agentWorking } = conversation
const open = ref(false)
const modelID = useId()
const modelHintID = useId()
const effortID = useId()
const effortHintID = useId()
const tierID = useId()
const hintID = useId()
const badgeID = useId()
const hasReasoningChoices = computed(() => reasoningChoices.value.length > 1)
const hasProcessingTier = computed(() => !!(processingTiers.value.length || selectedProcessingTier.value))
// Group and label models only when the popover mounts its options.
const modelCount = computed(() => visibleModels(modelCatalog.value).length)
const showModelChoice = computed(() => modelCount.value > 1 || !!modelOverrideKey.value || modelCount.value > 0 && !selectedModel.value)
const hasResponseOptions = computed(() => modelsReady.value && (showModelChoice.value || hasReasoningChoices.value || hasProcessingTier.value))
const modelOptions = computed(() => [
  { value: '', label: t('followDefaultModel') }, ...modelChoices.value,
  ...(modelOverrideKey.value && !selectedModel.value ? [{ value: modelOverrideKey.value, label: t('modelUnavailable'), disabled: true }] : []),
])
const modelName = computed(() => modelOverrideKey.value && selectedModelInfo.value ? displayModelName(selectedModelInfo.value) : '')
const modelHint = computed(() => pendingModelLocked.value ? t('modelSelectionPendingInputs') : agentWorking.value ? t('modelSelectionNextRun') : '')
const tierIsAvailable = computed(() => processingTiers.value.includes(selectedProcessingTier.value))
const defaultEffort = computed(() => reasoningChoices.value.find(option => option.value === selectedModelInfo.value?.defaultReasoningEffort))
const effortOptions = computed(() => [
  { value: '', label: t('followDefaultModel') },
  ...reasoningChoices.value.filter(option => option.value === 'none'),
  ...reasoningChoices.value.filter(option => option.value !== 'none'),
])
const tierOptions = computed(() => [{ value: '', label: t('default') },
  ...processingTiers.value.map(value => ({ value, label: t(`processingTier_${value}`) })),
  ...(selectedProcessingTier.value && !tierIsAvailable.value
    ? [{ value: selectedProcessingTier.value, label: t('processingTierUnavailable'), disabled: true }] : [])])
const tierBadge = computed(() => tierIsAvailable.value && selectedProcessingTier.value && selectedProcessingTier.value !== 'standard'
  ? t(`processingTier_${selectedProcessingTier.value}`) : '')
watch([() => route.fullPath, mobileSessionsOpen, hasResponseOptions], () => { open.value = false })
</script>

<template>
  <v-popover v-if="hasResponseOptions" v-model:open="open" placement="bottomRight"
    :aria-label="t('responseOptions')" :styles="{ root: { width: 'min(20rem, calc(100vw - 24px))' } }">
    <template #content>
      <div class="response-options-panel">
        <strong>{{ t('responseOptions') }}</strong>
        <div v-if="showModelChoice" class="response-options-model">
          <div class="response-options-row">
            <label :for="modelID">{{ t('model') }}</label>
            <v-select :id="modelID" :value="modelOverrideKey" :options="modelOptions" :show-search="modelCount > 6" wide-dropdown
              option-filter-prop="searchText" option-label-prop="fullLabel" :aria-label="t('model')"
              :aria-describedby="modelHint ? `${modelHintID} ${hintID}` : hintID" :disabled="!canChooseModel"
              @update:value="chooseModelOverride(String($event ?? ''))" />
          </div>
          <p v-if="modelHint" :id="modelHintID">{{ modelHint }}</p>
        </div>
        <div v-if="hasReasoningChoices" class="response-options-row">
          <div>
            <label :for="effortID">{{ t('reasoningEffort') }}</label>
            <small v-if="!selectedReasoning && defaultEffort" :id="effortHintID">{{ defaultEffort.label }}</small>
          </div>
          <v-select :id="effortID" :value="selectedReasoning" :options="effortOptions" wide-dropdown
            :aria-label="t('reasoningEffort')" :aria-describedby="!selectedReasoning && defaultEffort ? effortHintID : undefined"
            :disabled="senderDisabled || busy"
            @update:value="selectedReasoning = String($event ?? '')" />
        </div>
        <div v-if="hasProcessingTier" class="response-options-tier">
          <div class="response-options-row">
            <label :for="tierID">{{ t('processingTierLabel') }}</label>
            <v-select :id="tierID" :value="selectedProcessingTier" :options="tierOptions"
              :aria-label="t('processingTierLabel')" :aria-describedby="hintID"
              :disabled="senderDisabled || busy" @update:value="chooseProcessingTier(String($event ?? ''))" />
          </div>
        </div>
        <p v-if="showModelChoice || hasProcessingTier" :id="hintID" class="response-options-cost">
          {{ t('responseOptionsCacheHint') }}{{ hasProcessingTier ? ' ' + t('processingTierHint') : '' }}
        </p>
      </div>
    </template>
    <v-button variant="text" class="icon-button header-status-trigger response-options-trigger" :class="{ 'has-label': modelName || tierBadge }"
      :aria-label="t('responseOptions')" :aria-describedby="tierBadge ? badgeID : undefined" :title="modelName || t('responseOptions')">
      <IconAdjustmentsHorizontal aria-hidden="true" />
      <span v-if="modelName" class="response-options-model-name" aria-hidden="true">{{ modelName }}</span>
      <span v-if="tierBadge" :id="badgeID" class="response-options-badge" :title="tierBadge">{{ tierBadge }}</span>
    </v-button>
  </v-popover>
</template>

<style scoped>
.response-options-trigger.ui-btn.has-label{width:auto;min-width:0;gap:.25rem;padding-inline:.35rem}
.response-options-model-name{max-inline-size:clamp(4rem,16vw,10rem);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.75rem}
.response-options-badge{max-inline-size:6rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--accent);font-size:.75rem}
.response-options-panel{display:grid;gap:.55rem}
.response-options-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:center;gap:.65rem}
.response-options-row label,.response-options-row small{overflow-wrap:anywhere}
.response-options-row small{display:block;color:var(--muted)}
.response-options-row .ui-select{width:100%}
.response-options-cost,.response-options-model p{margin:.35rem 0 0;color:var(--muted);font-size:.8rem;overflow-wrap:anywhere}
</style>
