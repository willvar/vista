<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { IconPhoto, IconVideo } from '@tabler/icons-vue'
import { Collapsible as VCollapsible } from './ui'
import { resourceImageKey, useMessageImageRoute } from './composables/useMessageImageRoute'
import MessageFile from './MessageFile.vue'
import { useWorkspace } from './composables/useWorkspace'
import type { GenerationCard } from './state/generationCards'
const props = defineProps<{ sessionId: string; card: GenerationCard; showResult: boolean }>()
const { t } = useI18n()
const { client, route } = useWorkspace()
const preview = useMessageImageRoute()
const imageKey = computed(() => resourceImageKey(props.card.hash || '', props.card.key))
function openImage() {
  if (props.card.hash && route.params.id === props.sessionId) void preview.open(imageKey.value)
}
const url = computed(() => props.card.hash ? client.url(`/sessions/${encodeURIComponent(props.sessionId)}/resources/${encodeURIComponent(props.card.hash)}`) : '')
const hasResult = computed(() => props.showResult && props.card.status === 'succeeded' && !!url.value)
const statusKey = computed(() => ({ started: props.card.kind === 'video' ? 'generationVideoRunning' : 'generationImageRunning', succeeded: 'generationReady', failed: 'generationFailed', stopped: 'generationStopped', canceled: 'generationCanceled' })[props.card.status])
</script>

<template>
  <div class="generation-card" :class="{ 'generation-card-result': hasResult }" :data-generation-kind="card.kind" :data-generation-status="card.status" role="status" aria-live="polite">
    <div v-if="card.status === 'started'" class="generation-pending">
      <span class="generation-pending-icon" aria-hidden="true">
        <IconVideo v-if="card.kind === 'video'" />
        <IconPhoto v-else />
      </span>
      <div class="generation-pending-body">
        <span>{{ t(statusKey) }}</span>
        <span class="generation-activity" aria-hidden="true" />
      </div>
    </div>
    <span v-else>{{ t(statusKey) }}</span>
    <template v-if="hasResult">
      <MessageFile v-if="card.kind === 'image'" :href="url" :name="card.file?.name || t('generationImage')" :media-type="card.file?.mediaType" :bytes="card.file?.bytes"
        :image="{ key: imageKey, label: t('zoomImage', { index: 1 }), alt: t('generationImage') }" @open-image="openImage" />
      <MessageFile v-else :href="url" :name="card.file?.name || t('generationOpenVideo')"
        :media-type="card.file?.mediaType || 'video/mp4'" :bytes="card.file?.bytes" play />
      <v-collapsible class="generation-resource-id" :title="t('generationResourceID')"><code>{{ card.hash }}</code></v-collapsible>
    </template>
  </div>
</template>

<style scoped>
.generation-card{margin-block:.3rem;color:var(--muted);font-size:var(--font-size-small);overflow-wrap:anywhere}
.generation-card-result{display:grid;gap:.45rem;justify-items:start}
.generation-pending{display:flex;align-items:center;gap:.6rem;box-sizing:border-box;width:min(100%,16rem);min-height:3.25rem;padding:.45rem .6rem;border:1px solid var(--border);border-radius:.65rem;background:var(--surface)}
.generation-pending-icon{display:grid;place-items:center;flex:none;width:3rem;height:2.25rem;border-radius:.4rem;background:var(--accent-soft);color:var(--accent);font-size:20px}
.generation-pending-body{display:grid;flex:1;gap:.35rem;min-width:0}
.generation-activity{display:block;height:3px;border-radius:3px;background:var(--border-subtle);overflow:hidden}
.generation-activity::after{content:'';display:block;width:35%;height:100%;border-radius:inherit;background:var(--accent);opacity:.65}
@media (prefers-reduced-motion:no-preference) {
  .generation-activity::after{animation:generation-indeterminate 2s ease-in-out infinite;opacity:.8}
}
@keyframes generation-indeterminate{from{transform:translateX(-110%)}to{transform:translateX(300%)}}
</style>
