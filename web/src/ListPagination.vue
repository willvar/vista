<script setup lang="ts">
import { Pagination, Select } from './ui'
import { onScopeDispose, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{ page: number; pageSize: number; total: number; disabled?: boolean }>()
const emit = defineEmits<{ change: [page: number, pageSize: number] }>()
const { t } = useI18n({ useScope: 'global' })
const sizeID = useId()
const sizes = [10, 20, 50, 100].map(value => ({ label: String(value), value }))
const narrow = window.matchMedia('(max-width: 700px)')
const compact = ref(narrow.matches)
function updateCompact() { compact.value = narrow.matches }
narrow.addEventListener('change', updateCompact)
onScopeDispose(() => narrow.removeEventListener('change', updateCompact))
</script>

<template>
  <div v-if="total > 0" class="list-pagination">
    <small role="status">{{ t('usagePage', { start: total ? (page - 1) * pageSize + 1 : 0, end: Math.min(page * pageSize, total), total }) }}</small>
    <Pagination :current="page" :page-size="pageSize" :total="total" :show-less-items="compact"
      :show-size-changer="false" :disabled="disabled" @change="emit('change', $event, props.pageSize)" />
    <div class="list-page-size"><label :for="sizeID">{{ t('itemsPerPage') }}</label><Select :id="sizeID" :value="pageSize" :options="sizes"
      :disabled="disabled" :show-search="false" :same-width="false" placement="topRight" @change="emit('change', 1, Number($event))" /></div>
  </div>
</template>

<style scoped>
.list-pagination { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 12px 0; background: var(--surface); flex: none; }
.list-pagination > small { margin-inline-end: auto; color: var(--text-secondary); }
.list-pagination :deep(.ui-pagination) { flex: none; }
.list-page-size { display: flex; align-items: center; gap: 8px; flex: none; font-size: var(--font-size-body); }
.list-page-size :deep(.ui-select) { width: 76px; }
@media (max-width: 700px) {
  .list-pagination, .list-page-size { gap: 4px; }
  .list-pagination :deep(.ui-pagination) { gap: 4px; }
  .list-pagination :deep(.ui-pagination-ellipsis) { width: 18px; }
  .list-page-size { font-size: var(--font-size-small); }
}
@media (max-width: 540px) {
  .list-pagination { display: grid; grid-template-columns: minmax(0, 1fr) auto; }
  .list-pagination :deep(.ui-pagination) { grid-area: 1 / 1 / 2 / -1; justify-content: center; }
}
</style>
