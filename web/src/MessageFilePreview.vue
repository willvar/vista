<script setup lang="ts">
import { computed, defineAsyncComponent, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { DialogDescription } from '@ark-ui/vue/dialog'
import { imagePreviewBytes, type ImageRef } from '@vista/client'
import { IconChevronLeft, IconChevronRight, IconCode, IconDownload } from '@tabler/icons-vue'
import { Button, Modal } from './ui'
import { createWorkspaceClient, routeWorkspaceId } from './client/workspaceScope'
import { useMessageFileRoute } from './composables/useMessageFileRoute'
import { imageSource, readMessageImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'
import { layerTokens } from './composables/routeLayers'
import { filePreviewKey, filePreviewPath, filePreviewType, isMarkdownFile } from './ui/filePreview'
import { downloadOriginal, isStoredImage, messageImagePath, originalDownloadURL } from './ui/imageDownload'

const FilePdfPreview = defineAsyncComponent(() => import('./FilePdfPreview.vue'))
const FileTextPreview = defineAsyncComponent(() => import('./FileTextPreview.vue'))
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const fileLayer = useMessageFileRoute()
const imageLayer = useMessageImageRoute()
const client = computed(() => createWorkspaceClient(() => document.documentElement.lang, routeWorkspaceId(route.params)))
const topLayer = computed(() => layerTokens(route).at(-1))
const imageKey = computed(() => topLayer.value === `image-preview:${imageLayer.current.value}` ? imageLayer.current.value : undefined)

type Target = { href: string; path?: string; image: boolean; caption?: string }
function markdownCaption(key: string) {
  if (!key.startsWith('markdown/')) return
  const state = router.options.history.state
  if (state.vistaImageKey === key && typeof state.vistaImageCaption === 'string') return state.vistaImageCaption
  return document.querySelector<HTMLImageElement>(`[data-image-preview="${CSS.escape(key)}"][data-image-resource] img`)?.alt.trim()
}
function imageURL(session: string, key: string) {
  const attachment = readMessageImageKey(key)
  if (attachment) return imageSource(client.value.url(messageImagePath(session, attachment.messageId, attachment.index)))
  const resource = /^resource\/([a-f0-9]{64})\/[^/]{1,512}$/.exec(key)
  if (resource) return imageSource(client.value.url(`/sessions/${encodeURIComponent(session)}/resources/${resource[1]}`))
  if (!/^markdown\/[^/]{1,512}\/(0|[1-9]\d*)$/.test(key)) return
  const state = router.options.history.state
  if (state.vistaImageKey === key && typeof state.vistaImageSource === 'string') return imageSource(state.vistaImageSource)
  const thumb = document.querySelector<HTMLImageElement>(`[data-image-preview="${CSS.escape(key)}"] img`)
  return thumb ? imageSource(thumb.currentSrc || thumb.src) : undefined
}

const requested = computed<Target | undefined>(() => {
  const session = route.params.id
  if (typeof session !== 'string') return
  if (imageKey.value !== undefined) {
    const url = imageURL(session, imageKey.value)
    if (!url) return
    const scope = new URL(client.value.url(`/sessions/${encodeURIComponent(session)}/`), location.href)
    const key = filePreviewKey(url.href, scope, location.href)
    return { href: url.href, path: key ? filePreviewPath(session, key) : undefined, image: true,
      caption: key?.startsWith('resource/') ? markdownCaption(imageKey.value) : undefined }
  }
  const key = fileLayer.current.value
  if (!key || topLayer.value !== `file-preview:${key}`) return
  const path = filePreviewPath(session, key)
  if (path) return { href: client.value.url(path), path, image: false }
})
// Retain the last displayed content through the shared modal's exit animation.
const shown = shallowRef<Target>()
const href = computed(() => shown.value?.href)
const imageReady = ref(false)
const media = ref<HTMLMediaElement>()
const file = ref<ImageRef>()
const source = ref(false)
const page = ref(1)
const pager = ref<{ pages: number; pageBusy: boolean } | null>(null)
const loading = ref(false)
const failed = ref(false)
const type = computed(() => {
  if (!file.value) return
  const kind = filePreviewType(file.value.mediaType)
  if (kind !== 'image' || file.value.bytes <= imagePreviewBytes) return kind
})
// Use the stored MIME type without replacing the file link's history entry.
const image = computed(() => !failed.value && (type.value === 'image' || shown.value?.image === true && !file.value))
const markdown = computed(() => !image.value && type.value === 'text' && !!file.value && isMarkdownFile(file.value.name, file.value.mediaType))
const title = computed(() => file.value?.name || t(image.value ? 'imagePreviewTitle' : 'filePreviewTitle'))
const caption = computed(() => image.value && file.value?.name && shown.value?.caption !== file.value.name ? shown.value?.caption : undefined)
const downloadLabel = computed(() => t(image.value ? 'imageDownloadOriginal' : 'downloadOriginalFile'))
const downloadable = computed(() => {
  if (!image.value) return !!href.value
  if (!imageReady.value || !href.value) return false
  const url = new URL(href.value, location.href)
  return url.origin === location.origin && isStoredImage(url.pathname)
})

watch([requested, imageKey], async ([target, key], _, onCleanup) => {
  if (!target) {
    media.value?.pause()
    if (key !== undefined) imageLayer.drop()
    return
  }
  shown.value = target
  imageReady.value = false
  file.value = undefined
  source.value = false
  page.value = 1
  failed.value = false
  loading.value = false
  if (!target.path) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const { signal } = controller
  loading.value = true
  try {
    const metadata = await client.value.request<ImageRef>(target.path + '?metadata=1', { signal })
    if (signal.aborted) return
    if (!Number.isSafeInteger(metadata.bytes) || metadata.bytes < 0 || typeof metadata.mediaType !== 'string' || typeof metadata.name !== 'string') {
      throw new Error('Invalid file metadata')
    }
    file.value = metadata
  } catch {
    if (!signal.aborted && !target.image) failed.value = true
  } finally {
    if (!signal.aborted) loading.value = false
  }
}, { immediate: true })

function close() { (imageKey.value !== undefined ? imageLayer : fileLayer).close() }
function afterClose() {
  if (requested.value) return
  shown.value = undefined
  file.value = undefined
}
function imageFailed() {
  if (requested.value !== shown.value) return
  if (shown.value?.image) imageLayer.drop()
  else failed.value = true
}
watch(image, active => document.documentElement.toggleAttribute('data-vista-image-preview', active), { immediate: true })
onScopeDispose(() => document.documentElement.removeAttribute('data-vista-image-preview'))
watch(media, (element, _, onCleanup) => {
  if (!element) return
  onCleanup(() => {
    element.pause()
    element.removeAttribute('src')
    element.load()
  })
})
</script>

<template>
  <Modal :open="!!requested" :mobile-page="!image" :mobile-page-exit="fileLayer.pageExit" :title="title" :width="image ? '100%' : 960" centered destroy-on-hidden
    :footer="null" :z-index="1700" class="message-file-preview" :class="{ 'message-image-viewer': image }"
    :root-class="image ? 'message-image-preview-layer' : undefined" :after-close="afterClose" @cancel="close">
    <template #header-actions>
      <div v-if="pager && pager.pages > 1" class="file-preview-pagination" role="group" :aria-label="t('uiPagination')">
        <Button variant="text" class="icon-button" :disabled="page <= 1 || pager.pageBusy"
          :aria-label="t('uiPreviousPage')" :title="t('uiPreviousPage')" @click="page--">
          <IconChevronLeft aria-hidden="true" />
        </Button>
        <span class="file-preview-page" role="status">
          <span class="visually-hidden">{{ t('uiPage', { page }) }} / {{ pager.pages }}</span>
          <span aria-hidden="true">{{ page }} / {{ pager.pages }}</span>
        </span>
        <Button variant="text" class="icon-button" :disabled="page >= pager.pages || pager.pageBusy"
          :aria-label="t('uiNextPage')" :title="t('uiNextPage')" @click="page++">
          <IconChevronRight aria-hidden="true" />
        </Button>
      </div>
      <Button v-if="markdown" variant="text" class="icon-button file-preview-source"
        :aria-label="t('filePreviewSource')" :title="t('filePreviewSource')" :aria-pressed="source" @click="source = !source">
        <IconCode aria-hidden="true" />
      </Button>
      <Button v-if="downloadable && href" :href="originalDownloadURL(href)" :download="file?.name || ''" variant="text" class="icon-button"
        :data-vista-image-download="image ? '' : undefined" :aria-label="downloadLabel" :title="downloadLabel" @click="downloadOriginal">
        <IconDownload aria-hidden="true" />
      </Button>
    </template>
    <template v-if="image">
      <!-- The dialog captures description IDs on open, before file metadata arrives. -->
      <DialogDescription v-if="shown?.caption" :hidden="!caption" class="message-image-caption" tabindex="0">{{ caption }}</DialogDescription>
      <div class="message-image-stage" @click.self="close">
        <img v-if="!loading" :key="href" :src="href" :alt="title" class="message-image-full" @load="imageReady = true" @error="imageFailed" @click="close" />
      </div>
    </template>
    <p v-else-if="loading" role="status">{{ t('uiLoading') }}</p>
    <p v-else-if="failed || !type" role="status">{{ t('filePreviewUnavailable') }}</p>
    <video v-else-if="type === 'video'" :key="href" ref="media" :src="href" controls playsinline preload="metadata" @error="failed = true" />
    <audio v-else-if="type === 'audio'" :key="href" ref="media" :src="href" controls preload="metadata" @error="failed = true" />
    <FilePdfPreview v-else-if="type === 'pdf' && href && file" :key="href" ref="pager" :page="page" :src="href" :bytes="file.bytes" />
    <FileTextPreview v-else-if="type === 'text' && href && file" :key="href" ref="pager" :page="page"
      :src="href" :name="file.name" :media-type="file.mediaType" :bytes="file.bytes" :source="source" />
  </Modal>
</template>

<style scoped>
:global(.ui-modal-mask.message-image-preview-layer) { background: rgba(7, 12, 21, .88); }
:global(.ui-modal-wrap.message-image-preview-layer) { padding: 0; }
:global(.message-image-viewer.ui-modal) { margin: 0; max-width: 100%; }
:global(.message-image-viewer .ui-modal-container) {
  --text: #f9fafb; --muted: #cfd3d6; --hover: #ffffff1f;
  display: flex; flex-direction: column; height: var(--viewport-height);
  padding: max(12px, var(--vista-safe-top)) max(16px, var(--vista-safe-right)) max(12px, var(--vista-safe-bottom)) max(16px, var(--vista-safe-left));
  color: var(--text); border: 0; border-radius: 0; box-shadow: none; background: transparent;
}
:global(.message-image-viewer .ui-modal-title) { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
:global(.message-image-viewer .ui-modal-body) { display: flex; flex: 1; min-height: 0; }
:global(.message-image-viewer .ui-modal-body:has(.message-image-caption:not([hidden]))) { flex-direction: column; }
:global(.message-image-viewer .ui-modal-container:has(.message-image-caption:not([hidden])) .ui-modal-header) { margin-bottom: 4px; }
.message-image-caption {
  flex: none; max-height: min(25vh, 7em); overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap;
  margin: 0 0 8px; color: var(--muted); font-size: var(--font-size-small);
}
.message-image-stage { display: flex; flex: 1; min-width: 0; min-height: 0; align-items: center; justify-content: center; }
.message-image-full { display: block; width: auto; height: auto; max-width: 100%; max-height: 100%; object-fit: contain; cursor: zoom-out; }
.message-file-preview :deep(.ui-modal-body) { overflow: auto; max-height: calc(var(--viewport-height) - 9rem); }
.message-file-preview video { display: block; width: 100%; max-height: calc(var(--viewport-height) - 11rem); background: #10141d; border-radius: .5rem; }
.message-file-preview audio { display: block; width: 100%; }
.file-preview-pagination { display: inline-flex; flex: none; align-items: center; }
.file-preview-page { color: var(--muted); font-size: var(--font-size-small); font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 600px) {
  :global(.message-file-preview .ui-modal-container:has(.file-preview-pagination)) { padding-inline: 10px; }
  :global(.message-file-preview .ui-modal-header:has(.file-preview-pagination)) { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
  :global(.message-file-preview .ui-modal-header:has(.file-preview-pagination) .ui-modal-header-actions) { justify-content: flex-end; flex-wrap: wrap; gap: 2px; }
}
.file-preview-source.icon-button[aria-pressed='true'] { color: var(--accent); background: var(--selected); }
</style>
