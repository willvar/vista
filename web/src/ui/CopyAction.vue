<script setup lang="ts">
import { onBeforeUnmount, ref, useId } from 'vue'
import { IconCheck, IconCopy } from '@tabler/icons-vue'
import { useI18n } from 'vue-i18n'
import Tooltip from './Tooltip.vue'
import { writeClipboardText } from './clipboard'
import { notifyResult } from './resultToast'
const props = defineProps<{ text: string; label?: string; fullText?: () => Promise<string> }>()
const { t } = useI18n()
const copied = ref(false)
const busy = ref(false)
const failure = ref('')
const failureId = useId()
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false
async function copy() {
  if (busy.value) return
  busy.value = true
  clearTimeout(timer)
  copied.value = false
  failure.value = ''
  try {
    const text = props.fullText ? await props.fullText() : props.text
    await writeClipboardText(text, props.label || t('copyReply'))
    if (disposed) return
    notifyResult(t('copiedReply'))
    copied.value = true
    timer = setTimeout(() => { copied.value = false }, 2000)
  } catch (error) {
    if (!disposed) { failure.value = String(error); notifyResult(t('resultCopyFailed'), 'error') }
  } finally { busy.value = false }
}
onBeforeUnmount(() => { disposed = true; clearTimeout(timer) })
</script>

<template>
  <Tooltip :title="failure || label || t('copyReply')"><button type="button" class="reply-action reply-copy" :aria-label="label || t('copyReply')" :aria-describedby="failure ? failureId : undefined" :disabled="busy" :aria-busy="busy || undefined" @click="copy"><IconCheck v-if="copied" aria-hidden="true" /><IconCopy v-else aria-hidden="true" /><span v-if="failure" :id="failureId" class="visually-hidden">{{ failure }}</span></button></Tooltip>
</template>
