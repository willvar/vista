<script setup lang="ts">
import { computed } from 'vue'
import { Button } from './ui'
import { useI18n } from 'vue-i18n'
import type { Artifact, Job } from '@vista/client'
import { projectToolOutput, toolOperationLabelKey, type RunTraceNode } from './state/runTrace'
import { artifactsForTool, jobsForTool, toolOutputErrors } from './state/toolOutputs'
import FullTraceOutput from './FullTraceOutput.vue'
import TraceToolResult from './TraceToolResult.vue'

const props = withDefaults(defineProps<{ sessionId: string; runId: string; node: RunTraceNode; allArtifacts: Artifact[]; allJobs: Job[]; expanded?: boolean }>(), { expanded: true })
const emit = defineEmits<{ openJob: [id: string] }>()
const { t } = useI18n({ useScope: 'global' })
const artifacts = computed(() => artifactsForTool(props.node, props.runId, props.allArtifacts))
// Staged attachments (including historical tool records) hold original bytes,
// not display output. Never request their bodies through the text viewer.
const staged = computed(() => props.node.toolName === 'stage_resource')
const stagedBytes = computed(() => props.node.stagedFile?.bytes ?? artifacts.value.find(item => item.status !== 'started')?.bytes)
// An optional diff can fail after the file write commits. Its explicit fallback
// is authoritative; do not replace it with a partial JSON artifact or retry it.
const displayedArtifacts = computed(() => staged.value || props.node.diff?.omitted ? [] : artifacts.value)
const jobs = computed(() => jobsForTool(props.node, props.runId, props.allJobs))
const errors = computed(() => toolOutputErrors(props.node, artifacts.value, []))
function outputPath(sessionId: string, id: string) {
  return `/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(id)}/output`
}
function snapshot(item: Artifact | Job) { return `${item.bytes}/${item.complete}/${item.status}` }
function artifactResult(content: string, partial: boolean) {
  if (partial || ['traceOpShell', 'traceOpFetch'].includes(toolOperationLabelKey(props.node.toolName))) return { body: content }
  return projectToolOutput(content, props.node.toolName)
}
</script>

<template>
  <div class="tool-outputs">
    <p v-if="staged && (node.stagedFile || stagedBytes != null)" class="tool-staged-file">
      <span v-if="node.stagedFile">{{ node.stagedFile.name }} · {{ node.stagedFile.mediaType }}</span>
      <span v-if="stagedBytes != null">{{ node.stagedFile ? ' · ' : '' }}{{ t('traceFileBytes', { bytes: stagedBytes.toLocaleString() }) }}</span>
    </p>
    <TraceToolResult v-else-if="!expanded || !displayedArtifacts.length && !jobs.length" :node="node" :show-error="false" />
    <section v-for="(item, index) in jobs" :key="item.id" class="tool-output-entry" :data-output-id="item.id">
      <TraceToolResult v-if="expanded && index === 0" :node="node" :show-error="false" />
      <Button variant="link" @click="emit('openJob', item.id)">{{ t('viewProcess') }}</Button>
    </section>
    <Button v-for="id in node.jobIds.filter(id => !jobs.some(job => job.id === id))" :key="id" variant="link" @click="emit('openJob', id)">{{ t('viewProcess') }}</Button>
    <section v-for="(item, index) in expanded ? displayedArtifacts : []" :key="item.id" class="tool-output-entry" :data-output-id="item.id">
      <FullTraceOutput :path="outputPath(sessionId, item.id)" :snapshot="snapshot(item)" :expanded="expanded" paged>
        <template #default="{ content, partial }"><TraceToolResult :node="artifactResult(content, partial)" :show-error="!errors.length" /></template>
        <template v-if="!jobs.length && index === 0" #fallback><TraceToolResult :node="node" :show-error="false" /></template>
      </FullTraceOutput>
    </section>
    <p v-for="error in errors" :key="error" class="tool-output-error error">{{ error }}</p>
  </div>
</template>

<style scoped>
.tool-outputs{min-width:0;margin-top:.6rem}
.tool-output-entry{min-width:0;padding:.4rem 0}
.tool-output-entry+.tool-output-entry{border-top:1px solid var(--border)}
.tool-staged-file{margin:.35rem 0;overflow-wrap:anywhere}
.tool-outputs .actions{flex-wrap:wrap}
</style>
