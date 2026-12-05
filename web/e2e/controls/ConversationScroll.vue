<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import TimelineItem from '../../src/TimelineItem.vue'
import { useConversationScroll } from '../../src/composables/useConversationScroll'

const element = ref<HTMLElement | null>(null)
const paused = ref(false)
const missing = ref(new Set<string>())
const parameters = new URLSearchParams(location.search)
const pendingTarget = parameters.has('pending-target')
const windowedRetry = parameters.has('windowed-end-retry')
const interruptRetry = parameters.has('interrupt-retry')
const count = parameters.has('delayed-arrival') || pendingTarget ? 4 : 40
const rows = computed(() => Array.from({ length: count }, (_, index) => ({ key: `row-${index}`, sequence: index + 1 })))
const scrolling = useConversationScroll({ element, rows, session: () => 'scroll-contract', prepared: ref(true), missing, paused, earlier: async () => {}, viewportBudget: windowedRetry })
const growth = ref(0)
const writeKind = ref('')
const endAttempts = ref(0)
const arrivalDistance = ref<number>()
const arrivalJumpVisible = ref<boolean>()
let delayedArrival = false
let armed = false
const lastKey = rows.value.at(-1)!.key

function readEarlier() {
  if (windowedRetry) {
    const signal = scrolling.beginLocation(false)
    scrolling.revealLocation(signal, rows.value[0]!.key, () => {})
    return
  }
  scrolling.inspect()
  element.value?.scrollTo({ top: 0 })
}
function jump(delayed = false) {
  delayedArrival = delayed
  arrivalDistance.value = undefined
  arrivalJumpVisible.value = undefined
  growth.value = 0
  writeKind.value = ''
  endAttempts.value = 0
  armed = !pendingTarget
  missing.value = new Set([lastKey])
  scrolling.beginJump()
  scrolling.jump()
  if (pendingTarget) element.value!.dispatchEvent(new Event('scroll'))
}
watch([scrolling.loading, () => scrolling.demand.value.some(item => item.key === lastKey)], ([loading, visible]) => {
  if (armed && loading && visible && missing.value.has(lastKey)) missing.value = new Set()
}, { flush: 'post' })
watch(scrolling.loading, loading => {
  if (loading || !delayedArrival || !writeKind.value || arrivalDistance.value !== undefined || !element.value) return
  arrivalDistance.value = element.value.scrollHeight - element.value.clientHeight - element.value.scrollTop
  arrivalJumpVisible.value = scrolling.showJumpToLatest.value
}, { flush: 'post' })

// The component owns the same public measurement callback as ConversationPage.
// Deliver a late row measurement after the prepared scroll write, before the
// browser reports its position. Observe the native scroll command in this fixture.
watch(element, (viewport, _, onCleanup) => {
  if (!viewport) return
  const original = viewport.scrollTo
  const scroll = original.bind(viewport) as (options: ScrollToOptions) => void
  function measureAfterWrite(kind: string) {
    if (!armed) return
    armed = false
    if (!delayedArrival) {
      const row = viewport!.querySelector<HTMLElement>(`[data-index="${rows.value.length - 1}"]`)!
      const before = row.getBoundingClientRect().height
      row.style.paddingBottom = `${(parseFloat(getComputedStyle(row).paddingBottom) || 0) + 199}px`
      scrolling.measure(row)
      growth.value = Math.round(row.getBoundingClientRect().height - before)
    }
    writeKind.value = kind
  }
  viewport.scrollTo = ((first: ScrollToOptions | number = {}, top?: number) => {
    const options = typeof first === 'number' ? { left: first, top } : first
    const inject = armed && scrolling.loading.value && scrolling.following.value
      && (options.top ?? 0) >= viewport.scrollHeight - viewport.clientHeight - 3
    if (windowedRetry && endAttempts.value && scrolling.following.value &&
      (options.top ?? 0) >= viewport.scrollHeight - viewport.clientHeight - 3) endAttempts.value++
    if (windowedRetry && inject) {
      // A native write can be ignored or clamped before the virtual extent has
      // settled. Leave the DOM offset and size unchanged on the first command.
      armed = false
      endAttempts.value = 1
      if (interruptRetry) viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
      return
    }
    scroll(inject && delayedArrival ? { ...options, behavior: 'smooth' } : options)
    if (inject) measureAfterWrite('end')
  }) as typeof viewport.scrollTo
  onCleanup(() => { viewport.scrollTo = original })
}, { flush: 'post' })
</script>

<template>
  <main class="scroll-contract">
    <h1>Conversation scrolling</h1>
    <button @click="readEarlier">Read earlier</button>
    <button @click="jump()">{{ windowedRetry ? 'Jump with an ignored end write' : pendingTarget ? 'Jump with pending target' : 'Jump with late measurement' }}</button>
    <button v-if="pendingTarget" @click="missing = new Set()">Finish target preparation</button>
    <button @click="jump(true)">Jump with delayed arrival</button>
    <output data-testid="late-growth">{{ growth }}</output>
    <output v-if="windowedRetry" data-testid="end-attempts">{{ endAttempts }}</output>
    <output data-testid="scroll-write">{{ writeKind }}</output>
    <output data-testid="arrival-distance">{{ arrivalDistance }}</output>
    <output data-testid="arrival-jump-visible">{{ arrivalJumpVisible }}</output>
    <output data-testid="following">{{ scrolling.following.value }}</output>
    <output data-testid="jump-visible">{{ scrolling.showJumpToLatest.value }}</output>
    <div ref="element" class="scroll-contract-viewport" :aria-busy="scrolling.loading.value" :inert="!scrolling.presented.value"
      @scroll="scrolling.onScroll" @wheel="scrolling.onWheel" @keydown="scrolling.onKeyDown">
      <div class="message-space" :class="{ 'message-space-windowed': scrolling.virtualized.value }"
        :style="scrolling.virtualized.value ? { height: `${scrolling.virtualHeight.value}px` } : undefined">
        <TimelineItem v-for="layout in scrolling.layouts.value" :key="String(layout.key)" :layout="layout" :paused="paused || missing.has(String(layout.key))" @measure="scrolling.measure">
          <div v-if="missing.has(layout.key)" role="status">Loading row…</div>
          <div v-else :style="{ height: `${layout.index === rows.length - 1 ? 800 : 80 + layout.index % 4 * 20}px` }">Row {{ layout.index + 1 }}</div>
        </TimelineItem>
      </div>
    </div>
  </main>
</template>

<style scoped>
.scroll-contract { width: min(640px, 100%); margin: auto; padding: 8px; }
.scroll-contract h1 { font-size: 18px; margin: 0 0 8px; }
.scroll-contract button { margin: 4px; }
.scroll-contract output { display: inline-block; margin: 4px; }
.scroll-contract-viewport { height: 120px; overflow: auto; overflow-anchor: none; }
</style>
