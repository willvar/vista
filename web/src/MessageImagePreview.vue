<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { IconDownload, IconExternalLink, IconX } from '@tabler/icons-vue'
import { createProfileClient, routeProfileId } from './client/profileScope'
import { isPlainEscape } from './composables/useEscape'
import { imageSource, messageImagePath, readMessageImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'
import { Button as VButton } from './ui'
import { messageImageZoom } from './ui/messageImageZoom'

const route = useRoute()
const router = useRouter()
const layer = useMessageImageRoute()
const { t } = useI18n({ useScope: 'global' })
const presenting = ref(false)
const controls = ref<HTMLElement | null>(null)
const displayedSource = ref<URL>()
const openOriginal = computed(() => displayedSource.value?.protocol !== 'data:' ? displayedSource.value?.href : undefined)
const downloadOriginal = computed(() => {
  const url = displayedSource.value
  return url && (url.origin === location.origin || url.protocol === 'data:') ? url.href : undefined
})
const closeControl = ref<InstanceType<typeof VButton> | null>(null)
const visible = computed(() => layer.current.value !== undefined || presenting.value)
const profileId = computed(() => routeProfileId(route.params))
const client = computed(() => createProfileClient(() => document.documentElement.lang, profileId.value))
const selection = computed(() => {
  const key = layer.current.value
  if (key === undefined) return
  const session = route.params.id
  if (typeof session !== 'string') return null
  const image = readMessageImageKey(key)
  const resource = /^resource\/([a-f0-9]{64})\/[^/]{1,512}$/.exec(key)
  const inline = /^markdown\/[^/]{1,512}\/(0|[1-9]\d*)$/.test(key)
  const state = router.options.history.state
  if (image) return { key, routePath: route.path, url: client.value.url(messageImagePath(session, image.messageId, image.index)) }
  if (resource) return { key, routePath: route.path, url: client.value.url(`/sessions/${encodeURIComponent(session)}/resources/${resource[1]}`) }
  if (inline) return { key, routePath: route.path, url: state.vistaImageKey === key && typeof state.vistaImageSource === 'string' ? state.vistaImageSource : undefined }
  return null
})
let viewer: { opened: Promise<unknown>; closed: Promise<void> } | undefined
let transition = Promise.resolve()

async function dismissViewer() {
  const previous = viewer
  if (!previous) return
  await previous.opened
  if (viewer === previous) await messageImageZoom().close()
  // If the library began closing by itself, a second close() resolves before the animation ends.
  await previous.closed
}

function restoreSource(url: string, signal: AbortSignal) {
  const image = new Image()
  image.className = 'message-image-preview-source'
  image.alt = t('imagePreviewTitle')
  return new Promise<HTMLImageElement | undefined>(resolve => {
    function finish(ok: boolean) {
      image.onload = image.onerror = null
      signal.removeEventListener('abort', abort)
      if (!ok) { image.remove(); image.removeAttribute('src') }
      resolve(ok ? image : undefined)
    }
    function abort() { finish(false) }
    signal.addEventListener('abort', abort, { once: true })
    image.onload = () => finish(!!image.naturalWidth)
    image.onerror = abort
    document.body.append(image)
    image.src = url
  })
}

watch(selection, (next, _, cleanup) => {
  displayedSource.value = undefined
  const request = new AbortController()
  const closeEntry = layer.captureClose()
  cleanup(() => request.abort())
  transition = transition.then(async () => {
    await dismissViewer()
    if (next === undefined || request.signal.aborted) return
    if (next === null) { layer.drop(); return }
    await nextTick()
    if (request.signal.aborted) return
    closeControl.value?.$el?.focus({ preventScroll: true })
    // Prefer the real thumbnail for the zoom animation. A refresh or a
    // virtualized row does not have to mount that thumbnail to restore a preview.
    const candidate = document.querySelector<HTMLElement>(`[data-image-preview="${CSS.escape(next.key)}"]`)
    const source = candidate instanceof HTMLImageElement ? candidate : candidate?.querySelector('img')
    const actual = source && imageSource(source.currentSrc || source.src)
    const expected = next.url ? imageSource(next.url) : (next.key.startsWith('markdown/') ? actual : undefined)
    if (!expected) { closeEntry(); return }
    const matchesRoute = !!actual && (next.key.startsWith('markdown/') ? actual.href === expected.href
      : actual.origin === expected.origin && actual.pathname === expected.pathname)
    const trigger = matchesRoute ? (candidate instanceof HTMLImageElement ? candidate.closest('a') : candidate) : undefined
    const thumb = matchesRoute ? source : undefined
    const fromThumbnail = !!thumb?.complete && !!thumb.naturalWidth && !!thumb.getClientRects().length
    const image = fromThumbnail ? thumb : await restoreSource(next.url ?? expected.href, request.signal)
    if (!image || request.signal.aborted) {
      if (!fromThumbnail) image?.remove()
      if (!request.signal.aborted) closeEntry()
      return
    }
    const zoom = messageImageZoom()
    displayedSource.value = expected
    presenting.value = true
    const closed = new Promise<void>(resolve => image.addEventListener('medium-zoom:closed', () => {
      // The library clears its active image after emitting closed.
      queueMicrotask(() => { zoom.detach(image); if (!fromThumbnail) image.remove() })
      viewer = undefined
      presenting.value = false
      closeEntry() // A library-originated dismissal consumes this exact entry only.
      if (route.path === next.routePath && (!selection.value || selection.value.key === next.key)
        && trigger?.isConnected && candidate?.dataset.imagePreview === next.key) trigger.focus({ preventScroll: true })
      resolve()
    }, { once: true }))
    viewer = { closed, opened: zoom.attach(image).open({ target: image }) }
  })
}, { immediate: true })

function keydown(event: KeyboardEvent) {
  if (!visible.value) return
  if (isPlainEscape(event)) {
    event.preventDefault(); event.stopPropagation(); layer.close()
  } else if (event.key === 'Tab') {
    event.preventDefault()
    const focusable = Array.from(controls.value?.querySelectorAll<HTMLElement>('a[href], button') ?? [])
    const position = focusable.indexOf(document.activeElement as HTMLElement)
    const next = position < 0 ? (event.shiftKey ? focusable.length - 1 : 0)
      : (position + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length
    focusable[next]?.focus({ preventScroll: true })
  }
}
function click(event: MouseEvent) {
  if (!visible.value || !(event.target instanceof Element) || !event.target.closest('.medium-zoom-overlay, .medium-zoom-image--opened')) return
  event.preventDefault(); event.stopPropagation(); layer.close()
}
watch(visible, (open, _, cleanup) => {
  if (!open) return
  document.addEventListener('keydown', keydown)
  document.addEventListener('click', click, true)
  cleanup(() => {
    document.removeEventListener('keydown', keydown)
    document.removeEventListener('click', click, true)
  })
}, { immediate: true })
onScopeDispose(() => { void dismissViewer() })
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="message-image-preview-controls" :class="{ 'preview-loading': !presenting }" role="dialog" @click.self="layer.close" aria-modal="true" :aria-label="t('imagePreviewTitle')">
      <div ref="controls" class="message-image-preview-toolbar">
        <a v-if="openOriginal" :href="openOriginal" target="_blank" rel="noopener noreferrer" :aria-label="t('imageOpenOriginal')" :title="t('imageOpenOriginal')"><IconExternalLink aria-hidden="true" /></a>
        <a v-if="downloadOriginal" :href="downloadOriginal" download referrerpolicy="no-referrer" :aria-label="t('imageDownloadOriginal')" :title="t('imageDownloadOriginal')"><IconDownload aria-hidden="true" /></a>
        <v-button ref="closeControl" class="message-image-preview-close" variant="text" shape="circle" :aria-label="t('close')" @click="layer.close"><template #icon><IconX /></template></v-button>
      </div>
    </div>
  </Teleport>
</template>

<style>
.message-image-preview-source:not(.medium-zoom-image--opened){position:fixed;top:50%;left:51%;max-width:min(120px,35vw);max-height:min(90px,35vh);transform:translate(-50%,-50%);visibility:hidden;pointer-events:none}
.message-image-preview-controls{position:fixed;inset:0;z-index:1102;pointer-events:none}
.message-image-preview-controls.preview-loading{background:rgba(7,12,21,.88);pointer-events:auto}
.message-image-preview-toolbar{position:absolute;top:max(12px,env(safe-area-inset-top));right:max(12px,env(safe-area-inset-right));display:flex;gap:6px;pointer-events:auto}
.message-image-preview-toolbar a,.message-image-preview-close.ui-btn{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:50%;background:var(--surface);color:var(--text)}
.message-image-preview-toolbar a:hover{background:var(--surface-hover,var(--surface))}
.message-image-preview-toolbar svg{width:20px;height:20px}

.medium-zoom-overlay{z-index:1100}
.medium-zoom-image--opened{z-index:1101}
/* medium-zoom's own transition is !important and waits for transitionend. */
@media(prefers-reduced-motion:reduce){body .medium-zoom-overlay,body .medium-zoom-image{transition-duration:1ms!important}}
</style>
