<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import TimelineItem from '../../src/TimelineItem.vue'
import { useConversationScroll } from '../../src/composables/useConversationScroll'

const element = ref<HTMLElement | null>(null)
const count = ref(72), tailGrowth = ref(0), paused = ref(false), missing = ref(new Set<string>())
const rows = computed(() => Array.from({ length: count.value }, (_, index) => ({ key: `native-${index}`, sequence: index + 1 })))
const scrolling = useConversationScroll({ element, rows, session: () => 'ios-scroll', prepared: ref(true), missing, paused,
  earlier: async () => {}, viewportBudget: true })
const status = ref('Opening scroll fixture')
let phase = 'opening', frame = 0, touchEndTop: number | undefined, nativeTouch = false
let lastTop = -Infinity, lastMovement = 0

function report(next: string, text: string) { phase = next; status.value = text }
function readEarlier() {
  const signal = scrolling.beginLocation(false)
  scrolling.revealLocation(signal, rows.value[0]!.key, () => report('failed', 'Earlier row could not be revealed'))
  report('history', 'Preparing history window')
}
function armMomentum() { report('swipe', 'Swipe to exercise momentum') }
function onTouchStart(event: TouchEvent) {
  scrolling.onTouchStart(event)
  if (!event.isTrusted) return
  if (phase === 'swipe') nativeTouch = true
  if (phase === 'held') report('canceled', 'Touch took over held jump')
}
function onTouchEnd(event: TouchEvent) {
  scrolling.onTouchEnd(event)
  if (phase === 'swipe' && nativeTouch && event.isTrusted && !event.touches.length) {
    touchEndTop = element.value?.scrollTop
    report('momentum', 'Waiting for movement after touch release')
  }
}
function onScroll() {
  scrolling.onScroll()
  if (phase === 'momentum' && touchEndTop !== undefined && (element.value?.scrollTop || 0) > touchEndTop + 4) {
    count.value++
    report('received', 'New row arrived during momentum')
  }
}
async function jump(hold: boolean) {
  if (hold) missing.value = new Set([rows.value.at(-1)!.key])
  scrolling.beginJump(); scrolling.showLatest()
  await nextTick()
  scrolling.jump()
  report(hold ? 'holding' : 'arrive', hold ? 'Preparing jump' : 'Going to the latest row')
}
function releaseTail() { missing.value = new Set(); report('released', 'Tail body released') }
function growTail() { tailGrowth.value += 230; report('grow', 'Latest row grew') }
function sample(now: number) {
  frame = requestAnimationFrame(sample)
  const list = element.value
  if (!list) return
  const gap = list.scrollHeight - list.clientHeight - list.scrollTop
  if (Math.abs(lastTop - list.scrollTop) > 1) { lastTop = list.scrollTop; lastMovement = now }
  if (scrolling.loading.value) {
    if (phase === 'holding' && gap > 1000) report('held', 'Jump waiting for tail body')
    return
  }
  if (phase === 'opening') report('initial', 'Native fixture ready')
  else if (phase === 'history' && scrolling.virtualized.value && gap > 1000
    && list.querySelectorAll('[data-timeline-key]').length < 32) report('reading', 'History window ready')
  else if (phase === 'received' && !paused.value && now - lastMovement > 180 && gap > 1000 && !scrolling.following.value)
    report('momentum-done', 'Momentum preserved reading')
  else if (phase === 'released' && !paused.value && now - lastMovement > 180 && gap > 1000 && !scrolling.following.value)
    report('cancel-done', 'Released tail did not take over')
  else if ((phase === 'arrive' || phase === 'grow') && gap <= 3 && scrolling.following.value && !scrolling.showJumpToLatest.value
    && (phase === 'arrive' || list.scrollHeight > heightBeforeGrowth + 200))
    report(phase === 'arrive' ? 'end' : 'growth-done', phase === 'arrive' ? 'Reached actual end' : 'Stayed at end after growth')
}
let heightBeforeGrowth = 0
function measureAndGrow() { heightBeforeGrowth = element.value!.scrollHeight; growTail() }
onMounted(() => { frame = requestAnimationFrame(sample) })
onUnmounted(() => cancelAnimationFrame(frame))
</script>

<template>
  <main class="native-probe">
    <p>{{ status }}</p>
    <div class="native-probe-controls">
      <button @click="readEarlier">Read earlier</button>
      <button @click="armMomentum">Arm momentum</button>
      <button @click="jump(true)">Hold jump</button>
      <button @click="releaseTail">Release tail</button>
      <button @click="jump(false)">Jump to latest</button>
      <button @click="measureAndGrow">Grow tail</button>
    </div>
    <div ref="element" class="native-probe-list" :inert="!scrolling.presented.value"
      @scroll="onScroll" @touchstart.passive="onTouchStart" @touchmove.passive="scrolling.onTouchMove"
      @touchend.passive="onTouchEnd" @touchcancel.passive="scrolling.onTouchEnd">
      <div class="message-space" :class="{ 'message-space-windowed': scrolling.virtualized.value }"
        :style="scrolling.virtualized.value ? { height: `${scrolling.virtualHeight.value}px` } : undefined">
        <TimelineItem v-for="layout in scrolling.layouts.value" :key="layout.key" :layout="layout" :paused="paused || missing.has(layout.key)" @measure="scrolling.measure">
          <div :style="{ height: `${102 + layout.index % 3 * 17 + (layout.index === count - 1 ? tailGrowth : 0)}px` }">History row {{ layout.index + 1 }}</div>
        </TimelineItem>
      </div>
    </div>
  </main>
</template>

<style scoped>
.native-probe { padding: calc(env(safe-area-inset-top) + 12px) 10px 10px; }
.native-probe p { margin: 0 0 8px; }
.native-probe-controls { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.native-probe-controls button { min-height: 36px; }
.native-probe-list { height: 56vh; overflow: auto; overflow-anchor: none; touch-action: pan-y; }
</style>
