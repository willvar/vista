<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from './ui'
import { useWorkspace } from './composables/useWorkspace'
import { useFullOutput } from './composables/useFullOutput'
import { renderMarkdown } from './ui/markdown'
import PlainTextOutput from './PlainTextOutput.vue'
import TraceResultCard from './TraceResultCard.vue'

const props = withDefaults(defineProps<{ path: string; snapshot: string; expanded?: boolean; markdown?: boolean; paged?: boolean }>(), { expanded: true, markdown: false })
const { t } = useI18n()
const { client } = useWorkspace()
const pageBytes = 64 * 1024
const page = ref(0)
watch(() => props.path, () => { page.value = 0 }, { flush: 'sync' })
const source = reactive({
  get path() { return props.paged && props.path ? `${props.path}?offset=${page.value * pageBytes}&limit=${pageBytes}` : props.path },
  get snapshot() { return props.snapshot },
  get enabled() { return props.expanded },
})
const { output, loading, failure, retry } = useFullOutput(client, source)
// Byte blocks meet at UTF-8 boundaries on the server. Navigation keeps the
// fixed block offsets; the returned end may include the rest of a split rune.
const hasNext = computed(() => props.paged && !!output.value && output.value.availableBytes > Math.max(output.value.nextOffset, (page.value + 1) * pageBytes))
const partial = computed(() => props.paged && (page.value > 0 || hasNext.value))
</script>

<template>
  <small v-if="loading && !output" class="trace-output-loading" role="status">{{ t('outputLoading') }}</small>
  <div v-if="failure" class="trace-output-load-error"><small role="alert">{{ t('outputLoadFailed') }}</small><Button @click="retry">{{ t('retry') }}</Button></div>
  <slot v-if="failure && !output" name="fallback" />
  <slot v-if="output" :content="output.content" :partial="partial">
    <TraceResultCard :title="t(markdown ? 'traceResult' : 'traceOutput')" :text="output.content" :kind="markdown ? 'markdown' : 'text'">
      <div v-if="markdown" class="markdown trace-report-body" v-html="renderMarkdown(output.content)"></div>
      <PlainTextOutput v-else :content="output.content" />
    </TraceResultCard>
  </slot>
  <div v-if="paged && (page > 0 || hasNext)" class="trace-output-pages">
    <Button :disabled="page === 0 || loading" @click="page--">{{ t('uiPreviousPage') }}</Button>
    <small aria-live="polite">{{ t('uiPage', { page: page + 1 }) }}</small>
    <Button :disabled="!hasNext || loading" @click="page++">{{ t('uiNextPage') }}</Button>
  </div>
</template>

<style scoped>
.trace-output-loading,.trace-output-load-error{font-size:15px;color:var(--text-secondary)}.trace-output-load-error{display:flex;align-items:center;gap:.5rem;margin:.35rem 0}
.trace-output-pages{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;margin-top:.5rem}
</style>
