<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Alert } from './ui'
import { notifyResult } from './ui/resultToast'
import { useWorkspace } from './composables/useWorkspace'

const { t } = useI18n({ useScope: 'global' })
const { client, serverStatus, scopeActive } = useWorkspace()
const branching = computed(() => serverStatus.value?.branching)
const saving = ref(false)
const error = ref('')
let disposed = false
onScopeDispose(() => { disposed = true })
const choices = [
  { id: 'off', enabled: false, label: 'branchingOff', hint: 'branchingOffHint' },
  { id: 'on', enabled: true, label: 'branchingOn', hint: 'branchingOnHint' },
] as const

async function setBranching(enabled: boolean) {
  if (saving.value || !scopeActive() || branching.value === undefined || branching.value === enabled) return
  saving.value = true
  error.value = ''
  const observed = serverStatus.value
  try {
    const saved = await client.request<{ branching: boolean }>('/preferences', { method: 'PATCH', body: JSON.stringify({ branching: enabled }) })
    // A newer shared snapshot wins over this response.
    if (scopeActive() && observed && serverStatus.value === observed) serverStatus.value = { ...observed, branching: saved.branching }
    if (!disposed && scopeActive()) notifyResult(t(saved.branching ? 'resultEnabled' : 'resultDisabled', { item: t('branching') }))
  } catch (failure) {
    if (scopeActive()) error.value = String(failure)
  } finally { saving.value = false }
}
</script>

<template>
  <section class="general-setting branching-setting" aria-labelledby="branching-heading">
    <h3 id="branching-heading">{{ t('branching') }}</h3>
    <Alert v-if="error" type="error" :message="error" />
    <p id="branching-intro">{{ t('branchingIntro') }}</p>
    <div class="settings-preview-options" role="group" aria-labelledby="branching-heading" aria-describedby="branching-intro">
      <button v-for="choice in choices" :key="choice.id" type="button" class="settings-preview-option"
        :class="{ selected: branching === choice.enabled }" :aria-pressed="branching === choice.enabled"
        :aria-labelledby="`branching-${choice.id}-label`" :aria-describedby="`branching-${choice.id}-hint branching-existing-hint`"
        :disabled="branching === undefined" :aria-disabled="saving || undefined" @click="setBranching(choice.enabled)">
        <span class="branching-preview" aria-hidden="true">
          <svg viewBox="0 0 160 55" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M15 18H145"/><path :class="{ 'saved-path': !choice.enabled }" d="M55 18L86 40H145"/>
            <circle cx="15" cy="18" r="4"/><circle cx="55" cy="18" r="4"/><circle cx="145" cy="18" r="4"/>
            <circle v-if="choice.enabled" cx="145" cy="40" r="4"/><circle v-else cx="103" cy="18" r="4"/>
          </svg>
        </span>
        <span :id="`branching-${choice.id}-label`" class="settings-preview-label">{{ t(choice.label) }}</span>
        <span :id="`branching-${choice.id}-hint`" class="settings-preview-hint">{{ t(choice.hint) }}</span>
      </button>
    </div>
    <p id="branching-existing-hint">{{ t('branchingExistingHint') }}</p>
  </section>
</template>

<style scoped>
.branching-preview {
  display: grid;
  place-items: center;
  box-sizing: border-box;
  width: 100%;
  height: 68px;
  padding-inline: 8px;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  background: var(--surface);
  color: var(--accent);
}
.branching-preview svg { display: block; max-width: 100%; width: 160px; height: 55px; }
.branching-preview circle { fill: var(--surface); }
.saved-path { stroke-dasharray: 4 4; }
</style>
