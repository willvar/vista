<script setup lang="ts">
import { computed } from 'vue'
import { useWorkspace } from './composables/useWorkspace'
import type { TraceNodeView as Node } from './ui/traceTypes'
import { compactTraceText, type RunTraceNode } from './state/runTrace'
import type { TimelineLayout } from './state/conversationTimeline'
import TraceStep from './TraceStep.vue'
import TraceReport from './TraceReport.vue'
import TimelineItem from './TimelineItem.vue'

const props = defineProps<{
  items: Node[]; sessionId: string; open: Record<string, boolean>; layout: Record<string, TimelineLayout>; paused: boolean
  nodeLoading: Record<number, boolean>; nodeFailure: Record<number, string>; nodeId: (key: string) => string
}>()
const emit = defineEmits<{ expand: [node: RunTraceNode, open: boolean]; retry: [node: RunTraceNode]; measure: [element: Element | null] }>()
const { statusLabel } = useWorkspace()
const rows = computed(() => props.items.flatMap((item, index) => props.layout[item.key] ? [{ item, index, layout: props.layout[item.key]! }] : []))
const expanded = (item: Node) => !!props.open[item.key]
</script>

<template>
  <div class="trace-steps" :data-step-count="items.length">
    <TimelineItem v-for="row in rows" :key="row.item.key" :layout="row.layout" :paused="paused" @measure="element => emit('measure', element)"
      :class="row.item.report ? 'message-row assistant' : ['trace-step-row trace-task trace-task-group', { 'trace-step-last': row.index === items.length - 1 }]"
      :preview="row.layout.seeking ? row.item.report ? compactTraceText(row.item.body, 180) : [row.item.title, row.item.taskLabel, row.item.kind !== 'outcome' && row.item.eventData.status && statusLabel(row.item.eventData.status)].filter(Boolean).join(' · ') : undefined"
      :data-step-key="row.item.key" :data-timeline-sequence="row.item.sequence" :data-timeline-expanded="expanded(row.item) || undefined"
      :data-task-id="row.item.taskId" :data-delegated-task-id="row.item.delegatedTaskId"
      :data-task-status="row.item.kind === 'outcome' ? row.item.eventData.status : undefined">
        <TraceReport v-if="row.item.report" :report="row.item.report" :session-id="sessionId" :body="row.item.body"
          :complete="!!row.item.reportComplete" :created-at="row.item.createdAt" :display-key="row.layout.key" :sequence="row.item.sequence" />
        <TraceStep v-else :item="row.item" :expanded="expanded(row.item)" :loading="!!nodeLoading[row.item.lastSequence]" :failure="nodeFailure[row.item.lastSequence]" :node-id="nodeId"
          @expand="open => emit('expand', row.item, open)" @retry="node => emit('retry', node)">
          <template #actions><slot name="actions" :node="row.item" /></template>
          <template #tool-output="{ node, expanded }"><slot name="tool-output" :node="node" :expanded="expanded" /></template>
        </TraceStep>
        <slot name="errors" :node="row.item" />
    </TimelineItem>
  </div>
</template>

<style scoped>
.trace-steps{display:contents;min-width:0;overflow-anchor:none}
.trace-step-row{min-width:0}.trace-step-row :deep(.ui-thought-chain){padding:0}
.trace-step-row:not(.trace-step-last) :deep(.ui-thought-chain-node-icon::after){display:block}
</style>
