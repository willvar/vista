<script setup lang="ts">
import { computed, useSlots } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, LoadingIcon } from './ui'
import { IconChevronRight, IconCircleCheck, IconCircleX, IconMessage, IconPlayerStop } from '@tabler/icons-vue'
import type { TraceNodeView as Node } from './ui/traceTypes'
import type { RunTraceNode } from './state/runTrace'
import { compactTraceText, reasoningDisplayText, toolSummaryText } from './state/runTrace'
import { renderMarkdown } from './ui/markdown'
import TraceResultCard from './TraceResultCard.vue'
import TraceReport from './TraceReport.vue'
import PlainTextOutput from './PlainTextOutput.vue'

const props = defineProps<{
  item: Node; sessionId: string; expanded: boolean; loading: boolean; failure?: string; nodeId: (key: string) => string
}>()
const emit = defineEmits<{ expand: [open: boolean]; retry: [node: RunTraceNode] }>()
const { t } = useI18n()
const slots = useSlots()
const ToolOutput = () => slots['tool-output']?.({ node: props.item, expanded: props.expanded })
const childReasoning = computed(() => props.item.kind === 'reasoning' && !!props.item.ownerLabel)
const bodyDisclosure = computed(() => childReasoning.value || !!props.item.report)
const disclosureKind = computed(() => props.item.kind === 'tool' || props.item.kind === 'source' || !!props.item.assignment || bodyDisclosure.value)
const markdown = computed(() => renderMarkdown(props.item.kind === 'reasoning' ? reasoningDisplayText(props.item.body) : props.item.body))
const inputText = computed(() => props.item.kind === 'tool' ? props.item.input?.command || props.item.summary || '' : props.item.kind === 'source' ? props.item.body : '')
const inputPreview = computed(() => {
  if (props.item.assignment) return props.expanded ? '' : props.item.assignment.preview
  if (bodyDisclosure.value) return props.expanded ? '' : compactTraceText(props.item.body, 180)
  const preview = toolSummaryText(props.item.toolName, inputText.value).replace(/\s+/g, ' ').trim()
  return props.item.ownerLabel ? compactTraceText(preview, 180) : preview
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
  <div v-if="item.ownerLabel" class="trace-step-owner">
    <span :id="`${nodeId(item.key)}-owner`" class="trace-agent-role">{{ item.ownerLabel }}</span>
    <div class="trace-step-actions"><slot name="actions" /></div>
  </div>
  <div v-if="item.kind === 'reasoning' && !childReasoning" :id="nodeId(item.key)" class="trace-reasoning markdown" :aria-label="t('modelReasoning')" v-html="markdown"></div>
  <div v-else class="ui-thought-chain trace-process-message" :class="{ 'trace-wrap-title': item.ownerLabel && !bodyDisclosure }">
    <div class="ui-thought-chain-node" :class="`ui-thought-chain-node-${item.status || 'default'}`">
      <div class="ui-thought-chain-node-box">
        <div class="trace-step-head">
        <component :is="collapsible ? 'button' : 'div'" :type="collapsible ? 'button' : undefined" class="ui-thought-chain-node-header" :aria-expanded="collapsible ? expanded : undefined" :aria-controls="collapsible ? `${nodeId(item.key)}-content` : undefined"
          :aria-describedby="collapsible && item.ownerLabel ? `${nodeId(item.key)}-owner` : undefined" :title="inputText || undefined" @click="toggle">
          <span class="trace-step-label"><span class="ui-thought-chain-node-icon" aria-hidden="true"><LoadingIcon v-if="item.status === 'loading'" /><IconMessage v-else-if="item.status === 'streaming'" /><IconCircleX v-else-if="item.status === 'error'" /><IconPlayerStop v-else-if="item.status === 'abort'" /><IconCircleCheck v-else /></span><span class="ui-thought-chain-node-title"><span :id="nodeId(item.key)">{{ item.title }}<template v-if="item.report && !item.reportComplete"> · {{ t('traceTaskReport') }}</template><template v-if="inputPreview">: <span class="trace-input-preview" :class="{ 'trace-input-code': item.input?.command }">{{ inputPreview }}</span></template></span></span></span>
          <IconChevronRight v-if="collapsible" class="ui-thought-chain-node-collapse-icon" :class="{ expanded }" aria-hidden="true" />
        </component>
        <div v-if="!item.ownerLabel" class="trace-step-actions"><slot name="actions" /></div>
        </div>
        <p v-if="item.error && (item.kind === 'outcome' || item.ownerLabel && item.kind === 'tool' && !expanded)" class="trace-agent-error error">{{ item.error }}</p>
        <div v-if="!disclosureKind || (collapsible && expanded)" :id="`${nodeId(item.key)}-content`" class="trace-step-details">
        <div v-if="childReasoning" class="trace-reasoning markdown" :aria-label="t('modelReasoning')" v-html="markdown"></div>
        <template v-else-if="item.assignment">
          <div class="ui-thought-chain-node-description">{{ item.assignment.meta }}</div>
          <p class="trace-agent-purpose">{{ item.assignment.purpose }}</p>
        </template>
        <template v-else-if="item.kind === 'outcome'">
          <TraceReport v-if="item.report && !item.reportComplete" :session-id="sessionId" :report="item.report">
            <div v-if="item.body" class="markdown" v-html="markdown"></div>
          </TraceReport>
          <div v-else-if="item.body" class="markdown trace-report-body" v-html="markdown"></div>
        </template>
        <template v-else>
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
          <div v-else-if="item.kind === 'text' || item.markdown" class="markdown" v-html="markdown"></div>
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
.trace-step-owner{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .4rem;min-width:0}
.trace-step-head{display:flex;align-items:baseline;gap:.4rem;min-width:0}
.trace-step-head>.ui-thought-chain-node-header{flex:1;min-width:0}
.trace-step-actions{display:flex;gap:.35rem;align-items:center;align-self:center;flex:none}
.trace-step-actions:empty{display:none}
.trace-step-owner .trace-step-actions{flex-wrap:wrap;justify-content:flex-end;max-width:100%;margin-inline-start:auto}
.trace-agent-role{flex:none;padding:.1rem .4rem;border-radius:4px;background:var(--accent-soft);color:var(--accent);font-size:12px;font-weight:500;white-space:nowrap}
.trace-wrap-title .ui-thought-chain-node-title{white-space:normal;overflow-wrap:anywhere}
.trace-agent-purpose,.trace-agent-error{margin:.25rem 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}
.trace-agent-error{padding-inline-start:24px}
@media(max-width:600px){
  .trace-step-head:has(.trace-step-actions:not(:empty)){flex-wrap:wrap}
  .trace-step-head:has(.trace-step-actions:not(:empty))>.ui-thought-chain-node-header{flex-basis:100%}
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
