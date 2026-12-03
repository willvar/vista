<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { InputNumber } from './ui'

const props = defineProps<{ value?: string; disabled?: boolean; invalid?: boolean }>()
const emit = defineEmits<{ 'update:value': [value: string] }>()
const { t } = useI18n()
const fields = [{ label: 'scheduleHour', max: 23 }, { label: 'scheduleMinute', max: 59 }, { label: 'scheduleSecond', max: 59 }] as const
const parts = computed(() => {
  const [hour = '', minute = '', second = '00'] = (props.value || '').split(':')
  return [hour, minute, second]
})
function fieldValue(index: number) {
  const part = parts.value[index]
  return part && Number.isFinite(Number(part)) ? Number(part) : null
}
function change(index: number, value: number | null) {
  const next = [...parts.value]
  next[index] = value === null ? '' : String(value)
  emit('update:value', next.join(':'))
}
</script>

<template>
  <div class="schedule-clock" role="group">
    <div v-for="(field, index) in fields" :key="field.label">
      <span>{{ t(field.label) }}</span>
      <InputNumber :aria-label="t(field.label)" :aria-invalid="invalid || undefined" inputmode="numeric" :value="fieldValue(index)"
        :min="0" :max="field.max" :clamp-value-on-blur="false" :disabled="disabled" @update:value="change(index, $event)" />
    </div>
  </div>
</template>

<style scoped>
.schedule-clock { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .5rem; }
.schedule-clock > div { display: grid; gap: .2rem; min-width: 0; color: var(--text-secondary); font-size: var(--font-size-small); }
.schedule-clock :deep(.ui-input-number) { width: 100%; }
@media (pointer: coarse) { .schedule-clock :deep(.ui-input-number) { min-height: 44px; } }
</style>
