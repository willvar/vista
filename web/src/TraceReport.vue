<script setup lang="ts">
import { computed, inject, reactive } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AgentTaskView } from '@vista/client'
import { Button } from './ui'
import Bubble from './ui/Bubble.vue'
import { useWorkspace } from './composables/useWorkspace'
import { useFullOutput } from './composables/useFullOutput'
import { liveEntryTrackerKey, vLiveEnter } from './composables/useLiveEntryMotion'
import MessageMarkdown from './MessageMarkdown.vue'

const props = defineProps<{
  sessionId: string; report: NonNullable<AgentTaskView['report']>; body: string; complete: boolean; createdAt?: string; displayKey: string; sequence?: number
}>()
const { t } = useI18n()
const liveEntry = inject(liveEntryTrackerKey, undefined)
const { client, localTime } = useWorkspace()
// Like other timeline bodies, missing text is read only for mounted rows.
const source = reactive({
  get path() { return `/sessions/${encodeURIComponent(props.sessionId)}/runs/${encodeURIComponent(props.report.runId)}/model-output?turn=${props.report.turn}&full=1` },
  get snapshot() { return String(props.report.bytes) },
  get enabled() { return !props.complete },
})
const { output, failure, retry } = useFullOutput(client, source)
const text = computed(() => props.complete ? props.body : output.value?.content)
</script>

<template>
  <article v-live-enter="{ tracker: liveEntry, key: `report:${displayKey}`, sequence, kind: 'card' }" class="assistant" :data-session-id="sessionId">
    <Bubble variant="borderless" :styles="{ body: { width: '100%' } }">
      <template v-if="createdAt" #header><div class="message-meta"><time :datetime="createdAt" :title="localTime(createdAt)">{{ localTime(createdAt) }}</time></div></template>
      <template #content>
        <MessageMarkdown v-if="text !== undefined" :content="text" role="assistant" :session-id="sessionId" :preview-id="displayKey" />
        <small v-else-if="!failure" class="report-loading" role="status">{{ t('outputLoading') }}</small>
        <div v-if="failure" class="report-error"><small role="alert">{{ t('outputLoadFailed') }}</small><Button @click="retry">{{ t('retry') }}</Button></div>
      </template>
    </Bubble>
  </article>
</template>

<style scoped>
.report-loading,.report-error{font-size:15px;color:var(--text-secondary)}.report-error{display:flex;align-items:center;gap:.5rem}
</style>
