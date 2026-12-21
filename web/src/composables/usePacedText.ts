import { onScopeDispose, ref, watch, type Ref } from 'vue'
import { prefersReducedMotion } from '../ui/streamingMarkdown.ts'

const PACE_STEP_MS = 28
const PACE_DRAIN_MS = 200
const INITIAL_PACE_MAX_CHARS = 120
const INITIAL_VISIBLE_CHARS = 3
const MAX_PACED_BACKLOG = 512
const MAX_PACED_DOCUMENT_CHARS = 4000

function documentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

export function advancePacedCursor(text: string, from: number, count: number): number {
  let cursor = Math.min(text.length, from + Math.max(1, count))
  // Never split a UTF-16 surrogate pair.
  if (cursor > from && cursor < text.length) {
    const code = text.charCodeAt(cursor - 1)
    if (code >= 0xd800 && code <= 0xdbff) cursor++
  }
  // Avoid pausing halfway through repeated inline/heading syntax markers like `**` or `##`.
  if (cursor > from && cursor < text.length) {
    const prev = text[cursor - 1]
    if ((prev === '*' || prev === '_' || prev === '`' || prev === '#') && text[cursor] === prev) {
      let extra = 0
      while (cursor < text.length && text[cursor] === prev && extra < 2) {
        cursor++
        extra++
      }
    }
  }
  return cursor
}

export interface PacedTextOptions {
  animateInitial?: boolean
}

export function usePacedText(source: () => string, streaming: () => boolean, options?: PacedTextOptions): Ref<string> {
  const canPace = () =>
    streaming()
    && !prefersReducedMotion()
    && !documentHidden()
    && typeof requestAnimationFrame === 'function'

  const initial = source()
  const paceInitial = options?.animateInitial !== false && canPace() && initial.length > INITIAL_VISIBLE_CHARS && initial.length <= INITIAL_PACE_MAX_CHARS
  const displayed = ref(paceInitial ? initial.slice(0, advancePacedCursor(initial, 0, INITIAL_VISIBLE_CHARS)) : initial)

  let frame = 0
  let lastStepAt = 0

  function stop() {
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    frame = 0
    lastStepAt = 0
  }

  function flushNow() {
    stop()
    const target = source()
    if (displayed.value !== target) displayed.value = target
  }

  function tick(now: number) {
    frame = 0
    const target = source()
    if (!canPace() || !target.startsWith(displayed.value)) {
      displayed.value = target
      lastStepAt = 0
      return
    }
    const remaining = target.length - displayed.value.length
    if (remaining <= 0) {
      lastStepAt = 0
      return
    }
    if (lastStepAt && now - lastStepAt < PACE_STEP_MS) {
      frame = requestAnimationFrame(tick)
      return
    }
    const dt = lastStepAt ? Math.min(80, Math.max(PACE_STEP_MS, now - lastStepAt)) : PACE_STEP_MS
    lastStepAt = now
    const chars = Math.max(2, Math.ceil((remaining / PACE_DRAIN_MS) * dt))
    const next = advancePacedCursor(target, displayed.value.length, chars)
    displayed.value = target.slice(0, next)
    if (next < target.length) {
      frame = requestAnimationFrame(tick)
    } else {
      lastStepAt = 0
    }
  }

  function ensureRunning() {
    if (!frame && typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(tick)
    }
  }

  if (paceInitial) ensureRunning()

  watch([source, streaming], ([next, isStreaming]) => {
    if (!isStreaming || !canPace()) {
      flushNow()
      return
    }
    if (!next.startsWith(displayed.value) || next.length > MAX_PACED_DOCUMENT_CHARS || next.length - displayed.value.length > MAX_PACED_BACKLOG) {
      flushNow()
      return
    }
    if (next.length > displayed.value.length) ensureRunning()
  }, { flush: 'sync' })

  const onVisibility = () => {
    if (documentHidden()) flushNow()
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility)
  }

  onScopeDispose(() => {
    stop()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  })

  return displayed
}
