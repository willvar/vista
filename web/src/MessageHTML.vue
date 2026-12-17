<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import MessageFile from './MessageFile.vue'
import MessageInteractiveFrame from './MessageInteractiveFrame.vue'
import { useWorkspace } from './composables/useWorkspace'
import { useMessageFileRoute } from './composables/useMessageFileRoute'
import { resolvedAppearance } from './ui/appearance'
import { htmlReplyDocument, maxHTMLReplyHeight, prepareHTMLReply, supportsHTMLReplyFrame, type HTMLReplyLink } from './ui/htmlReply'

const props = defineProps<{ body: string; sessionId: string; streaming?: boolean; interactive?: boolean }>()
const { t, locale } = useI18n()
const { client } = useWorkspace()
const { openFileHref, resolveFileHref } = useMessageFileRoute()
const canFrame = supportsHTMLReplyFrame()
const textOnly = ref(!canFrame)
const frameFailed = ref(false)
const frame = ref<HTMLIFrameElement>()
const height = ref(28)
const manualLink = ref<HTMLReplyLink>()
function toggleText() {
  textOnly.value = !textOnly.value
  manualLink.value = undefined
}
const resources = computed(() => new URL(client.url(`/sessions/${encodeURIComponent(props.sessionId)}/resources/`), location.href))
const view = computed(() => prepareHTMLReply(props.body, resources.value, location.href))
const canToggleText = computed(() => !props.interactive && canFrame && !frameFailed.value)
const active = computed(() => props.interactive && !props.streaming && canFrame && !frameFailed.value && !textOnly.value)
const srcdoc = computed(() => htmlReplyDocument(resources.value))

let port: MessagePort | undefined, ready = false, revision = 0
let sentView: ReturnType<typeof prepareHTMLReply> | undefined, animation = 0, handshake: number | undefined
function close() {
  window.clearTimeout(handshake)
  cancelAnimationFrame(animation)
  animation = 0
  port?.close()
  port = undefined
  ready = false
  sentView = undefined
}
function schedule() {
  if (!ready || !port || animation) return
  animation = requestAnimationFrame(() => {
    animation = 0
    const next = view.value
    if (sentView !== next) { sentView = next; revision++ }
    port?.postMessage({ kind: 'view', revision, html: next.html, appearance: resolvedAppearance.value, language: locale.value })
  })
}
function activate(link: HTMLReplyLink, separate = false) {
  manualLink.value = undefined
  if (link.resource) {
    if (!separate) { openFileHref(link.href); return }
    if (!resolveFileHref(link.href)) return
  }
  // Some engines block a forwarded popup even when the
  // parent reports transient activation. A blank window lets us detect that
  // and disown it before it can load any external document.
  const opened = window.open('about:blank', '_blank')
  const fallback = separate && link.resource ? { ...link, resource: false } : link
  if (!opened) { manualLink.value = fallback; return }
  try {
    opened.opener = null
    const anchor = opened.document.createElement('a')
    anchor.href = link.href
    anchor.rel = 'noopener noreferrer'
    anchor.referrerPolicy = 'no-referrer'
    opened.document.body.append(anchor)
    anchor.click()
  } catch {
    opened.close()
    manualLink.value = fallback
  }
}
function activateInteractive(link: HTMLReplyLink, separate: boolean) {
  if (active.value && view.value.links.some(current => current === link)) activate(link, separate)
}
function connect(event: Event) {
  if (event.target !== frame.value) return
  const target = frame.value?.contentWindow
  if (!target) return
  close()
  const channel = new MessageChannel(), local = channel.port1
  port = local
  local.onmessage = ({ data }) => {
    if (port !== local) return
    if (data?.kind === 'ready' && !ready) {
      window.clearTimeout(handshake)
      ready = true
      schedule()
    } else if (ready && data?.kind === 'height' && Number.isSafeInteger(data.height) && data.height >= 0) {
      height.value = Math.max(1, Math.min(data.height, maxHTMLReplyHeight))
    } else if (ready && !props.streaming && data?.kind === 'link' && data.revision === revision
      && Number.isSafeInteger(data.index) && typeof data.separate === 'boolean') {
      const link = sentView?.links[data.index]
      if (link) activate(link, data.separate)
    }
  }
  // The target is intentionally opaque. Send only a port here, then wait for
  // the shell to acknowledge it before supplying any model reply content.
  target.postMessage('vista-reply-connect', '*', [channel.port2])
  handshake = window.setTimeout(() => {
    if (port !== local || ready) return
    close()
    frameFailed.value = true
    textOnly.value = true
  }, 3000)
}
watch([() => props.body, resolvedAppearance, locale], schedule)
watch(frame, next => { if (!next) close() })
watch(() => props.body, () => { manualLink.value = undefined })
onBeforeUnmount(close)
</script>

<template>
  <div class="message-html">
    <MessageInteractiveFrame v-if="active" :html="view.html" :resources="resources" :links="view.links" @link="activateInteractive" />
    <div v-else-if="textOnly" class="markdown message-html-text" data-quote-role="assistant">{{ view.text || t('htmlReplyNoText') }}</div>
    <iframe v-else ref="frame" :key="resources.href" class="message-html-frame" sandbox="allow-scripts" referrerpolicy="no-referrer"
      :title="t('htmlReplyPreview')" :srcdoc="srcdoc" :style="{ height: `${height}px` }" @load="connect" />
    <small v-if="frameFailed" role="status">{{ t('messagePlainTextFallback') }}</small>
    <div v-if="!streaming && (canToggleText || textOnly && view.links.length || manualLink)" class="message-html-tools">
      <button v-if="canToggleText" type="button" class="message-html-switch" @click="toggleText">{{ t(textOnly ? 'htmlReplyPreview' : 'htmlReplyText') }}</button>
      <template v-for="link in textOnly ? view.links : manualLink ? [manualLink] : []" :key="link.href">
        <MessageFile v-if="link.resource" :href="link.href" :name="link.label" />
        <a v-else :href="link.href" target="_blank" rel="noopener noreferrer" @click="manualLink = undefined">{{ link.label }}</a>
      </template>
    </div>
  </div>
</template>

<style scoped>
.message-html-frame{display:block;width:100%;border:0}
.message-html-text{white-space:pre-wrap;tab-size:4;overflow-wrap:anywhere}
.message-html-tools{display:flex;align-items:center;gap:.4rem .8rem;flex-wrap:wrap;margin-top:.4rem;font-size:.8rem}
.message-html-tools>a{overflow-wrap:anywhere}
.message-html-switch{font:inherit;border:1px solid var(--border);border-radius:.35rem;padding:.2rem .45rem;background:transparent;color:var(--muted);cursor:pointer}
</style>
