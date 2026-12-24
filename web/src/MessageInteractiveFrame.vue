<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { resolvedAppearance } from './ui/appearance'
import { hostedHTMLReplyURL, htmlInteractiveReplyDocument, maxHTMLReplyHeight, prepareHTMLInteraction, type HTMLReplyLink } from './ui/htmlReply'

const props = defineProps<{ html: string; resources: URL; links: readonly HTMLReplyLink[]; hosted: boolean }>()
const emit = defineEmits<{ link: [link: HTMLReplyLink, separate: boolean]; failure: [] }>()
const { t, locale } = useI18n()
const rendered = computed(() => {
  const { html, resources, links } = props
  const proof = links.length ? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('') : ''
  const markup = prepareHTMLInteraction(html)
  return { links, proof, markup,
    srcdoc: props.hosted ? undefined : htmlInteractiveReplyDocument(markup, resources, proof),
    src: props.hosted ? hostedHTMLReplyURL('interactive', resources) : undefined }
})
const generation = ref(0)
const frame = ref<HTMLIFrameElement>()
const height = ref(320)
const denied = ['autoplay', 'camera', 'clipboard-read', 'clipboard-write', 'display-capture', 'fullscreen', 'geolocation', 'microphone', 'payment', 'usb', 'serial', 'hid']
  .map(feature => `${feature} 'none'`).join('; ')
let nextHeight = height.value, animation = 0
let loadedProof = '', retiredProof = ''
let loadedGeneration = -1
let port: MessagePort | undefined, handshake: number | undefined
let measured = false

function closePort() {
  window.clearTimeout(handshake)
  port?.close()
  port = undefined
}
function armTimeout() {
  closePort()
  measured = false
  handshake = window.setTimeout(() => {
    closePort()
    emit('failure')
  }, 3000)
}
watch(rendered, () => {
  generation.value++
  loadedGeneration = -1
  loadedProof = retiredProof = ''
  if (props.hosted) armTimeout()
}, { flush: 'sync' })

function loaded(event: Event) {
  if (event.target !== frame.value) return
  if (props.hosted) {
    // Never send model markup to a document navigated to by the reply.
    if (loadedGeneration === generation.value) { emit('failure'); return }
    const target = frame.value?.contentWindow
    if (!target) return
    loadedGeneration = generation.value
    const { markup, proof } = rendered.value
    const channel = new MessageChannel()
    const local = port = channel.port1
    local.onmessage = ({ data }) => {
      if (port !== local || data?.kind !== 'ready') return
      local.postMessage({ kind: 'initialize', markup, proof, appearance: resolvedAppearance.value, language: locale.value })
      local.close()
      port = undefined
    }
    target.postMessage('vista-interactive-connect', '*', [channel.port2])
  }
  const { proof } = rendered.value
  // A subsequent frame navigation must not inherit its document's link route.
  if (proof && loadedProof === proof) retiredProof = proof
  loadedProof = proof
  if (!props.hosted) syncTheme()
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
  if (!Number.isSafeInteger(value) || value < 0) return
  if (!measured) { measured = true; closePort() }
  nextHeight = Math.max(24, Math.min(value, maxHTMLReplyHeight))
  if (animation) return
  animation = requestAnimationFrame(() => {
    animation = 0
    height.value = nextHeight
  })
}
watch([resolvedAppearance, locale], syncTheme)
onMounted(() => {
  window.addEventListener('message', receive)
  if (props.hosted) armTimeout()
})
onBeforeUnmount(() => {
  window.removeEventListener('message', receive)
  closePort()
  cancelAnimationFrame(animation)
})
</script>

<template>
  <iframe ref="frame" :key="generation" class="message-html-frame message-html-interactive" data-quote-ready sandbox="allow-scripts" :allow="denied" referrerpolicy="no-referrer"
    :title="t('htmlReplyPreview')" :src="rendered.src" :srcdoc="rendered.srcdoc" :style="{ height: `${height}px` }" @load="loaded" />
</template>

<style scoped>
.message-html-interactive{display:block;width:100%;border:0}
</style>
