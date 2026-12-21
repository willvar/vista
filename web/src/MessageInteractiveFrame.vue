<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { resolvedAppearance } from './ui/appearance'
import { htmlInteractiveReplyDocument, maxHTMLReplyHeight, type HTMLReplyLink } from './ui/htmlReply'

const props = defineProps<{ html: string; resources: URL; links: readonly HTMLReplyLink[] }>()
const emit = defineEmits<{ link: [link: HTMLReplyLink, separate: boolean] }>()
const { t, locale } = useI18n()
const rendered = computed(() => {
  const { html, resources, links } = props
  const proof = links.length ? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('') : ''
  return { links, proof, srcdoc: htmlInteractiveReplyDocument(html, resources, proof) }
})
const frame = ref<HTMLIFrameElement>()
const height = ref(320)
const denied = ['autoplay', 'camera', 'clipboard-read', 'clipboard-write', 'display-capture', 'fullscreen', 'geolocation', 'microphone', 'payment', 'usb', 'serial', 'hid']
  .map(feature => `${feature} 'none'`).join('; ')
let nextHeight = height.value, animation = 0
let loadedProof = '', retiredProof = ''

function loaded() {
  const { proof } = rendered.value
  // A subsequent frame navigation must not inherit its document's link route.
  if (proof && loadedProof === proof) retiredProof = proof
  loadedProof = proof
  syncTheme()
}
function syncTheme() {
  // No credentials or session actions cross into the untrusted document.
  frame.value?.contentWindow?.postMessage({ kind: 'vista-interactive-theme', appearance: resolvedAppearance.value, language: locale.value }, '*')
}
function receive(event: MessageEvent) {
  if (event.origin !== 'null' || !frame.value || event.source !== frame.value.contentWindow) return
  const data = event.data
  if (data?.kind === 'vista-interactive-link') {
    const { links, proof } = rendered.value
    if (proof && proof !== retiredProof && data.proof === proof && Number.isSafeInteger(data.index)
      && data.index >= 0 && data.index < links.length && typeof data.separate === 'boolean') {
      emit('link', links[data.index]!, data.separate)
    }
    return
  }
  const value = data?.kind === 'vista-interactive-height' ? data.height : undefined
  if (!Number.isSafeInteger(value) || value <= 0) return
  nextHeight = Math.max(24, Math.min(value, maxHTMLReplyHeight))
  if (animation) return
  animation = requestAnimationFrame(() => {
    animation = 0
    height.value = nextHeight
  })
}
watch([resolvedAppearance, locale], syncTheme)
onMounted(() => window.addEventListener('message', receive))
onBeforeUnmount(() => {
  window.removeEventListener('message', receive)
  cancelAnimationFrame(animation)
})
</script>

<template>
  <iframe ref="frame" class="message-html-frame message-html-interactive" data-quote-ready sandbox="allow-scripts" :allow="denied" referrerpolicy="no-referrer"
    :title="t('htmlReplyPreview')" :srcdoc="rendered.srcdoc" :style="{ height: `${height}px` }" @load="loaded" />
</template>

<style scoped>
.message-html-interactive{display:block;width:100%;border:0}
</style>
