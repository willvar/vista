<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from './ui'
import { readFileTextPage, textPageCount } from './ui/filePreview'
import { fileTextLanguage, highlightFileText, renderFileMarkdown } from './ui/fileTextMarkup'

const props = defineProps<{ src: string; name: string; mediaType: string; bytes: number; source: boolean; page: number }>()
const { t } = useI18n()
const retry = ref(0)
const text = ref<string>()
const loading = ref(false)
const failed = ref(false)
const body = ref<HTMLElement>()
const pages = computed(() => textPageCount(props.bytes))
defineExpose({ pages, pageBusy: loading })
const language = computed(() => fileTextLanguage(props.name, props.mediaType))
const markdown = computed(() => language.value === 'markdown')
const rendered = computed(() => {
  if (text.value === undefined) return
  if (markdown.value && !props.source) return renderFileMarkdown(text.value)
  return highlightFileText(text.value, language.value)
})

watch([() => props.page, retry], async ([number], _, onCleanup) => {
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  loading.value = true
  failed.value = false
  text.value = undefined
  body.value?.scrollTo(0, 0)
  try {
    const value = await readFileTextPage(props.src, props.bytes, number - 1, controller.signal)
    if (!controller.signal.aborted) text.value = value
  } catch {
    if (!controller.signal.aborted) failed.value = true
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}, { immediate: true })
</script>

<template>
  <div class="file-text-preview">
    <small v-if="markdown && !source && pages > 1" class="file-markdown-note">{{ t('filePreviewMarkdownPage') }}</small>
    <div ref="body" :aria-busy="loading || undefined" class="file-text-body">
      <p v-if="loading" role="status">{{ t('uiLoading') }}</p>
      <div v-else-if="failed">
        <p role="status">{{ t('filePreviewUnavailable') }}</p>
        <Button @click="retry++">{{ t('retry') }}</Button>
      </div>
      <article v-else-if="markdown && !source" class="markdown file-markdown" v-html="rendered" />
      <pre v-else class="file-preview-text" tabindex="0"><code v-if="rendered !== undefined" v-html="rendered" /><code v-else>{{ text }}</code></pre>
    </div>
  </div>
</template>

<style scoped>
.file-text-preview { min-width: 0; }
.file-markdown-note { display: block; margin-block-end: .5rem; color: var(--muted); }
.file-text-body { overflow: auto; max-height: min(65vh, calc(var(--viewport-height) - 12rem)); min-height: 4rem; }
.file-markdown { overflow-wrap: anywhere; }
.file-markdown > :deep(:first-child) { margin-block-start: 0; }
.file-preview-text { margin: 0; padding: .75rem; border-radius: var(--control-radius); background: var(--code-bg); color: var(--text); overflow-wrap: anywhere; white-space: pre-wrap; font-family: var(--font-mono); }
.file-preview-text code { font: inherit; }
.file-text-preview :deep(.hljs-string), .file-text-preview :deep(.hljs-regexp) { color: var(--success); }
.file-text-preview :deep(.hljs-comment), .file-text-preview :deep(.hljs-quote) { color: var(--muted); }
.file-text-preview :deep(.hljs-attr), .file-text-preview :deep(.hljs-keyword), .file-text-preview :deep(.hljs-selector-tag), .file-text-preview :deep(.hljs-name) { color: var(--accent); }
.file-text-preview :deep(.hljs-number), .file-text-preview :deep(.hljs-literal), .file-text-preview :deep(.hljs-symbol) { color: var(--warning); }
.file-text-preview :deep(.hljs-title), .file-text-preview :deep(.hljs-built_in), .file-text-preview :deep(.hljs-section) { color: var(--danger); }
</style>
