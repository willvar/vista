<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { imageSource, markdownImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'
import { useWorkspace } from './composables/useWorkspace'
import { useMessageFileRoute } from './composables/useMessageFileRoute'
import { renderMarkdown } from './ui/markdown'
import './ui/messageFile.css'
const props = defineProps<{ content: string; role: string; previewId?: string; sessionId?: string }>()
const emit = defineEmits<{ failure: [error: unknown] }>()
const { t } = useI18n()
const { client } = useWorkspace()
const preview = useMessageImageRoute()
const { openFile } = useMessageFileRoute()
function openMedia(event: MouseEvent) {
  const anchor = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a.message-file')
  if (anchor && openFile(event, anchor.href)) return
  if (!props.previewId || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  const trigger = event.target instanceof Element && event.target.closest<HTMLElement>('[data-image-preview]')
  if (!trigger) return
  const image = trigger instanceof HTMLImageElement ? trigger : trigger.querySelector('img')
  const url = image?.complete && image.naturalWidth && imageSource(image.currentSrc || image.src)
  if (!url || !trigger.dataset.imagePreview) return
  event.preventDefault()
  event.stopPropagation()
  // The URL stays in this history entry, never in the conversation URL. Large data images use the mounted image.
  const key = trigger.dataset.imagePreview
  const src = url.href.length <= 8192 ? url.href : undefined
  void preview.open(key, false, { vistaImageKey: key, vistaImageSource: src })
}
const rendered = computed(() => {
  const files = props.role === 'assistant' && props.sessionId
    ? new URL(client.url(`/sessions/${encodeURIComponent(props.sessionId)}/resources/`), location.href) : undefined
  try { return { html: renderMarkdown(props.content, props.previewId ? index => ({
    key: markdownImageKey(props.previewId!, index), label: t('zoomImage', { index: index + 1 }), name: t('attachedImage'),
  }) : undefined, files), failed: false } }
  catch (error) { emit('failure', error); return { html: '', failed: true } }
})
</script>

<template>
  <template v-if="rendered.failed"><small role="status">{{ t('messagePlainTextFallback') }}</small><div class="markdown message-plain-text" :data-quote-role="role">{{ content }}</div></template>
  <div v-else class="markdown" :data-quote-role="role" @click="openMedia" v-html="rendered.html"></div>
</template>

<style scoped>.message-plain-text{white-space:pre-wrap;overflow-wrap:anywhere}</style>
