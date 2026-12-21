<script setup lang="ts">
import { computed, inject, useSlots } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, LoadingIcon } from './ui'
import { IconChevronRight, IconCircleCheck, IconCircleX, IconMessage, IconPlayerStop } from '@tabler/icons-vue'
import type { TraceNodeView as Node } from './ui/traceTypes'
import type { RunTraceNode } from './state/runTrace'
import { reasoningDisplayText, toolSummaryText } from './state/runTrace'
import { renderMarkdown } from './ui/markdown'
import { usePacedText } from './composables/usePacedText'
import { vStreamHtml } from './composables/useStreamingHtml'
import { liveEntryTrackerKey, vLiveEnter } from './composables/useLiveEntryMotion'
import './ui/streamingMarkdown.css'
import TraceResultCard from './TraceResultCard.vue'
import PlainTextOutput from './PlainTextOutput.vue'

const props = defineProps<{
  item: Node; expanded: boolean; loading: boolean; failure?: string; nodeId: (key: string) => string
}>()
const emit = defineEmits<{ expand: [open: boolean]; retry: [node: RunTraceNode] }>()
const { t } = useI18n()
const slots = useSlots()
const liveEntry = inject(liveEntryTrackerKey, undefined)
const ToolOutput = () => slots['tool-output']?.({ node: props.item, expanded: props.expanded })
const disclosureKind = computed(() => props.item.kind === 'tool' || props.item.kind === 'source' || !!props.item.assignment)
const markdownStreaming = computed(() => props.item.status === 'loading' || props.item.status === 'streaming')
const markdownSource = computed(() =>
  props.item.kind === 'reasoning' ? reasoningDisplayText(props.item.body)
    : props.item.kind === 'text' || props.item.markdown ? props.item.body : '',
)
const hasMarkdown = props.item.kind === 'reasoning' || props.item.kind === 'text' || !!props.item.markdown
const animateInitial = hasMarkdown && markdownStreaming.value
  && (liveEntry ? liveEntry.claimStream(`trace:${props.nodeId(props.item.key)}`, props.item.sequence) : true)
let initialRevealPending = animateInitial
const consumeInitialReveal = () => {
  if (!initialRevealPending) return false
  initialRevealPending = false
  return true
}
const displayedMarkdown = usePacedText(() => markdownSource.value, () => markdownStreaming.value, { animateInitial })
const markdown = computed(() =>
  props.item.kind === 'reasoning' || props.item.kind === 'text' || props.item.markdown
    ? renderMarkdown(displayedMarkdown.value)
    : '',
)
const streamHtml = computed(() => ({
  html: markdown.value,
  streaming: markdownStreaming.value,
  animateInitial: consumeInitialReveal,
}))
const inputText = computed(() => props.item.kind === 'tool' ? props.item.input?.command || props.item.summary || '' : props.item.kind === 'source' ? props.item.body : '')
const inputPreview = computed(() => {
  if (props.item.assignment) return props.expanded ? '' : props.item.assignment.preview
  if (props.item.taskLabel) return props.item.taskLabel
  return toolSummaryText(props.item.toolName, inputText.value).replace(/\s+/g, ' ').trim()
})
// Keep the full tool input reachable even when only a narrow viewport clips the title.
const hasToolInput = computed(() => props.item.kind === 'tool' && !!inputPreview.value)
const collapsible = computed(() => {
  const { item } = props
  return disclosureKind.value && (item.kind !== 'tool' || item.status !== 'loading' || !!(
    hasToolInput.value || item.body.trim() || item.error?.trim() || item.resultSummaryKey || item.search || item.instructions
    || item.diff || item.diffs?.length || item.truncated || item.outputRef?.artifactId || item.artifactIds.length || item.jobIds.length))
})
function toggle() { if (collapsible.value) emit('expand', !props.expanded) }
</script>

<template>
  <template v-if="item.kind === 'reasoning'">
    <div :id="nodeId(item.key)" v-stream-html="streamHtml" class="trace-reasoning markdown" :aria-label="t('modelReasoning')"></div>
    <div class="trace-step-actions"><slot name="actions" /></div>
  </template>
  <div v-else v-live-enter="{ tracker: liveEntry, key: `trace:${item.key}`, sequence: item.sequence, kind: 'step' }" class="ui-thought-chain trace-process-message">
    <div class="ui-thought-chain-node" :class="`ui-thought-chain-node-${item.status || 'default'}`">
      <div class="ui-thought-chain-node-box">
        <div class="trace-step-head">
        <component :is="collapsible ? 'button' : 'div'" :type="collapsible ? 'button' : undefined" class="ui-thought-chain-node-header" :aria-expanded="collapsible ? expanded : undefined" :aria-controls="collapsible ? `${nodeId(item.key)}-content` : undefined"
          :title="inputText || undefined" @click="toggle">
          <span class="trace-step-label"><span class="ui-thought-chain-node-icon" aria-hidden="true"><LoadingIcon v-if="item.status === 'loading'" /><IconMessage v-else-if="item.status === 'streaming'" /><IconCircleX v-else-if="item.status === 'error'" /><IconPlayerStop v-else-if="item.status === 'abort'" /><IconCircleCheck v-else /></span><span class="ui-thought-chain-node-title"><span :id="nodeId(item.key)">{{ item.title }}<template v-if="inputPreview">: <span class="trace-input-preview" :class="{ 'trace-input-code': item.input?.command }">{{ inputPreview }}</span></template></span></span></span>
          <IconChevronRight v-if="collapsible" class="ui-thought-chain-node-collapse-icon" :class="{ expanded }" aria-hidden="true" />
        </component>
        <div class="trace-step-actions"><slot name="actions" /></div>
        </div>
        <p v-if="item.error && item.kind === 'outcome'" class="trace-agent-error error">{{ item.error }}</p>
        <div v-if="!disclosureKind || (collapsible && expanded)" :id="`${nodeId(item.key)}-content`" class="trace-step-details">
        <template v-if="item.assignment">
          <div class="ui-thought-chain-node-description">{{ item.assignment.meta }}</div>
          <p class="trace-agent-purpose">{{ item.assignment.purpose }}</p>
        </template>
        <template v-else-if="item.kind !== 'outcome'">
        <div v-if="item.description" class="ui-thought-chain-node-description">{{ item.description }}</div>
        <div v-if="hasToolInput && item.input?.command" class="trace-command-card">
          <TraceResultCard :title="t('traceOpShell')" :text="inputText"><PlainTextOutput class="trace-input-full" :content="inputText" /></TraceResultCard>
        </div>
        <pre v-else-if="hasToolInput" class="trace-input-full">{{ inputText }}</pre>
        <div class="ui-thought-chain-node-content trace-step-content">
          <small v-if="loading" class="trace-step-loading" role="status">{{ t('traceStepLoading') }}</small>
          <div v-if="failure" class="trace-step-error"><small role="alert">{{ t('traceStepUnavailable') }}</small><Button @click="emit('retry', item)">{{ t('retry') }}</Button></div>
          <ToolOutput v-if="item.kind === 'tool'" />
          <a v-else-if="item.kind === 'source'" class="trace-source-link" :href="item.body" target="_blank" rel="noopener noreferrer">{{ item.body }}</a>
          <div v-else-if="item.kind === 'text' || item.markdown" v-stream-html="streamHtml" class="markdown"></div>
          <template v-else>
            <ol v-if="item.retryReasons?.length" class="trace-retry-reasons">
              <li v-for="reason in item.retryReasons" :key="reason.attempt" :value="reason.attempt"><pre class="trace-output">{{ reason.reason }}</pre></li>
            </ol>
            <pre v-if="item.body" class="trace-output">{{ item.body }}</pre>
          </template>
        </div>
        </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.trace-reasoning{margin:.35rem 0 .85rem;color:var(--muted);font-size:15px;line-height:1.7}
.trace-reasoning :deep(strong){font-weight:500}
.trace-step-head{display:flex;align-items:baseline;gap:.4rem;min-width:0}
.trace-step-head>.ui-thought-chain-node-header{flex:1;min-width:0}
.trace-step-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:.35rem;align-items:center;align-self:center;max-width:100%}
.trace-step-actions:empty{display:none}
.trace-agent-purpose,.trace-agent-error{margin:.25rem 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}
.trace-agent-error{padding-inline-start:24px}
@media(max-width:600px){
  .trace-step-head:has(.trace-step-actions > :not(.trace-inline-debug)){flex-wrap:wrap}
  .trace-step-head:has(.trace-step-actions > :not(.trace-inline-debug))>.ui-thought-chain-node-header{flex-basis:100%}
  .trace-step-head .trace-step-actions:not(:empty){margin-inline-start:auto}
}
.trace-process-message{color:var(--muted);font-size:var(--font-size-body)}
.ui-thought-chain-node{display:block}
.ui-thought-chain-node-header{align-items:center;min-height:var(--control-height);padding-inline-end:4px;color:var(--text-secondary);line-height:1.5}
.trace-step-details{min-width:0;padding-inline-start:24px}
div.ui-thought-chain-node-header{cursor:default}
button.ui-thought-chain-node-header:hover{color:var(--text)}
.trace-step-label{display:flex;align-items:flex-start;gap:8px;flex:1;min-width:0;font-size:15px;line-height:1.5}
.ui-thought-chain-node-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px;font-weight:500;line-height:1.5}
.ui-thought-chain-node-icon{align-items:center;justify-content:center;height:1.5em;margin-top:0}
.ui-thought-chain-node-header>.ui-thought-chain-node-collapse-icon{align-self:center;margin-top:0}
.ui-thought-chain-node-description{margin:.25rem 0 0;font-size:13px;color:var(--muted);line-height:1.6}
.trace-input-preview{font-size:14px;font-weight:400;color:var(--text-secondary)}
.trace-command-card{margin-top:.5rem}
.trace-input-full:not(.trace-output){margin:.5rem 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit;font-size:14px;line-height:1.65;color:var(--text-secondary)}
.trace-input-code{font-family:var(--font-mono,monospace)}
.trace-retry-reasons{margin:.3rem 0;padding-inline-start:1.4em}.trace-retry-reasons pre{margin:.2rem 0}
.trace-step-content{color:var(--muted);overflow-wrap:anywhere}.trace-step-loading{font-size:15px;color:var(--text-secondary)}.trace-step-error{display:flex;align-items:center;gap:.5rem;font-size:15px}
@media(prefers-reduced-motion:reduce){.ui-thought-chain-node-collapse-icon{transition:none}}
</style>
