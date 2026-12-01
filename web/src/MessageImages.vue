<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ImageRef } from '@vista/client'
import { useI18n } from 'vue-i18n'
import { Button as VButton } from './ui'
import { useWorkspace } from './composables/useWorkspace'
import { messageImagePath } from './ui/imageDownload'
import ImageDownload from './ImageDownload.vue'
import { messageImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'

const props = defineProps<{ sessionId: string; messageId: string; count: number; inline?: boolean }>()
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
const isImage = (item: ImageRef) => ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item.mediaType)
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
      <a v-if="!isImage(item)" class="message-file" :href="sources[index]" :download="item.name">{{ item.name }} · {{ Math.ceil(item.bytes / 1024) }} KiB</a>
      <div v-else-if="failed[index]" class="message-image-error">
        <span>{{ t('imageLoadFailed') }}</span><v-button @click="retry(index)">{{ t('retry') }}</v-button>
      </div>
      <div v-else class="message-image-item">
        <button type="button" class="message-image-trigger" :aria-label="t('zoomImage', { index: index + 1 })" :data-image-preview="messageImageKey(messageId, index)" @click.stop="openImage(index)">
          <img :class="inline ? 'message-image-inline' : 'message-image-thumbnail'" :src="sources[index]!" :alt="t('attachedImage')" loading="lazy" decoding="async" @error="failed[index] = true">
        </button>
        <ImageDownload :src="sources[index]!" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.message-images{display:flex;flex-wrap:wrap;align-items:flex-start;gap:.5rem;max-width:100%;margin-top:.55rem}
.message-image-inline{display:block;max-width:100%;height:auto;object-fit:contain}
.message-image-item{display:grid;gap:.3rem;max-width:100%}
.message-image-trigger{display:block;max-width:100%;padding:0;border:0;background:none;cursor:zoom-in;line-height:0;justify-self:start}
.message-file{overflow-wrap:anywhere}
.message-image-item a{justify-self:start;font-size:var(--font-size-small)}
.message-image-thumbnail{display:block;width:240px;height:180px;max-width:100%;object-fit:contain;border-radius:8px;background:var(--surface)}
.message-image-error{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:.5rem;flex:0 1 240px;width:240px;height:180px;max-width:100%;padding:.7rem;border:1px solid var(--border-strong);border-radius:8px;color:var(--text-secondary);font-size:14px}
</style>
