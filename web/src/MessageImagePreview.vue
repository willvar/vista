<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { IconX } from '@tabler/icons-vue'
import { isPlainEscape } from './composables/useEscape'
import { createProfileClient, routeProfileId } from './client/profileScope'
import { imageSource, readMessageImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'
import { isStoredImage, messageImagePath } from './ui/imageDownload'
import ImageDownload from './ImageDownload.vue'

const route = useRoute()
const router = useRouter()
const layer = useMessageImageRoute()
const { t } = useI18n()
const dialog = ref<HTMLDialogElement>()
const ready = ref(false)
const profileId = computed(() => routeProfileId(route.params))
const client = computed(() => createProfileClient(() => document.documentElement.lang, profileId.value))

function thumbnail(key: string) {
  const trigger = document.querySelector<HTMLElement>(`[data-image-preview="${CSS.escape(key)}"]`)
  return trigger instanceof HTMLImageElement ? trigger : trigger?.querySelector('img')
}

const source = computed(() => {
  const key = layer.current.value
  const session = route.params.id
  if (!key || typeof session !== 'string') return
  const image = readMessageImageKey(key)
  if (image) return imageSource(client.value.url(messageImagePath(session, image.messageId, image.index)))
  const resource = /^resource\/([a-f0-9]{64})\/[^/]{1,512}$/.exec(key)
  if (resource) return imageSource(client.value.url(`/sessions/${encodeURIComponent(session)}/resources/${resource[1]}`))
  if (!/^markdown\/[^/]{1,512}\/(0|[1-9]\d*)$/.test(key)) return
  const state = router.options.history.state
  if (state.vistaImageKey === key && typeof state.vistaImageSource === 'string') return imageSource(state.vistaImageSource)
  const img = thumbnail(key)
  return img ? imageSource(img.currentSrc || img.src) : undefined
})
const downloadable = computed(() => source.value?.origin === location.origin && isStoredImage(source.value.pathname))
watch([layer.current, source, dialog], ([key, url, viewer]) => {
  ready.value = false
  if (!viewer) return
  if (key === undefined || !url) {
    if (viewer.open) viewer.close()
    if (key !== undefined) layer.drop()
  } else if (!viewer.open) viewer.showModal()
}, { flush: 'post' })

function keydown(event: KeyboardEvent) {
  if (!isPlainEscape(event)) return
  event.preventDefault()
  event.stopPropagation()
  layer.close()
}

function loaded(event: Event) {
  const image = event.currentTarget as HTMLImageElement
  ready.value = true
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || !layer.current.value) return
  const thumb = thumbnail(layer.current.value)
  if (!thumb || imageSource(thumb.currentSrc || thumb.src)?.href !== source.value?.href) return
  const from = thumb.getBoundingClientRect(), to = image.getBoundingClientRect()
  if (!from.width || !from.height || !to.width || !to.height || from.bottom <= 0 || from.top >= innerHeight) return
  const scale = Math.min(1, from.width / to.width, from.height / to.height)
  const x = from.x + (from.width - to.width) / 2 - to.x
  const y = from.y + (from.height - to.height) / 2 - to.y
  // Animate with one scale, never the thumbnail's width and height independently.
  image.animate([{ transform: `translate(${x}px, ${y}px) scale(${scale})` }, { transform: 'none' }], { duration: 200, easing: 'ease-out' })
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="message-image-viewer" :aria-label="t('imagePreviewTitle')" @keydown="keydown" @cancel.prevent="layer.close" @click.self="layer.close">
      <img v-if="source" :key="`${layer.current.value}:${source.href}`" :src="source.href" :alt="t('imagePreviewTitle')" class="message-image-full" @load="loaded" @error="layer.drop" @click="layer.close" />
      <div class="message-image-viewer-toolbar">
        <ImageDownload v-if="source && ready && downloadable" :src="source.href" />
        <button type="button" autofocus :aria-label="t('close')" @click="layer.close"><IconX aria-hidden="true" /></button>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.message-image-viewer[open]{display:grid;place-items:center}
.message-image-viewer{position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;padding:0;background:transparent;overflow:hidden}
.message-image-viewer::backdrop{background:rgba(7,12,21,.88)}
.message-image-full{display:block;width:auto;height:auto;max-width:calc(100vw - 32px);max-height:calc(var(--viewport-height) - 112px);object-fit:contain;cursor:zoom-out}
.message-image-viewer-toolbar{position:absolute;top:max(12px,var(--vista-safe-top));right:max(12px,var(--vista-safe-right));display:flex;align-items:center;gap:8px}
.message-image-viewer-toolbar :is(button,a){display:grid;place-items:center;min-height:44px;min-width:44px;padding:0 12px;border:0;border-radius:22px;background:var(--surface);color:var(--text);cursor:pointer}
</style>
