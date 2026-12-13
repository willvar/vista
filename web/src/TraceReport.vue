<script setup lang="ts">
import { computed } from 'vue'
import type { AgentTaskView } from '@vista/client'
import FullTraceOutput from './FullTraceOutput.vue'

const props = defineProps<{ sessionId: string; report: NonNullable<AgentTaskView['report']> }>()
const path = computed(() => `/sessions/${encodeURIComponent(props.sessionId)}/runs/${encodeURIComponent(props.report.runId)}/model-output?turn=${props.report.turn}&full=1`)
</script>

<template>
  <div class="trace-report">
    <FullTraceOutput :path="path" :snapshot="String(report.bytes)" markdown>
      <template #fallback><slot /></template>
    </FullTraceOutput>
  </div>
</template>
