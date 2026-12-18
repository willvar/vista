<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ConversationAnchor } from '@vista/client'

const props = defineProps<{
  anchors: ConversationAnchor[]
  activeId: string
  formatTime: (value: string) => string
}>()
const emit = defineEmits<{ select: [anchor: ConversationAnchor] }>()

const { t } = useI18n({ useScope: 'global' })
const track = ref<HTMLElement | null>(null)
const hovered = ref<{ anchor: ConversationAnchor; index: number; top: number; left: number } | null>(null)

function previewText(anchor: ConversationAnchor, index: number) {
  return anchor.preview || t('anchorTurnLabel', { index: index + 1 })
}

function dotLabel(anchor: ConversationAnchor, index: number) {
  const summary = previewText(anchor, index)
  return anchor.preview ? `${t('anchorTurnLabel', { index: index + 1 })}: ${summary}` : summary
}

function showPreview(anchor: ConversationAnchor, index: number, target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return
  const rect = target.getBoundingClientRect()
  const top = Math.max(48, Math.min(window.innerHeight - 48, rect.top + rect.height / 2))
  hovered.value = { anchor, index, top, left: rect.right + 10 }
}

function clearPreview(anchor?: ConversationAnchor) {
  if (!anchor || hovered.value?.anchor.id === anchor.id) hovered.value = null
}

function select(anchor: ConversationAnchor) {
  clearPreview()
  emit('select', anchor)
}

function onKeyDown(event: KeyboardEvent, index: number) {
  let targetIndex = -1
  if (event.key === 'ArrowUp') targetIndex = Math.max(0, index - 1)
  else if (event.key === 'ArrowDown') targetIndex = Math.min(props.anchors.length - 1, index + 1)
  else if (event.key === 'Home') targetIndex = 0
  else if (event.key === 'End') targetIndex = props.anchors.length - 1
  else if (event.key === 'Escape') {
    clearPreview()
    ;(event.currentTarget as HTMLElement | null)?.blur()
    return
  }
  if (targetIndex < 0 || targetIndex === index) return
  event.preventDefault()
  const buttons = track.value?.querySelectorAll<HTMLButtonElement>('.anchor-dot-btn')
  buttons?.[targetIndex]?.focus()
}

// Keep the active dot visible within the rail's own scroll track without
// disturbing the main conversation scroll container.
async function syncActiveDot(center = false) {
  if (!props.activeId) return
  await nextTick()
  const container = track.value
  if (!container) return
  const active = container.querySelector<HTMLElement>(`.anchor-dot-btn[data-anchor-id="${CSS.escape(props.activeId)}"]`)
  if (!active) return
  const top = active.offsetTop
  const bottom = top + active.offsetHeight
  if (center) {
    container.scrollTop = Math.max(0, top - (container.clientHeight - active.offsetHeight) / 2)
  } else if (top < container.scrollTop + 20) {
    container.scrollTop = Math.max(0, top - 20)
  } else if (bottom > container.scrollTop + container.clientHeight - 20) {
    container.scrollTop = bottom - container.clientHeight + 20
  }
}

onMounted(() => {
  void syncActiveDot(true)
  requestAnimationFrame(() => { void syncActiveDot(true) })
})
watch(() => [props.activeId, props.anchors.length] as const, () => { void syncActiveDot(false) }, { immediate: true, flush: 'post' })
</script>

<template>
  <nav class="conversation-anchor-rail" :aria-label="t('conversationAnchors')" @mouseleave="clearPreview()">
    <div ref="track" class="anchor-rail-track">
      <button
        v-for="(anchor, index) in anchors"
        :key="anchor.id"
        type="button"
        class="anchor-dot-btn"
        :class="{ active: anchor.id === activeId }"
        :data-anchor-id="anchor.id"
        :data-anchor-sequence="anchor.sequence"
        :data-anchor-index="index + 1"
        :aria-current="anchor.id === activeId ? 'location' : undefined"
        :aria-label="dotLabel(anchor, index)"
        @mouseenter="showPreview(anchor, index, $event.currentTarget)"
        @focus="showPreview(anchor, index, $event.currentTarget)"
        @blur="clearPreview(anchor)"
        @keydown="onKeyDown($event, index)"
        @click="select(anchor)"
      >
        <span class="anchor-dot" aria-hidden="true" />
      </button>
    </div>
    <Teleport to="body">
      <div
        v-if="hovered"
        class="anchor-preview-popover"
        role="tooltip"
        :style="{ top: `${hovered.top}px`, left: `${hovered.left}px` }"
      >
        <div class="anchor-preview-meta">
          <span class="anchor-preview-index">#{{ hovered.index + 1 }}</span>
          <time v-if="hovered.anchor.createdAt" :datetime="hovered.anchor.createdAt">{{ formatTime(hovered.anchor.createdAt) }}</time>
        </div>
        <p class="anchor-preview-text">{{ previewText(hovered.anchor, hovered.index) }}</p>
      </div>
    </Teleport>
  </nav>
</template>

<style scoped>
.conversation-anchor-rail {
  position: absolute;
  inset-block: 16px;
  inset-inline-start: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  pointer-events: none;
}
.anchor-rail-track {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  max-height: min(100%, 520px);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  padding: 6px 2px;
  pointer-events: auto;
}
.anchor-rail-track::-webkit-scrollbar {
  display: none;
}
.anchor-dot-btn {
  display: grid;
  place-items: center;
  flex: none;
  width: 22px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  cursor: pointer;
}
.anchor-dot-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.anchor-dot {
  display: block;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--border-strong);
  opacity: .72;
  transition: width .14s ease, height .14s ease, background-color .14s ease, opacity .14s ease, transform .14s ease;
}
.anchor-dot-btn:hover .anchor-dot,
.anchor-dot-btn:focus-visible .anchor-dot {
  background: var(--text-secondary);
  opacity: 1;
  transform: scale(1.3);
}
.anchor-dot-btn.active {
  height: 24px;
}
.anchor-dot-btn.active .anchor-dot {
  width: 6px;
  height: 16px;
  background: var(--accent);
  opacity: 1;
  transform: none;
}
@media (max-width: 830px), (max-height: 520px) {
  .conversation-anchor-rail {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .anchor-dot {
    transition: none;
  }
}
</style>

<style>
.anchor-preview-popover {
  position: fixed;
  z-index: 1200;
  transform: translateY(-50%);
  width: max-content;
  max-width: min(300px, calc(100vw - 80px));
  padding: 8px 11px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--modal-shadow);
  pointer-events: none;
}
.anchor-preview-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 3px;
  font-size: 12px;
  line-height: 1.3;
  color: var(--muted);
}
.anchor-preview-index {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
}
.anchor-preview-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
</style>
