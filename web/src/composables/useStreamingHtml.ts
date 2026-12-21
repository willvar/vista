import type { ObjectDirective } from 'vue'
import {
  STREAM_REVEAL_SETTLE_MS,
  parseHtmlFragment,
  patchStreamingFragment,
  prefersReducedMotion,
  settleAllReveals,
  settleRevealElement,
  shouldAnimateInitialFragment,
} from '../ui/streamingMarkdown.ts'

export interface StreamHtmlBinding {
  html: string
  streaming: boolean
  animateInitial?: boolean | (() => boolean)
  onAfterSync?: (container: HTMLElement) => void
}

type StreamHtmlState = {
  lastHtml: string
  wasStreaming: boolean
  pending: Map<Element, number>
  timer: ReturnType<typeof setTimeout> | undefined
}

const states = new WeakMap<HTMLElement, StreamHtmlState>()

function allowsInitialAnimation(animateInitial: StreamHtmlBinding['animateInitial']): boolean {
  if (typeof animateInitial === 'function') return animateInitial()
  return animateInitial !== false
}

function clearTimer(state: StreamHtmlState) {
  if (state.timer !== undefined) {
    clearTimeout(state.timer)
    state.timer = undefined
  }
}

function scheduleCleanup(state: StreamHtmlState) {
  clearTimer(state)
  if (!state.pending.size) return
  const now = Date.now()
  let earliest = Infinity
  for (const createdAt of state.pending.values()) {
    if (createdAt < earliest) earliest = createdAt
  }
  const wait = Math.max(16, earliest + STREAM_REVEAL_SETTLE_MS - now)
  state.timer = setTimeout(() => {
    state.timer = undefined
    const tick = Date.now()
    const cutoff = tick - STREAM_REVEAL_SETTLE_MS
    for (const [node, createdAt] of Array.from(state.pending.entries())) {
      if (!node.isConnected) {
        state.pending.delete(node)
      } else if (createdAt <= cutoff) {
        if (settleRevealElement(node)) state.pending.delete(node)
        else state.pending.set(node, tick)
      }
    }
    if (state.pending.size) scheduleCleanup(state)
  }, wait)
}

export function mountStreamHtml(el: HTMLElement, binding: StreamHtmlBinding) {
  const existing = states.get(el)
  if (existing) clearTimer(existing)
  const state: StreamHtmlState = {
    lastHtml: binding.html,
    wasStreaming: binding.streaming,
    pending: new Map(),
    timer: undefined,
  }
  states.set(el, state)
  const onRevealCreated = (node: Element, createdAt: number) => {
    state.pending.set(node, createdAt)
    scheduleCleanup(state)
  }
  const allowInitial = allowsInitialAnimation(binding.animateInitial)
  const reduced = prefersReducedMotion()
  if (binding.streaming && binding.html && !reduced && allowInitial) {
    const fragment = parseHtmlFragment(el.ownerDocument, binding.html)
    if (shouldAnimateInitialFragment(fragment)) {
      el.textContent = ''
      patchStreamingFragment(el, fragment, { animate: true, onRevealCreated })
    } else {
      el.innerHTML = binding.html
    }
  } else {
    el.innerHTML = binding.html
  }
  binding.onAfterSync?.(el)
}

export function updateStreamHtml(el: HTMLElement, binding: StreamHtmlBinding) {
  const state = states.get(el)
  if (!state) {
    mountStreamHtml(el, binding)
    return
  }
  const reduced = prefersReducedMotion()
  if (binding.html === state.lastHtml) {
    state.wasStreaming = binding.streaming
    if (reduced && state.pending.size) {
      if (settleAllReveals(el)) {
        state.pending.clear()
        clearTimer(state)
      }
    }
    binding.onAfterSync?.(el)
    return
  }
  const onRevealCreated = (node: Element, createdAt: number) => {
    state.pending.set(node, createdAt)
    scheduleCleanup(state)
  }
  const animate = (binding.streaming || state.wasStreaming) && !reduced
  if (binding.streaming || state.wasStreaming) {
    patchStreamingFragment(el, parseHtmlFragment(el.ownerDocument, binding.html), { animate, onRevealCreated })
  } else {
    state.pending.clear()
    clearTimer(state)
    el.innerHTML = binding.html
  }
  state.lastHtml = binding.html
  state.wasStreaming = binding.streaming
  binding.onAfterSync?.(el)
}

export function unmountStreamHtml(el: HTMLElement) {
  const state = states.get(el)
  if (!state) return
  clearTimer(state)
  state.pending.clear()
  states.delete(el)
}

// Synchronous DOM updates match v-html mount/patch timing so timeline row
// measurements never observe an empty container before content arrives.
export const vStreamHtml: ObjectDirective<HTMLElement, StreamHtmlBinding> = {
  beforeMount(el, binding) {
    mountStreamHtml(el, binding.value)
  },
  beforeUpdate(el, binding) {
    updateStreamHtml(el, binding.value)
  },
  unmounted(el) {
    unmountStreamHtml(el)
  },
}
