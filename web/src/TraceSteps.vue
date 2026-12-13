<script setup lang="ts">
import { computed } from 'vue'
import { useWorkspace } from './composables/useWorkspace'
import type { TraceNodeView as Node } from './ui/traceTypes'
import type { RunTraceNode } from './state/runTrace'
import type { TimelineLayout } from './state/conversationTimeline'
import TraceStep from './TraceStep.vue'
import TimelineItem from './TimelineItem.vue'

const props = defineProps<{
  items: Node[]; sessionId: string; open: Record<string, boolean>; layout: Record<string, TimelineLayout>; paused: boolean
  nodeLoading: Record<number, boolean>; nodeFailure: Record<number, string>; nodeId: (key: string) => string
}>()
const emit = defineEmits<{ expand: [node: RunTraceNode, open: boolean]; retry: [node: RunTraceNode]; measure: [element: Element | null] }>()
const { statusLabel } = useWorkspace()
const rows = computed(() => props.items.flatMap((item, index) => props.layout[item.key] ? [{ item, index, layout: props.layout[item.key]! }] : []))
const expanded = (item: Node) => props.open[item.key] ?? !!item.reportComplete
</script>

<template>
  <div class="trace-steps" :data-step-count="items.length">
    <TimelineItem v-for="row in rows" :key="row.item.key" :layout="row.layout" :paused="paused" @measure="element => emit('measure', element)"
      class="timeline-row trace-step-row trace-task trace-task-group" :class="{ 'trace-step-last': row.index === items.length - 1 }"
      :preview="row.layout.seeking ? [row.item.ownerLabel, row.item.title, row.item.kind !== 'outcome' && row.item.eventData.status && statusLabel(row.item.eventData.status)].filter(Boolean).join(' · ') : undefined"
      :data-step-key="row.item.key" :data-timeline-sequence="row.item.sequence" :data-timeline-expanded="expanded(row.item) || undefined"
      :data-task-id="row.item.taskId" :data-agent-role="row.item.ownerLabel ? 'subagent' : 'main'" :data-delegated-task-id="row.item.delegatedTaskId"
      :data-task-status="row.item.kind === 'outcome' ? row.item.eventData.status : undefined">
        <TraceStep :item="row.item" :session-id="sessionId" :expanded="expanded(row.item)" :loading="!!nodeLoading[row.item.lastSequence]" :failure="nodeFailure[row.item.lastSequence]" :node-id="nodeId"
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
