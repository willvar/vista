<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import type { TimelineLayout } from './state/conversationTimeline'
import { historyReadKey } from './composables/useConversationHistory'
import { timelineReadKey } from './composables/useConversationScroll'

const props = defineProps<{ layout: TimelineLayout; paused: boolean; preview?: string }>()
const emit = defineEmits<{ measure: [element: Element | null] }>()
const element = ref<HTMLElement | null>(null)
const reads = ref(new Set<symbol>())
const reportRead = inject(timelineReadKey, undefined)
watch(() => reads.value.size > 0, pending => reportRead?.(props.layout.key, pending), { flush: 'sync' })
provide(historyReadKey, (key, pending) => {
  const next = new Set(reads.value)
  if (pending) next.add(key)
  else next.delete(key)
  reads.value = next
})
// Restoring an expanded result from a cold body cache must retain its last
// measured box while the original output is being read again.
const previewing = computed(() => !!props.preview && props.layout.seeking && !element.value?.matches(':focus-within'))
const held = computed(() => props.layout.size > 0 && (props.paused || previewing.value || reads.value.size > 0))
const position = computed(() => ({ order: props.layout.index,
  top: props.layout.windowed ? `${props.layout.start}px` : undefined,
  height: held.value ? `${props.layout.size}px` : undefined, overflow: held.value ? 'clip' : undefined }))
// Register once; ResizeObserver handles subsequent size changes.
onMounted(() => emit('measure', element.value))
onUnmounted(() => { reportRead?.(props.layout.key, false); emit('measure', null) })
</script>

<template>
  <div ref="element" class="timeline-row" :data-index="layout.index" :data-timeline-key="layout.key" :style="position">
    <div v-if="previewing" class="timeline-seek-preview">{{ preview }}</div>
    <slot v-else />
  </div>
</template>
