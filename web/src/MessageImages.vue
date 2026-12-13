<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { previewImage } from './composables/serviceDrafts'
import type { ImageRef } from '@vista/client'
import { useI18n } from 'vue-i18n'
import { Button as VButton } from './ui'
import { useWorkspace } from './composables/useWorkspace'
import { messageImagePath } from './ui/imageDownload'
import { messageImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'
import MessageFile from './MessageFile.vue'

const props = defineProps<{ sessionId: string; messageId: string; count: number }>()
const { t } = useI18n({ useScope: 'global' })
const { client, route } = useWorkspace()
const preview = useMessageImageRoute()
function openImage(index: number) {
  if (route.params.id === props.sessionId) void preview.open(messageImageKey(props.messageId, index))
}
const failed = ref<Record<number, boolean>>({})
const retries = ref<Record<number, number>>({})
const sources = computed(() => Array.from({ length: props.count }, (_, index) =>
  client.url(`${messageImagePath(props.sessionId, props.messageId, index)}${retries.value[index] ? `?retry=${retries.value[index]}` : ''}`)))
function retry(index: number) {
  retries.value[index] = (retries.value[index] || 0) + 1
  failed.value[index] = false
}
const attachments = ref<ImageRef[]>()
const listFailed = ref(false)
const listRetry = ref(0)
watch(() => [props.sessionId, props.messageId, props.count, listRetry.value] as const, async ([session, message], _, cleanup) => {
  const controller = new AbortController()
  cleanup(() => controller.abort())
  failed.value = {}
  retries.value = {}
  attachments.value = undefined
  listFailed.value = false
  try {
    const data = await client.request<ImageRef[]>(`/sessions/${encodeURIComponent(session)}/messages/${encodeURIComponent(message)}/attachments`, { signal: controller.signal })
    if (!controller.signal.aborted) attachments.value = data
  } catch { if (!controller.signal.aborted) listFailed.value = true }
}, { immediate: true })
</script>

<template>
  <div class="message-images">
    <v-button v-if="listFailed" @click="listRetry++">{{ t('retry') }}</v-button>
    <template v-for="(item, index) in attachments" :key="`${item.hash}:${index}`">
      <MessageFile v-if="!previewImage(item.mediaType, item.bytes)" :href="sources[index]!" :name="item.name" :label="item.messageText ? t('messageTextFile') : undefined" :media-type="item.mediaType" :bytes="item.bytes" download />
      <div v-else-if="failed[index]" class="message-image-error">
        <span>{{ t('imageLoadFailed') }}</span><v-button @click="retry(index)">{{ t('retry') }}</v-button>
      </div>
      <MessageFile v-else :href="sources[index]!" :name="item.name || t('attachedImage')" :bytes="item.bytes" :media-type="item.mediaType"
        :image="{ key: messageImageKey(messageId, index), label: t('zoomImage', { index: index + 1 }), alt: t('attachedImage') }"
        @open-image="openImage(index)" @image-error="failed[index] = true" />
    </template>
  </div>
</template>

<style scoped>
.message-images{display:flex;flex-wrap:wrap;align-items:flex-start;gap:.5rem;max-width:100%;margin-top:.55rem}
.message-image-error{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:.5rem;width:min(100%,16rem);min-height:3.25rem;padding:.45rem .6rem;border:1px solid var(--border-strong);border-radius:8px;color:var(--text-secondary);font-size:14px}
</style>
