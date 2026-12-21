import { ref, type InjectionKey, type ObjectDirective } from 'vue'
import { prefersReducedMotion } from '../ui/streamingMarkdown.ts'

export type LiveEntryKind = 'user' | 'step' | 'card' | 'footer' | 'meta' | 'status'

export const LIVE_ENTER_ATTR = 'data-vista-live-enter'
export const LIVE_ENTER_SETTLE_MS = 420

export const DEFAULT_MAX_TRACKED_ENTRIES = 2048
export const DEFAULT_MAX_TRACKED_STREAMS = 512

export interface LiveEntryTracker {
  readonly armed: boolean
  readonly watermark: number
  reset: (options?: { immediate?: boolean }) => void
  arm: (maxSequence: number) => void
  markWelcomeSend: () => void
  claim: (key: string, sequence: number, kind: LiveEntryKind) => LiveEntryKind | ''
  claimStream: (key: string, sequence?: number) => boolean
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

export interface LiveEntryTrackerOptions {
  maxEntries?: number
  maxStreams?: number
}

export function createLiveEntryTracker(options?: LiveEntryTrackerOptions): LiveEntryTracker {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_TRACKED_ENTRIES)
  const maxStreams = Math.max(1, options?.maxStreams ?? DEFAULT_MAX_TRACKED_STREAMS)
  const armed = ref(false)
  let watermark = 0
  let streamWatermark = 0
  let pendingWelcomeSend = false
  const seenEntries = new Map<string, number>()
  const seenStreams = new Map<string, number>()

  function recordSeen(map: Map<string, number>, limit: number, key: string, seq: number, onEvict: (evictedSeq: number) => void) {
    map.set(key, seq)
    if (map.size > limit) {
      const oldest = map.entries().next().value
      if (oldest) {
        map.delete(oldest[0])
        if (oldest[1] > 0) onEvict(oldest[1])
      }
    }
  }

  return {
    get armed() { return armed.value },
    get watermark() { return watermark },
    markWelcomeSend() {
      pendingWelcomeSend = true
    },
    reset(options) {
      seenEntries.clear()
      seenStreams.clear()
      watermark = 0
      streamWatermark = 0
      if (options?.immediate || pendingWelcomeSend) {
        pendingWelcomeSend = false
        armed.value = true
      } else {
        armed.value = false
      }
    },
    arm(maxSequence: number) {
      if (armed.value) return
      if (Number.isFinite(maxSequence) && maxSequence > watermark) {
        watermark = maxSequence
      }
      armed.value = true
    },
    claim(key: string, sequence: number, kind: LiveEntryKind): LiveEntryKind | '' {
      if (!key) return ''
      if (seenEntries.has(key)) return ''
      const seq = Number.isFinite(sequence) && sequence > 0 ? sequence : 0
      recordSeen(seenEntries, maxEntries, key, seq, evicted => {
        if (evicted > watermark) watermark = evicted
      })
      if (!armed.value) {
        if (seq > watermark) watermark = seq
        return ''
      }
      if (seq > 0 && seq <= watermark) {
        return ''
      }
      return kind
    },
    claimStream(key: string, sequence = 0): boolean {
      if (!key) return false
      if (seenStreams.has(key)) return false
      const seq = Number.isFinite(sequence) && sequence > 0 ? sequence : 0
      recordSeen(seenStreams, maxStreams, key, seq, evicted => {
        if (evicted > streamWatermark) streamWatermark = evicted
      })
      if (!armed.value) {
        if (seq > watermark) watermark = seq
        return false
      }
      if (seq > 0 && (seq <= watermark || seq <= streamWatermark)) {
        return false
      }
      return true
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
