import type { InjectionKey, ObjectDirective } from 'vue'
import { prefersReducedMotion } from '../ui/streamingMarkdown.ts'

export type LiveEntryKind = 'user' | 'step' | 'card' | 'footer' | 'meta' | 'status'

export const LIVE_ENTER_ATTR = 'data-vista-live-enter'
export const LIVE_ENTER_SETTLE_MS = 420

export interface LiveEntryTracker {
  readonly armed: boolean
  readonly watermark: number
  reset: (options?: { immediate?: boolean }) => void
  arm: (maxSequence: number) => void
  markWelcomeSend: () => void
  claim: (key: string, sequence: number, kind: LiveEntryKind) => LiveEntryKind | ''
}

export interface LiveEntryBinding {
  tracker?: LiveEntryTracker
  key: string
  sequence?: number
  kind: LiveEntryKind
  enabled?: boolean
}

export const liveEntryTrackerKey: InjectionKey<LiveEntryTracker> = Symbol('vista-live-entry-tracker')

export function liveEntryClass(kind: LiveEntryKind): string {
  return `vista-live-enter-${kind}`
}

export function createLiveEntryTracker(): LiveEntryTracker {
  let armed = false
  let watermark = 0
  let pendingWelcomeSend = false
  const seen = new Set<string>()

  return {
    get armed() { return armed },
    get watermark() { return watermark },
    markWelcomeSend() {
      pendingWelcomeSend = true
    },
    reset(options) {
      seen.clear()
      watermark = 0
      if (options?.immediate || pendingWelcomeSend) {
        pendingWelcomeSend = false
        armed = true
      } else {
        armed = false
      }
    },
    arm(maxSequence: number) {
      if (armed) return
      if (Number.isFinite(maxSequence) && maxSequence > watermark) {
        watermark = maxSequence
      }
      armed = true
    },
    claim(key: string, sequence: number, kind: LiveEntryKind): LiveEntryKind | '' {
      if (!key) return ''
      if (seen.has(key)) return ''
      seen.add(key)
      const seq = Number.isFinite(sequence) && sequence > 0 ? sequence : 0
      if (!armed) {
        if (seq > watermark) watermark = seq
        return ''
      }
      if (seq > 0 && seq <= watermark) {
        return ''
      }
      return kind
    },
  }
}

type ActiveEntry = {
  className: string
  timer: ReturnType<typeof setTimeout> | undefined
  onEnd: () => void
}

const activeEntries = new WeakMap<HTMLElement, ActiveEntry>()

export function clearLiveEntry(el: HTMLElement) {
  const active = activeEntries.get(el)
  if (!active) return
  if (active.timer !== undefined) clearTimeout(active.timer)
  el.removeEventListener?.('animationend', active.onEnd)
  el.classList.remove(active.className)
  el.removeAttribute(LIVE_ENTER_ATTR)
  activeEntries.delete(el)
}

export function applyLiveEntry(el: HTMLElement, binding?: LiveEntryBinding) {
  if (!binding || binding.enabled === false || !binding.tracker) return
  const kind = binding.tracker.claim(binding.key, binding.sequence ?? 0, binding.kind)
  if (!kind || prefersReducedMotion()) return
  clearLiveEntry(el)
  const className = liveEntryClass(kind)
  const onEnd = () => clearLiveEntry(el)
  el.classList.add(className)
  el.setAttribute(LIVE_ENTER_ATTR, kind)
  el.addEventListener?.('animationend', onEnd, { once: true })
  const timer = setTimeout(onEnd, LIVE_ENTER_SETTLE_MS)
  activeEntries.set(el, { className, timer, onEnd })
}

// Add the enter animation class before first paint so live rows fade in from
// opacity 0 without a 1-frame flash, and clean up immediately on animationend
// so no lingering transform containing block remains.
export const vLiveEnter: ObjectDirective<HTMLElement, LiveEntryBinding | undefined> = {
  beforeMount(el, binding) {
    applyLiveEntry(el, binding.value)
  },
  unmounted(el) {
    clearLiveEntry(el)
  },
}
