<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist'
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

const props = defineProps<{ src: string; bytes: number; page: number }>()
const { t } = useI18n()
const doc = shallowRef<PDFDocumentProxy>()
const canvas = ref<HTMLCanvasElement>()
const ready = ref(false)
const failed = ref(false)
defineExpose({ pages: computed(() => failed.value ? 0 : (doc.value?.numPages ?? 0)), pageBusy: computed(() => !ready.value) })
let loading: ReturnType<typeof getDocument> | undefined
let disposed = false
onMounted(async () => {
  if (props.bytes > 50 * 1024 * 1024) { failed.value = true; return }
  GlobalWorkerOptions.workerSrc = workerSrc
  try {
    // Interpret the page via a PDF worker, not a document frame or scripting layer.
    loading = getDocument({ url: props.src, disableAutoFetch: true, disableStream: true,
      enableXfa: false, useWasm: false, disableFontFace: true, maxImageSize: 16_000_000 })
    const pdf = await loading.promise
    if (!disposed) doc.value = pdf
  } catch { if (!disposed) failed.value = true }
})
onScopeDispose(() => { disposed = true; void loading?.destroy().catch(() => {}) })

watch([doc, () => props.page, canvas], async ([pdf, number, target], _, onCleanup) => {
  if (!pdf || !target) return
  ready.value = false
  let canceled = false
  let render: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | undefined
  onCleanup(() => { canceled = true; render?.cancel() })
  try {
    const sheet = await pdf.getPage(number)
    if (canceled) return
    const size = sheet.getViewport({ scale: 1 })
    // Limit a pathological page's backing store while keeping the fit responsive.
    const viewport = sheet.getViewport({ scale: Math.min(1.5, 1440 / Math.max(size.width, size.height)) })
    target.width = Math.ceil(viewport.width)
    target.height = Math.ceil(viewport.height)
    render = sheet.render({ canvas: target, viewport })
    await render.promise
    if (!canceled) ready.value = true
  } catch { if (!canceled) failed.value = true }
}, { flush: 'post' })
</script>

<template>
  <div class="file-pdf-preview">
    <p v-if="failed" role="status">{{ t('filePreviewUnavailable') }}</p>
    <template v-else>
      <p v-if="!ready" role="status">{{ t('uiLoading') }}</p>
      <canvas ref="canvas" v-show="ready" :aria-label="t('uiPage', { page })" />
    </template>
  </div>
</template>

<style scoped>
.file-pdf-preview canvas { display: block; max-width: 100%; height: auto; margin-inline: auto; background: white; }
</style>
