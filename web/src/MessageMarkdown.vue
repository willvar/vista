<script setup lang="ts">
import { computed, inject, ref, watchPostEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { imageSource, markdownImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'
import { useWorkspace } from './composables/useWorkspace'
import type { ReplyImageNames } from './composables/useReplyImageNames'
import { useMessageFileRoute } from './composables/useMessageFileRoute'
import { usePacedText } from './composables/usePacedText'
import { vStreamHtml } from './composables/useStreamingHtml'
import { liveEntryTrackerKey } from './composables/useLiveEntryMotion'
import { renderMarkdown } from './ui/markdown'
import { parseHTMLReply } from './ui/htmlReply'
import MessageHTML from './MessageHTML.vue'
import './ui/messageFile.css'
import './ui/streamingMarkdown.css'
const props = defineProps<{ content: string; role: string; previewId?: string; sessionId?: string; imageNames?: ReplyImageNames; allowHtmlReply?: boolean; allowInteractiveReply?: boolean; streaming?: boolean; streamSequence?: number }>()
const html = computed(() => props.allowHtmlReply && props.role === 'assistant' ? parseHTMLReply(props.content) : undefined)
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
  const caption = trigger.dataset.imageResource ? image?.alt.trim() : undefined
  void preview.open(key, false, { vistaImageKey: key, vistaImageSource: src, vistaImageCaption: caption && caption.length <= 8192 ? caption : undefined })
}
const liveEntry = inject(liveEntryTrackerKey, undefined)
const streamKey = props.previewId ? `msg:${props.previewId}` : ''
const animateInitial = !!props.streaming
  && (liveEntry ? liveEntry.claimStream(streamKey, props.streamSequence ?? 0) : true)
let initialRevealPending = animateInitial
const consumeInitialReveal = () => {
  if (!initialRevealPending) return false
  initialRevealPending = false
  return true
}
const displayedContent = usePacedText(() => props.content, () => !!props.streaming, { animateInitial })
const rendered = computed(() => {
  const files = props.role === 'assistant' && props.sessionId
    ? new URL(client.url(`/sessions/${encodeURIComponent(props.sessionId)}/resources/`), location.href) : undefined
  try { return { html: renderMarkdown(displayedContent.value, props.previewId ? index => ({
    key: markdownImageKey(props.previewId!, index), label: t('zoomImage', { index: index + 1 }), name: t('attachedImage'),
  }) : undefined, files), failed: false } }
  catch (error) { emit('failure', error); return { html: '', failed: true } }
})
const body = ref<HTMLElement>()
function syncImageNames(container: HTMLElement | undefined) {
  const names = props.imageNames
  if (!container || !names || rendered.value.failed) return
  const pending: string[] = []
  for (const card of container.querySelectorAll<HTMLElement>('[data-image-resource]')) {
    const hash = card.dataset.imageResource!
    const name = names.byHash.get(hash)
    if (name === undefined) { pending.push(hash); continue }
    const label = card.querySelector('.message-file-name')
    if (!label) continue
    const text = name || card.querySelector('img')?.alt.trim() || t('attachedImage')
    // Updating the label must not replace the lazy image and fetch its bytes again.
    if (label.textContent !== text) label.textContent = text
    card.title = text
  }
  names.load(pending)
}
const streamHtml = computed(() => ({
  html: rendered.value.failed ? '' : rendered.value.html,
  streaming: !!props.streaming,
  animateInitial: consumeInitialReveal,
  onAfterSync: syncImageNames,
}))
watchPostEffect(() => {
  syncImageNames(body.value)
})
</script>

<template>
  <MessageHTML v-if="html && sessionId" :body="html.body" :interactive="html.interactive && allowInteractiveReply" :session-id="sessionId" :streaming="streaming" />
  <template v-else-if="rendered.failed"><small role="status">{{ t('messagePlainTextFallback') }}</small><div class="markdown message-plain-text" :data-quote-role="role">{{ content }}</div></template>
  <div v-else ref="body" v-stream-html="streamHtml" class="markdown" :data-quote-role="role" @click="openMedia"></div>
</template>

<style scoped>.message-plain-text{white-space:pre-wrap;overflow-wrap:anywhere}</style>
