<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Tooltip } from './ui'
import { IconPencil, IconArrowBackUp, IconBug } from '@tabler/icons-vue'
import CopyAction from './ui/CopyAction.vue'
const props = withDefaults(defineProps<{ text?: string; fullText?: () => Promise<string>; showCopy?: boolean; allowMutation?: boolean; mutationDisabled?: boolean; showDebug?: boolean; debugRunId?: string }>(), { showCopy: true, text: '' })
const emit = defineEmits<{ edit: []; withdraw: []; debug: [] }>()
const { t } = useI18n()
const items = computed(() => [
  ...(props.showCopy ? [{ key: 'copy', label: t('copy') }] : []),
  ...(props.allowMutation ? [{ key: 'edit', label: t('editSentMessage') }, { key: 'withdraw', label: t('withdrawMessage') }] : []),
  ...(props.showDebug ? [{ key: 'debug', label: t('traceDebugDetails') }] : []),
])
</script>

<template>
  <div class="message-actions">
    <template v-for="item in items" :key="item.key">
      <CopyAction v-if="item.key === 'copy'" :text="props.text" :full-text="fullText" />
      <Tooltip v-else-if="item.key === 'edit' || item.key === 'withdraw'" :title="item.label">
        <button type="button" class="reply-action" :aria-label="item.label" :disabled="mutationDisabled" @click="item.key === 'edit' ? emit('edit') : emit('withdraw')"><IconPencil v-if="item.key === 'edit'" /><IconArrowBackUp v-else /></button>
      </Tooltip>
      <Tooltip v-else-if="item.key === 'debug'" :title="item.label">
        <button type="button" class="reply-action trace-debug-trigger" :aria-label="item.label" :data-run-id="debugRunId" @click="emit('debug')"><IconBug aria-hidden="true" /></button>
      </Tooltip>
    </template>
  </div>
</template>
