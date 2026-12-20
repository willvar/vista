<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { Button, TextArea } from './ui'
import { IconTrash, IconPencil, IconArrowBackUp, IconPlayerPlay } from '@tabler/icons-vue'
import { useI18n } from 'vue-i18n'
import ConfirmPopover from './ConfirmPopover.vue'
import { liveEntryTrackerKey, vLiveEnter } from './composables/useLiveEntryMotion'
import { messageBecomesFile, type QueuedInput } from '@vista/client'
const props = defineProps<{
  items: QueuedInput[]; paused: boolean; busy: Record<string, boolean>
  mutate: {
    (input: QueuedInput, action: 'draft'): Promise<string | false>
    (input: QueuedInput, action: 'edit' | 'delete' | 'withdraw', patch?: { content?: string }): Promise<boolean>
  }
}>()
const emit = defineEmits<{ resume: [] }>()
const { t } = useI18n()
const liveEntry = inject(liveEntryTrackerKey, undefined)
const editing = ref('')
const deleting = ref('')
const content = ref('')
const allPaused = computed(() => props.items.every(item => item.status === 'paused'))
watch(() => props.items, items => {
  if (!items.some(item => item.id === editing.value)) editing.value = ''
  if (!items.some(item => item.id === deleting.value && item.status !== 'delivering')) deleting.value = ''
}, { deep: true })
let editRequest = 0
async function edit(item: QueuedInput) {
  const current = ++editRequest
  const original = await props.mutate(item, 'draft')
  if (current !== editRequest || original === false) return
  deleting.value = ''
  content.value = original
  editing.value = item.id
}
async function save(item: QueuedInput) {
  if (!content.value.trim() && !item.imageCount) return
  if (await props.mutate(item, 'edit', { content: content.value })) editing.value = ''
}
async function remove(item: QueuedInput) {
  if (props.busy[item.id]) return
  const current = props.items.find(input => input.id === item.id && input.status !== 'delivering')
  if (!current || await props.mutate(current, 'delete')) deleting.value = ''
}
</script>
<template>
  <section v-if="items.length" class="pending-inputs" :aria-label="t('pendingInput')">
    <div class="pending-inputs-heading"><span>{{ allPaused ? t('pendingPaused') : t('pendingInput') }} <small>{{ items.length }}</small></span><Button v-if="paused" :aria-label="t('resumePending')" variant="text" @click="emit('resume')"><IconPlayerPlay />{{ t('resumePending') }}</Button></div>
    <div class="pending-input-list">
      <div v-for="item in items" :key="item.id" v-live-enter="{ tracker: liveEntry, key: `pending:${item.id}`, kind: 'step' }" class="pending-input" :data-input-id="item.id">
        <div class="pending-input-label"><span>{{ item.status === 'paused' ? t('pendingPausedItem') : t('waitingToSteer') }}</span><small v-if="item.imageCount">{{ t('imageCount', { count: item.imageCount }) }}</small></div>
        <form v-if="editing === item.id" class="pending-input-edit" @submit.prevent="save(item)">
          <TextArea v-model:value="content" :auto-size="{ minRows: 1, maxRows: 4 }" :aria-label="t('editPending')" :disabled="busy[item.id]" />
          <small v-if="messageBecomesFile(content)" role="status">{{ t('messageFileHint') }}</small>
          <div class="actions"><Button type="submit" :disabled="busy[item.id] || (!content.trim() && !item.imageCount)">{{ t('saveChanges') }}</Button><Button variant="text" @click="editing = ''">{{ t('cancel') }}</Button></div>
        </form>
        <template v-else>
          <p>{{ item.content || t('attachedImage') }}</p>
          <div class="pending-input-actions">
            <Button class="icon-button" variant="text" :title="t('editPending')" :aria-label="t('editPending')" :disabled="busy[item.id] || item.status === 'delivering'" @click="edit(item)"><IconPencil /></Button>
            <Button class="icon-button" variant="text" :title="t('withdrawPending')" :aria-label="t('withdrawPending')" :disabled="busy[item.id] || item.status === 'delivering'" @click="mutate(item, 'withdraw')"><IconArrowBackUp /></Button>
            <ConfirmPopover :show="deleting === item.id" :message="t('deletePendingConfirm', { content: item.content || t('attachedImage') })" :cancel-text="t('cancel')" :confirm-text="t('delete')" :busy="busy[item.id]" popover-class="pending-delete-popover" @update:show="deleting = $event ? item.id : ''" @confirm="remove(item)">
              <template #trigger><Button class="icon-button" variant="text" :title="t('deletePending')" :aria-label="t('deletePending')" :disabled="busy[item.id] || item.status === 'delivering'"><IconTrash /></Button></template>
            </ConfirmPopover>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>
