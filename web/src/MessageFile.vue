<script setup lang="ts">
import { computed } from 'vue'
import { filePresentation } from './ui/messageFile'
import { filePreviewType } from './ui/filePreview'
import { downloadOriginal, originalDownloadURL } from './ui/imageDownload'
import { useMessageFileRoute } from './composables/useMessageFileRoute'
import './ui/messageFile.css'

const props = defineProps<{
  href: string; name: string; label?: string; mediaType?: string; bytes?: number; download?: boolean; play?: boolean
  image?: { key: string; label: string; alt: string }
}>()
const emit = defineEmits<{ openImage: []; imageError: [] }>()
const { openFile } = useMessageFileRoute()
const file = computed(() => filePresentation(props.name, props.mediaType, props.bytes))
const action = computed(() => props.play || filePreviewType(props.mediaType || '') === 'video' ? 'play' : 'preview')

function activate(event: MouseEvent) {
  if (!props.image) {
    if (!openFile(event, props.href) && props.download) downloadOriginal(event)
    return
  }
  event.stopPropagation()
  emit('openImage')
}
</script>

<template>
  <component :is="image ? 'button' : 'a'" class="message-file" :type="image ? 'button' : undefined"
    :href="image ? undefined : download ? originalDownloadURL(href) : href"
    :download="!image && download ? name : undefined" :target="image || download ? undefined : '_blank'"
    :rel="image || download ? undefined : 'noopener noreferrer'" :title="name" :data-file-kind="image ? 'image' : file.kind"
    :data-image-preview="image?.key" :aria-label="image?.label" :data-file-action="action" @click="activate">
    <span v-if="image" class="message-file-thumb">
      <img :src="href" :alt="image.alt" class="message-file-thumbnail" loading="lazy" decoding="async" @error="emit('imageError')" />
    </span>
    <span v-else class="message-file-icon" aria-hidden="true" />
    <span class="message-file-content">
      <span class="message-file-name">{{ label || name }}</span>
      <small v-if="file.detail" class="message-file-detail">{{ file.detail }}</small>
    </span>
  </component>
</template>
