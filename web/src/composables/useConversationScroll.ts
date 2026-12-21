import { computed, nextTick, onScopeDispose, onUpdated, provide, ref, shallowReactive, shallowRef, watch, type InjectionKey, type Ref, type WatchSource } from 'vue'
import { defaultRangeExtractor, measureElement, useVirtualizer, type Virtualizer } from '@tanstack/vue-virtual'
import { useScrollbarDrag } from './useScrollbarDrag'
import type { TimelineEntry, TimelineLayout } from '../state/conversationTimeline.ts'

export const timelineReadKey: InjectionKey<(key: string, pending: boolean) => void> = Symbol('timelineRead')

// Manual scrolling stays native. Geometry selects bodies to read and preserves
// the reader's anchor; only explicit navigation prepares a destination.
export function useConversationScroll(options: {
  element: Ref<HTMLElement | null>
  rows: Ref<TimelineEntry[]>
  session: WatchSource<string | undefined>
  prepared: Ref<boolean>
  openingReady?: Ref<boolean>
  seedRow?: (row: TimelineEntry) => boolean
  openingReply?: () => string | undefined
  readableSavedReply?: (row: TimelineEntry) => boolean
  rowReady?: (row: TimelineEntry) => boolean
  missing: Ref<Set<string>>
  paused: Ref<boolean>
  earlier: (signal?: AbortSignal) => Promise<unknown>
  hasNewer?: () => boolean
  newer?: (signal?: AbortSignal) => Promise<unknown>
  slidingWindow?: () => boolean
  viewportBudget?: boolean
}) {
  const { element, rows: available, paused } = options
  const hasMoreNewer = () => !!options.hasNewer?.()
  const useSlidingWindow = () => !!options.viewportBudget && !!options.slidingWindow?.()
  type Boundary = Pick<TimelineEntry, 'key' | 'sequence'>
  const first = shallowRef<Boundary>(), last = shallowRef<Boundary>()
  const earlierOpened = ref(false)
  const windowReady = ref(!options.viewportBudget)
  const seedExhausted = ref(false)
  const fittingSeed = computed(() => {
    const tail = available.value.at(-1)
    return !seedExhausted.value && !!tail && !!options.seedRow?.(tail)
  })
  const collapsedSizes = new Map<string, number>()
  let refit = !!options.viewportBudget
  let measuredWidth = 0
  let pageRead: { direction: number; controller: AbortController } | undefined
  let jumpRead: AbortController | undefined
  function cancelPageRead() {
    pageRead?.controller.abort()
    pageRead = undefined
  }
  function cancelJumpRead() {
    jumpRead?.abort()
    jumpRead = undefined
  }
  const knownOrder = computed(() => new Map(available.value.map((row, index) => [row.key, index])))
  function positionOf(mark: Boundary, edge: 'start' | 'end') {
    const index = knownOrder.value.get(mark.key)
    if (index !== undefined) return index + Number(edge === 'end')
    return available.value.findIndex(row => row.sequence > mark.sequence || row.sequence === mark.sequence && row.key.localeCompare(mark.key) >= 0)
  }
  const range = computed(() => {
    const count = available.value.length
    if (!options.viewportBudget || !count) return { start: 0, end: count }
    const position = last.value ? positionOf(last.value, 'end') : count
    const end = position > 0 ? position : count
    const start = first.value ? positionOf(first.value, 'start') : end - 1
    return { start: start >= 0 ? Math.min(start, end - 1) : end - 1, end }
  })
  const rows = computed<TimelineEntry[]>(previous => {
    const { start, end } = range.value
    const next = available.value.slice(start, end)
    return previous?.length === next.length && previous.every((row, index) => {
      const item = next[index]!
      return row.key === item.key && row.sequence === item.sequence && row.message === item.message && row.generation === item.generation
    }) ? previous : next
  })
  const pendingNewer = computed(() => range.value.end < available.value.length)
  const hasUnrenderedNewer = () => hasMoreNewer() || pendingNewer.value
  function tailStartIndex(all: readonly TimelineEntry[], minMessages = 4, maxRows = 24) {
    if (!all.length) return 0
    let messages = 0
    const floor = Math.max(0, all.length - maxRows)
    let index = all.length - 1
    for (; index > floor; index--) {
      if (all[index]!.message && ++messages >= minMessages) break
    }
    return index
  }
  function messageRowCount(list: readonly TimelineEntry[]) {
    let count = 0
    for (const row of list) if (row.message) count++
    return count
  }
  function bound(edge: typeof first, row: TimelineEntry | undefined) {
    if (edge.value?.key !== row?.key || edge.value?.sequence !== row?.sequence) edge.value = row && { key: row.key, sequence: row.sequence }
  }
  const following = ref(true)
  const atEnd = ref(true)
  const atStart = ref(true)
  const presented = ref(false)
  const jumpPhase = ref<'preparing' | 'scrolling' | null>(null)
  const location = shallowRef<{ controller: AbortController; followedEnd: boolean; keepEndWhileReading: boolean; key?: string; lost?: () => void }>()
  const resolvingLocation = computed(() => !!location.value && !location.value.key)
  const readingFromEnd = computed(() => !!location.value?.keepEndWhileReading && !location.value.key)
  type Anchor = { key: string; within: number }
  const preparation = shallowRef<{ from: Anchor; target: Anchor; start: number; end: number; follow: boolean; locate?: boolean; corrections?: number } | null>(null)
  const loading = computed(() => !presented.value || !!location.value || !!preparation.value || jumpPhase.value === 'preparing')
  const overscan = 6
  let readingAnchor: Anchor | undefined
  let readingAnchors: Anchor[] = []
  let compensatedOffset: number | undefined
  let programmaticOffset: number | undefined
  let layoutClampedOffset: number | undefined
  let applying = false
  const touching = ref(false)
  const motion = ref(false)
  const seeking = ref(false)
  let lastMovementAt = 0
  const measurements = shallowReactive(new Map<string, { start: number; size: number }>())
  const observedRows = new Set<HTMLElement>()
  const scrollOffset = ref(0)
  const viewportHeight = ref(0)
  const scrollHeight = ref(0)
  let rowObserver: ResizeObserver | undefined
  let measureFrame = 0
  const reads = shallowReactive(new Set<string>())
  const measurementRevision = ref(0), readRevision = ref(0)
  const indices = computed(() => new Map(rows.value.map((row, index) => [row.key, index])))
  let revealFrame = 0
  provide(timelineReadKey, (key, pending) => {
    if (reads.has(key) === pending) return
    if (pending) reads.add(key)
    else reads.delete(key)
    readRevision.value++
  })
  function clearMeasurements() { if (measurements.size) { measurements.clear(); measurementRevision.value++ } }
  let generation = 0
  let direction = 0
  let input = false
  let inputAtEnd = false
  let inputOffset = 0
  let inputEnd = 0
  let smoothCommand = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let viewportObserver: ResizeObserver | undefined
  let touchTarget: EventTarget | null = null
  let touchStartY: number | undefined
  let seekEarlierAtEdge = false

  function clearPreparation() {
    preparation.value = null
    applying = false
    cancelAnimationFrame(revealFrame)
  }
  function cancelDestination(restore = false) {
    const from = preparation.value?.locate ? preparation.value.from : undefined
    location.value?.controller.abort()
    location.value = undefined
    clearPreparation()
    if (restore && from && indices.value.has(from.key)) restoreAnchor(from)
  }
  function loseLocation() {
    const active = location.value
    if (!active) return
    restoreLocation(active.controller.signal)
    active.lost?.()
  }
  function takeControl() {
    compensatedOffset = undefined
    programmaticOffset = undefined
    layoutClampedOffset = undefined
    cancelDestination()
    cancelJumpRead()
    const offset = element.value?.scrollTop || 0
    if (!input) {
      direction = 0
      seekEarlierAtEdge = false
      updatePosition()
      inputAtEnd = atEnd.value
      inputOffset = offset
      lastMovementAt = 0
      inputEnd = Math.max(0, (element.value?.scrollHeight || 0) - (element.value?.clientHeight || 0))
    }
    jumpPhase.value = null
    rememberPosition()
    input = true
    motion.value = true
    following.value = false
    // Stop a smooth scroll before handing movement to the user.
    if (smoothCommand && element.value) scrollToOffset(element.value.scrollTop)
    smoothCommand = false
    scheduleIdle()
  }
  function scheduleIdle() {
    clearTimeout(idleTimer)
    // Input can precede the browser's scroll event. Only actual input/scroll
    // events renew ownership; measurements also describe layout
    // changes and must never end a gesture before that movement arrives.
    // This also releases wheel/keyboard input at an edge, which need not move.
    idleTimer = setTimeout(() => { if (!touching.value && !dragging.value) settle() }, 180)
  }
  function settle() {
    // A native thumb can move the DOM before its scroll event reaches us.
    // Process that offset before releasing input and possibly following the end.
    const offset = element.value?.scrollTop
    if (input && offset !== undefined && offset !== inputOffset) onScroll()
    clearTimeout(idleTimer)
    const reachedEnd = input && inputAtEnd
    // Publication resumes when motion ends. Capture the last measured reader
    // position before any buffered reply or output can change the geometry.
    if (input && !reachedEnd && !preparation.value && !location.value) measureVisible()
    input = false
    motion.value = false
    seeking.value = false
    if (preparation.value || location.value) return
    updatePosition()
    following.value = !seekEarlierAtEdge && !hasUnrenderedNewer() && (reachedEnd || atEnd.value)
    seekEarlierAtEdge = false
    const requested = direction
    void nextTick(() => { measureVisible(); syncEnd(); trimWindow(); maybePage(requested); queueMeasure() })
  }
  const scrollbar = useScrollbarDrag(element, takeControl, () => {
    // Pointerup can precede the last native scroll event.
    if (input) scheduleIdle()
  })
  const { dragging } = scrollbar
  watch([dragging, touching, motion], () => { paused.value = dragging.value || touching.value || motion.value }, { flush: 'sync' })

  // Keep the measured opening in normal flow. Once history grows, use one
  // size cache and render window for all messages and execution rows.
  const virtualized = ref(false)
  const padding = shallowRef({ start: 0, end: 0 })
  const keyOptions = computed(() => {
    const entries = virtualized.value ? rows.value : []
    return { count: entries.length, getItemKey: (index: number) => entries[index]!.key,
      estimateSize: (index: number) => {
        const row = entries[index]!
        const size = measurements.get(row.key)?.size
        if (size) return size
        if (!row.message) return 66
        const text = row.message.content
        const perLine = Math.max(24, Math.floor(measuredWidth / 9))
        const lines = Math.max(1, Math.ceil(text.length / perLine), text.split('\n', 24).length)
        return 78 + Math.min(24, lines) * 24
      } }
  })
  const windowing = useVirtualizer(computed(() => {
    const pending = preparation.value
    const target = location.value?.key
    const targetIndex = target ? indices.value.get(target) : undefined
    return {
      ...keyOptions.value, enabled: virtualized.value, getScrollElement: () => virtualized.value ? element.value : null,
      overscan, paddingStart: padding.value.start, paddingEnd: padding.value.end,
      // Vista is the sole owner of compensating and following scroll writes.
      anchorTo: 'start' as const, followOnAppend: false as const,
      scrollToFn: () => {},
      rangeExtractor: (visible: Parameters<typeof defaultRangeExtractor>[0]) => {
        const normal = defaultRangeExtractor(visible)
        if (!pending && targetIndex === undefined) return normal
        const result = new Set(normal)
        const start = pending?.start ?? targetIndex!, end = pending?.end ?? targetIndex!
        for (let index = Math.max(0, start - overscan); index <= Math.min(visible.count - 1, end + overscan); index++) result.add(index)
        return [...result].sort((a, b) => a - b)
      },
      measureElement: (node: HTMLElement, entry: ResizeObserverEntry | undefined, instance: Virtualizer<HTMLElement, HTMLElement>) => {
        const height = measureElement(node, entry, instance)
        const key = node.dataset.timelineKey
        if (key && height > 0 && !paused.value && !options.missing.value.has(key) && !node.querySelector('.trace-loading')) {
          const disclosure = node.dataset.timelineExpanded ? node.querySelector('.trace-step-details') : null
          collapsedSizes.set(key, Math.max(1, height - (disclosure?.getBoundingClientRect().height || 0)))
        }
        return height
      },
      onChange: () => {
        if (canKeepReadingPosition()) beforePaintMeasure()
        else queueMeasure()
      },
    }
  }))
  windowing.value.shouldAdjustScrollPositionOnItemSizeChange = () => false
  const virtualHeight = computed(() => virtualized.value ? windowing.value.getTotalSize() : 0)
  watch(() => !!options.viewportBudget && presented.value && (!refit || earlierOpened.value) && rows.value.length > 32, enabled => {
    if (enabled) virtualized.value = true
  }, { flush: 'sync' })
  watch(virtualized, enabled => {
    if (!enabled) return
    rowObserver?.disconnect()
    observedRows.clear()
    element.value?.querySelectorAll<HTMLElement>('[data-timeline-key]').forEach(measure)
    measureVisible()
  }, { flush: 'post' })

  const nativeLayouts = computed(() => rows.value.map((row, index) => ({ index, key: row.key,
    start: measurements.get(row.key)?.start ?? 0, size: measurements.get(row.key)?.size ?? 0 })))
  const measuredRows = computed(() => nativeLayouts.value.filter(row => measurements.has(row.key)))
  const layouts = computed<TimelineLayout[]>(() => {
    if (!virtualized.value) return nativeLayouts.value
    const instance = windowing.value, fast = seeking.value
    return instance.getVirtualItems().map(item => ({ index: item.index, key: String(item.key), start: item.start,
      size: fast ? item.size : instance.itemSizeCache.get(item.key) ?? measurements.get(String(item.key))?.size ?? 0,
      windowed: true, seeking: fast }))
  })
  function virtualLayoutAt(index: number) {
    const instance = windowing.value
    instance.getTotalSize() // Bring the layout cache up to date without measuring the DOM.
    return instance.measurementsCache[index]
  }
  function rowAt(offset: number) {
    if (virtualized.value) {
      const item = windowing.value.getVirtualItemForOffset(offset)
      return item ? { index: item.index, key: String(item.key), start: item.start, size: item.size } : undefined
    }
    const measured = measuredRows.value
    let lo = 0, hi = measured.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1, row = measured[mid]!
      if (row.start + row.size <= offset) lo = mid + 1
      else hi = mid
    }
    return measured[lo]
  }
  function rangeAt(offset: number) {
    const first = rowAt(offset)
    const last = rowAt(offset + Math.max(0, viewportHeight.value - 1))
    return { start: first?.index ?? 0, end: last?.index ?? first?.index ?? 0 }
  }
  function windowAt(start: number, end: number): TimelineLayout[] {
    if (!virtualized.value) return nativeLayouts.value.slice(start, end + 1)
    const instance = windowing.value
    instance.getTotalSize()
    return instance.measurementsCache.slice(start, end + 1).map(item => ({
      index: item.index, key: String(item.key), start: item.start, size: item.size,
    }))
  }
  function positioned() { return virtualized.value ? !!rows.value.length : !!measuredRows.value.length }
  const viewport = computed(() => {
    const { start, end } = rangeAt(scrollOffset.value)
    return positioned() ? windowAt(start, end) : []
  })
  const demand = computed(() => {
    const pending = preparation.value
    if (!pending && !positioned()) return []
    const { start, end } = pending ?? rangeAt(presented.value ? scrollOffset.value : Math.max(0, scrollHeight.value - viewportHeight.value))
    // The newest view needs its visible bodies, not the ones behind its
    // opening boundary. Look ahead while browsing or preparing a destination.
    const padding = pending || options.rowReady && (!options.viewportBudget || !resolvingLocation.value && (!following.value || earlierOpened.value)) ? overscan : 0
    return windowAt(Math.max(0, start - padding), end + padding)
  })
  function anchorAt(offset: number): Anchor | undefined {
    const item = rowAt(offset)
    return item ? { key: item.key, within: offset - item.start } : undefined
  }
  function readingAnchorAt(offset: number): Anchor | undefined {
    const item = rowAt(offset)
    if (!item) return
    const isPlaceholder = ({ key, index }: Pick<TimelineLayout, 'key' | 'index'>) => {
      const row = rows.value[index]
      return options.missing.value.has(key) || row?.step === '!status' && options.rowReady?.(row) === false
    }
    if (isPlaceholder(item)) {
      // A sliver of a loading row can sit above the visible text. Anchor the
      // text at its screen position, not a pixel inside the growing loader.
      const end = offset + viewportHeight.value
      const visible = windowAt(item.index + 1, rangeAt(offset).end).find(row => row.start < end && row.start + row.size > offset && !isPlaceholder(row))
      if (visible) return { key: visible.key, within: offset - visible.start }
    }
    return { key: item.key, within: offset - item.start }
  }
  function offsetFor(anchor: Anchor) {
    const row = virtualized.value ? virtualLayoutAt(indices.value.get(anchor.key) ?? -1) : measurements.get(anchor.key)
    return row ? Math.max(0, Math.min(row.start + Math.min(anchor.within, Math.max(0, row.size - 1)), endOffset())) : 0
  }
  function endOffset() {
    const view = element.value
    return view ? Math.max(0, view.scrollHeight - view.clientHeight) : 0
  }
  function scrollToOffset(top: number, options?: { behavior?: ScrollBehavior }) {
    const view = element.value
    if (!view) return
    const before = view.scrollTop
    view.scrollTo({ top, behavior: options?.behavior || 'auto' })
    scrollOffset.value = view.scrollTop
    if (view.scrollTop !== before) programmaticOffset = view.scrollTop
  }
  function scrollToEnd(options?: { behavior?: ScrollBehavior }) { scrollToOffset(endOffset(), options) }
  function ready(start: number, end: number) {
    const window = virtualized.value ? windowing.value.elementsCache : undefined
    return rows.value.slice(start, end + 1).every(item =>
      (window ? !!window.get(item.key)?.isConnected : measurements.has(item.key)) &&
        !options.missing.value.has(item.key) && !reads.has(item.key) && (options.rowReady?.(item) ?? true))
  }
  function captureReadingAnchors(top: number) {
    readingAnchor = readingAnchorAt(top) ?? readingAnchor
    const visible = viewport.value
    if (visible.length) readingAnchors = visible.map(row => ({ key: row.key, within: top - row.start }))
  }
  function rememberPosition() {
    if (presented.value && !preparation.value && !location.value && jumpPhase.value !== 'preparing') {
      captureReadingAnchors(element.value?.scrollTop || 0)
    }
  }
  function activeReadingAnchor(has: (key: string) => boolean): Anchor | undefined {
    if (readingAnchor && has(readingAnchor.key)) return readingAnchor
    return readingAnchors.find(anchor => has(anchor.key))
  }
  function restoreAnchor(from: Anchor) {
    const viewport = element.value
    if (!viewport) return
    if (virtualized.value) {
      const offset = offsetFor(from)
      if (indices.value.has(from.key) && Math.abs(viewport.scrollTop - offset) > 1) {
        const old = viewport.scrollTop
        scrollToOffset(offset)
        if (viewport.scrollTop !== old) compensatedOffset = viewport.scrollTop
      }
      return
    }
    const row = [...viewport.querySelectorAll<HTMLElement>('[data-timeline-key]')]
      .find(item => item.dataset.timelineKey === from.key)
    // Restore against the row's actual position in the flow.
    const raw = row ? viewport.scrollTop + row.getBoundingClientRect().top - viewport.getBoundingClientRect().top + from.within : offsetFor(from)
    const offset = Math.max(0, Math.min(raw, endOffset()))
    if (Math.abs(viewport.scrollTop - offset) > 1) scrollToOffset(offset)
  }
  function prepareDestination(offset: number, key?: string) {
    const from = readingAnchor ?? anchorAt(element.value?.scrollTop || 0)
    if (!from || preparation.value || !presented.value) return
    // Keep an explicit source identity. A rounded pixel offset at a row's
    // boundary can resolve to the preceding, still unmeasured row.
    const target = key ? { key, within: 0 } : anchorAt(offset)
    if (!target) return
    preparation.value = { from, target, ...rangeAt(offset), follow: following.value, locate: !!key }
    clearTimeout(idleTimer)
    input = false; smoothCommand = false; motion.value = false; touching.value = false; seeking.value = false
    releaseTouchTarget()
    scrollbar.finish()
    restoreAnchor(from)
  }
  function destinationReady(pending: NonNullable<typeof preparation.value>) {
    return ready(Math.max(0, pending.start - (pending.locate ? overscan : 0)),
      Math.min(rows.value.length - 1, pending.end + (pending.locate ? overscan : 0)))
  }
  function preservePreparationAnchor(pending: NonNullable<typeof preparation.value>) {
    // Once a windowed jump has moved toward the end, don't rewind to the
    // source just because the destination needs another layout pass.
    if (!virtualized.value || !pending.follow || jumpPhase.value !== 'scrolling') restoreAnchor(pending.from)
  }
  function finishPreparation(pending: NonNullable<typeof preparation.value>) {
    if (virtualized.value && pending.follow && !pending.locate &&
      (!element.value || endOffset() - element.value.scrollTop > 3 || !destinationReady(pending))) return false
    if (pending.locate) {
      const viewport = element.value
      const node = [...(viewport?.querySelectorAll<HTMLElement>('[data-timeline-key]') || [])].find(row => row.dataset.timelineKey === pending.target.key)
      if (!viewport || !node || !destinationReady(pending)) return false
      const box = node.getBoundingClientRect(), bounds = viewport.getBoundingClientRect()
      if (box.bottom <= bounds.top || box.top >= bounds.bottom) return false
      location.value = undefined
    }
    preparation.value = null
    applying = false
    // The browser position is the source of truth.
    updatePosition()
    following.value = !hasUnrenderedNewer() && (pending.follow || atEnd.value)
    rememberPosition()
    if (!pending.locate && direction) void maybePage(direction)
    if (refit && following.value && !earlierOpened.value) queueMeasure()
    return true
  }
  function updatePreparation() {
    if (!presented.value) return
    const target = location.value?.key
    // A rollback can remove a resolved target. Never scroll a stale index or
    // wait indefinitely for a row that cannot be mounted again.
    if (target && !indices.value.has(target)) { loseLocation(); return }
    if (applying) return
    cancelAnimationFrame(revealFrame)
    const pending = preparation.value
    if (!pending && location.value) {
      if (target) prepareDestination(offsetFor({ key: target, within: 0 }), target)
      else if (readingFromEnd.value && atEnd.value) readingAnchor = anchorAt(element.value?.scrollTop || 0) ?? readingAnchor
      return
    }
    if (pending) {
      const offset = pending.follow ? endOffset() : offsetFor(pending.target)
      const range = rangeAt(offset)
      if (range.start !== pending.start || range.end !== pending.end) {
        preparation.value = { ...pending, ...range }
        return
      }
      if (!destinationReady(pending)) return
      // Let the prepared rows reach the DOM before writing the scroll offset.
      revealFrame = requestAnimationFrame(() => { revealFrame = requestAnimationFrame(async () => {
        if (preparation.value !== pending) return
        const targetIndex = indices.value.get(pending.target.key)
        if (pending.locate && targetIndex === undefined) { loseLocation(); return }
        applying = true
        if (pending.locate) scrollToOffset(offsetFor(pending.target))
        else if (pending.follow) {
          if (jumpPhase.value === 'preparing') jumpPhase.value = 'scrolling'
          scrollToEnd()
        } else scrollToOffset(offsetFor(pending.target))
        await nextTick(); await frame(); await frame()
        if (preparation.value !== pending) return
        const windowedEnd = virtualized.value && pending.follow && !pending.locate
        const rangeNow = windowedEnd ? rangeAt(endOffset()) : pending.locate ? rangeAt(offsetFor(pending.target)) : pending
        const stable = rangeNow.start === pending.start && rangeNow.end === pending.end
        if (stable && finishPreparation(pending)) return
        // Rebuild the destination after a layout change. Only count corrections
        // where the measured range stayed stable but we could not reveal it.
        applying = false
        const corrections = stable && destinationReady(pending) ? (pending.corrections || 0) + 1 : 0
        if (corrections >= 3) {
          if (windowedEnd) {
            // A write can be dropped or clamped without another resize event.
            // Leave the jump available if the bounded attempts do not arrive.
            inspect()
            updatePosition()
            rememberPosition()
          } else loseLocation()
        } else preparation.value = { ...pending, start: rangeNow.start, end: rangeNow.end, corrections }
      }) })
      return
    }
  }
  watch([presented, paused, following, jumpPhase, preparation, location, indices, options.missing,
    readRevision, measurementRevision,
    () => demand.value.map(item => { const row = rows.value[item.index]; return !row || (options.rowReady?.(row) ?? true) }).join(),
    () => viewport.value.map(item => `${item.key}/${item.start}/${item.size}`).join('|')], updatePreparation, { flush: 'post' })
  // Button visibility follows the DOM position, not follow intent.
  function updatePosition() {
    const viewport = element.value
    scrollOffset.value = viewport?.scrollTop || 0
    viewportHeight.value = viewport?.clientHeight || 0
    atStart.value = !viewport || viewport.scrollTop <= 3
    atEnd.value = !viewport || viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 3
    // Arrival is a DOM fact, not follow intent or an earlier cached offset.
    if (viewport && !loading.value && jumpPhase.value === 'scrolling' && atEnd.value) {
      const range = rangeAt(viewport.scrollTop)
      if (ready(range.start, range.end)) {
        jumpPhase.value = null
        if (refit && following.value && !earlierOpened.value) queueMeasure()
      }
    }
  }
  function syncEnd() {
    if (!paused.value && jumpPhase.value !== 'preparing' && (following.value && !loading.value || presented.value && readingFromEnd.value)) {
      scrollToEnd({ behavior: smoothCommand ? 'smooth' : 'auto' })
      rememberPosition()
    }
  }
  const showJumpToLatest = computed(() => presented.value && !jumpPhase.value && ((!atEnd.value && (!following.value || loading.value)) || hasMoreNewer() || (!following.value && pendingNewer.value)))
  watch(scrollHeight, () => {
    // The native range can grow after a prepared jump already wrote its end.
    if (applying && preparation.value?.follow && !smoothCommand) scrollToEnd()
    else syncEnd()
  }, { flush: 'post' })
  function canKeepReadingPosition() {
    return presented.value && (!!readingAnchor || readingAnchors.length > 0) && !paused.value && !following.value && !preparation.value && !location.value && !jumpPhase.value && !applying
  }
  let waitingForPaint = false
  function beforePaintMeasure() {
    if (waitingForPaint) return
    waitingForPaint = true
    const current = generation
    // The virtualizer notifies from ResizeObserver before paint. Vue must
    // commit the new row offsets and sizer first, but an rAF would leave a
    // painted frame with the new geometry and the old scroll position.
    void nextTick(() => {
      waitingForPaint = false
      if (current === generation && canKeepReadingPosition()) measureVisible()
    })
  }
  function queueMeasure() {
    if (!measureFrame) measureFrame = requestAnimationFrame(() => { measureFrame = 0; measureVisible() })
  }
  function canFollowLive() {
    return presented.value && following.value && !paused.value && !loading.value && !preparation.value && !location.value && !jumpPhase.value && !smoothCommand
  }
  function measure(node: Element | null) {
    if (virtualized.value) {
      windowing.value.measureElement(node as HTMLElement | null)
      // Mounting at a cached height can make a destination ready without
      // changing virtual geometry or firing a size notification.
      if (preparation.value) measurementRevision.value++
      return
    }
    if (node instanceof HTMLElement && !observedRows.has(node)) {
      observedRows.add(node)
      rowObserver ||= new ResizeObserver(() => {
        if (canKeepReadingPosition() || canFollowLive()) measureVisible()
        else queueMeasure()
      })
      rowObserver.observe(node)
    }
    queueMeasure()
  }
  function fitViewport(view: HTMLElement) {
    if (!options.viewportBudget || !view.clientHeight || paused.value || location.value || preparation.value || jumpPhase.value === 'preparing') return
    const all = available.value, { start, end } = range.value
    if (!all.length) { windowReady.value = true; return }
    if (!last.value) bound(last, all[end - 1])
    // An empty conversation may already be presented when its first row
    // arrives. Give it a real start so a small append extends that range.
    if (!first.value) bound(first, all[start])
    if (presented.value && !following.value) { windowReady.value = true; return }
    if (end < all.length) {
      // Trace pages can add many steps after the reply. Do not mistake that
      // for a burst of Markdown bodies and replace the row just shown.
      const burst = all.length - end >= 8 && all.slice(end).filter(row => row.message).length >= 8
      if (!earlierOpened.value && (refit || burst)) {
        refit = true
        bound(last, all.at(-1)); bound(first, presented.value ? all[tailStartIndex(all)] : all.at(-1))
      } else bound(last, all[Math.min(end + 3, all.length - 1)])
      queueMeasure()
      return
    }
    if (earlierOpened.value || !refit) { refit = false; windowReady.value = true; return }
    let skippedPendingTrace = false
    const fitted = (row: TimelineEntry | undefined) => {
      bound(first, row)
      windowReady.value = true
      if (presented.value && !skippedPendingTrace) refit = false
    }
    // Probe at most one batch of previously unmeasured rows. Keep a complete oversized
    // newest row instead of truncating it or inventing a scrollbar spacer.
    const space = view.firstElementChild
    const style = space && getComputedStyle(space)
    const padding = (parseFloat(style?.paddingTop || '0') || 0) + (parseFloat(style?.paddingBottom || '0') || 0)
    const screen = Math.max(1, view.clientHeight - padding)
    const budget = Math.max(0, view.clientHeight * 2 - padding)
    const tail = all[end - 1]
    const readableTail = !fittingSeed.value && !!tail && !!options.readableSavedReply?.(tail)
    let total = 0, messages = 0
    for (let index = end - 1; index >= 0; index--) {
      const row = all[index]!
      const size = collapsedSizes.get(row.key)
      const missing = options.missing.value.has(row.key)
      if (!presented.value && fittingSeed.value && !options.seedRow?.(row)) {
        if (total >= screen) { fitted(all[index + 1]); return }
        // A taller viewport may outgrow the bounded seed. Keep the regular
        // opening path instead of blocking on multiple older executions.
        seedExhausted.value = true
      }
      if (!size || missing) {
        // Do not let a pending trace loader block filling the viewport with
        // already-loaded messages above it.
        if (!missing && row.step === '!status' && index >= start && (presented.value || readableTail)) {
          skippedPendingTrace = true
          total += measurements.get(row.key)?.size || 40
          continue
        }
        if (!presented.value && fittingSeed.value && total >= screen) { fitted(all[index + 1]); return }
        // A measured complete saved reply that already fills the viewport can
        // be read before related trace rows settle; shorter replies fill the screen first.
        if (!presented.value && readableTail && total >= screen) {
          fitted(all[index + 1]); return
        }
        // A cold body above the first readable screen must not hold that
        // screen. It remains available at the native earlier edge.
        if (!presented.value && missing && total >= screen) {
          fitted(all[index + 1]); return
        }
        // Keep the existing range while a mounted body is pending. Rows that
        // are already outside it can be measured on the next frame.
        if (index < start) bound(first, all[Math.max(0, index - 4)])
        return
      }
      const needSecondMessage = presented.value && messages < 2 && end - index <= 24
      if (total >= screen && total + size > budget && !needSecondMessage) {
        fitted(all[index + 1]); return
      }
      total += size
      if (row.message) messages++
      if (total >= budget && !(presented.value && messages < 2 && end - index < 24)) {
        fitted(row); return
      }
    }
    fitted(all[0])
  }
  watch(available, () => {
    if (!options.viewportBudget) return
    // A late trace or output index can change the opening tail after it was
    // measured. Present only after fitting the new rows, not the old window.
    if (!presented.value) windowReady.value = false
    if (!last.value && available.value.length) bound(last, available.value.at(-1))
    // If an output/trace index inserts many intermediate rows inside an
    // unbrowsed tail window, re-anchor to the tail instead of swallowing them all.
    if (following.value && !earlierOpened.value && !location.value && !preparation.value
      && range.value.end - range.value.start > 24) {
      bound(first, available.value[tailStartIndex(available.value)])
      refit = true
    }
    queueMeasure()
  }, { flush: 'sync' })
  function measureVisible() {
    const view = element.value
    if (!view) return
    const space = view.querySelector('.message-space')
    if (space) {
      const style = getComputedStyle(space)
      const start = parseFloat(style.paddingTop) || 0, end = parseFloat(style.paddingBottom) || 0
      if (padding.value.start !== start || padding.value.end !== end) padding.value = { start, end }
    }
    if (virtualized.value) {
      measuredWidth = view.clientWidth
      // Preserve the reader against the new size model without a DOM scan.
      const pending = preparation.value
      const anchor = canKeepReadingPosition() ? activeReadingAnchor(key => indices.value.has(key)) : undefined
      const keepAnchor = !!anchor
      if (!paused.value && !applying) {
        if (pending) preservePreparationAnchor(pending)
        else if (anchor) restoreAnchor(anchor)
      }
      scrollHeight.value = view.scrollHeight
      if (canFollowLive()) syncEnd()
      updatePosition()
      // Vue can replace a loader before ResizeObserver publishes its height.
      // Hold the reader's identity across both commits, not the pixel under
      // the new body while the virtual offsets are still from the old one.
      if (!keepAnchor) rememberPosition()
      fitViewport(view)
      return
    }
    const origin = view.getBoundingClientRect().top - view.scrollTop
    if (options.viewportBudget && measuredWidth !== view.clientWidth) {
      measuredWidth = view.clientWidth; collapsedSizes.clear()
    }
    let changed = false
    for (const row of observedRows) {
      if (!view.contains(row)) { observedRows.delete(row); rowObserver?.unobserve(row); continue }
      const key = row.dataset.timelineKey
      if (!key) continue
      const rect = row.getBoundingClientRect(), old = measurements.get(key), start = rect.top - origin
      if (options.viewportBudget && rect.height > 0 && !paused.value && !options.missing.value.has(key)
        && !row.querySelector('.trace-loading')) {
        const disclosure = row.dataset.timelineExpanded ? row.querySelector('.trace-step-details') : null
        const height = rect.height - (disclosure?.getBoundingClientRect().height || 0)
        if (height > 0) collapsedSizes.set(key, height)
      }
      if (rect.height > 0 && (!old || Math.abs(old.start - start) > .25 || Math.abs(old.size - rect.height) > .25)) {
        measurements.set(key, { start, size: rect.height }); changed = true
      }
    }
    for (const key of measurements.keys()) if (!indices.value.has(key)) { measurements.delete(key); changed = true }
    if (changed) {
      measurementRevision.value++
      const pending = preparation.value
      if (pending && !applying) preservePreparationAnchor(pending)
      else if (presented.value && !following.value && !paused.value && !pending && !location.value && !jumpPhase.value) {
        const anchor = activeReadingAnchor(key => measurements.has(key))
        if (anchor) restoreAnchor(anchor)
      }
    }
    scrollHeight.value = view.scrollHeight
    if (canFollowLive()) syncEnd()
    updatePosition()
    rememberPosition()
    fitViewport(view)
  }
  function syncLayoutClamp() {
    const view = element.value
    if (!view || input || paused.value || !following.value || loading.value || jumpPhase.value) return
    const end = endOffset()
    // A layout contraction (e.g. alert banner dismissed, composer shrunk, or
    // streamed draft shortened) synchronously clamps scrollTop downward and
    // enqueues an async trusted scroll event. Record the clamped offset before
    // later content grows scrollHeight and turns that queued event into a false
    // upward-scroll signal.
    if (view.scrollTop < scrollOffset.value && end - view.scrollTop <= 3) {
      layoutClampedOffset = view.scrollTop
      scrollOffset.value = view.scrollTop
      viewportHeight.value = view.clientHeight
    }
  }
  onUpdated(() => {
    syncLayoutClamp()
    if (canKeepReadingPosition()) beforePaintMeasure()
    else queueMeasure()
  })

  function rowBounds(index: number) {
    if (virtualized.value) {
      const item = virtualLayoutAt(index)
      return item ? { start: item.start, size: item.size } : undefined
    }
    const row = rows.value[index]
    return row ? measurements.get(row.key) : undefined
  }
  function computeTrimEnd(viewport: HTMLElement, bufferScreens = 1.1): TimelineEntry | undefined {
    if (!useSlidingWindow() || rows.value.length <= 6) return
    const visibleEnd = rangeAt(viewport.scrollTop).end
    const keepBottom = viewport.scrollTop + viewport.clientHeight + Math.max(viewport.clientHeight * bufferScreens, 700)
    let keepIndex = rows.value.length - 1
    while (keepIndex > visibleEnd + 1) {
      const box = rowBounds(keepIndex)
      if (!box || box.start <= keepBottom) break
      keepIndex--
    }
    return keepIndex < rows.value.length - 1 ? rows.value[keepIndex] : undefined
  }
  function computeTrimStart(viewport: HTMLElement, bufferScreens = 1.1): TimelineEntry | undefined {
    if (!useSlidingWindow() || rows.value.length <= 6) return
    const visibleStart = rangeAt(viewport.scrollTop).start
    const keepTop = viewport.scrollTop - Math.max(viewport.clientHeight * bufferScreens, 700)
    if (keepTop <= 0) return
    const firstBox = rowBounds(0)
    let keepIndex = 0
    while (keepIndex < Math.max(0, visibleStart - 1)) {
      const box = rowBounds(keepIndex)
      if (!box || box.start + box.size >= keepTop) break
      keepIndex++
    }
    if (keepIndex <= 0) return
    const keptBox = rowBounds(keepIndex)
    if (firstBox && keptBox && keptBox.start - firstBox.start < 240) return
    return rows.value[keepIndex]
  }
  function relaxVirtualizationIfCompact() {
    if (!virtualized.value || rows.value.length > 24 || paused.value || dragging.value || input || preparation.value || location.value) return
    windowing.value.measure()
    virtualized.value = false
    clearMeasurements()
    queueMeasure()
  }
  function trimWindow() {
    const viewport = element.value
    if (!useSlidingWindow() || !viewport || !presented.value || paused.value || dragging.value || input || preparation.value || location.value || jumpPhase.value) return
    if (following.value && !hasUnrenderedNewer()) {
      const trimmedFirst = computeTrimStart(viewport, 1.3)
      if (trimmedFirst) {
        bound(first, trimmedFirst)
        void nextTick(() => { relaxVirtualizationIfCompact(); syncEnd() })
      } else {
        relaxVirtualizationIfCompact()
      }
      return
    }
    const trimmedEnd = computeTrimEnd(viewport)
    const trimmedStart = computeTrimStart(viewport)
    if (trimmedStart) readingAnchor = readingAnchorAt(viewport.scrollTop) ?? readingAnchor
    if (trimmedStart) bound(first, trimmedStart)
    if (trimmedEnd) bound(last, trimmedEnd)
    if (trimmedStart || trimmedEnd) queueMeasure()
  }
  async function maybePage(requested: number) {
    const viewport = element.value
    if (!requested || !presented.value || preparation.value || location.value || jumpPhase.value || following.value || !viewport || pageRead) return
    const earlier = requested < 0
    const remaining = earlier ? viewport.scrollTop : endOffset() - viewport.scrollTop
    const threshold = options.viewportBudget ? Math.min(200, viewport.clientHeight / 2) : Math.max(240, viewport.clientHeight * 1.5)
    if (remaining >= threshold || !earlier && !hasUnrenderedNewer()) return
    if (options.viewportBudget && paused.value) return
    const pending = pageRead = { direction: requested, controller: new AbortController() }
    const { signal } = pending.controller
    if (earlier) { earlierOpened.value = true; refit = false }
    const edge = available.value[earlier ? range.value.start : range.value.end - 1]
    // Long single runs still reveal already-loaded trace rows one viewport at
    // a time. A network read is only needed at the actual data boundary.
    const atDataEdge = earlier ? !range.value.start : range.value.end >= available.value.length
    const sample = (earlier ? rows.value.slice(0, 8) : rows.value.slice(-8)).flatMap(row => collapsedSizes.get(row.key) ?? [])
    const average = sample.length ? sample.reduce((sum, size) => sum + size, 0) / sample.length : 80
    const count = Math.max(4, Math.min(24, Math.ceil(viewport.clientHeight / average)))
    try {
      if (atDataEdge && await (earlier ? options.earlier(signal) : options.newer?.(signal)) === false) return
      const expand = () => {
        if (signal.aborted || !edge || !options.viewportBudget) return false
        const index = knownOrder.value.get(edge.key)
        if (index === undefined) return false
        if (earlier) {
          if (index <= 0) return false
          const trimmedLast = computeTrimEnd(viewport)
          bound(first, available.value[Math.max(0, index - count)])
          if (trimmedLast) bound(last, trimmedLast)
          return true
        }
        if (index >= available.value.length - 1) return false
        const trimmedFirst = computeTrimStart(viewport)
        if (trimmedFirst) {
          captureReadingAnchors(viewport.scrollTop)
          bound(first, trimmedFirst)
        }
        bound(last, available.value[Math.min(available.value.length - 1, index + count)])
        return true
      }
      if (!expand()) {
        await nextTick()
        expand()
      }
    } finally {
      if (pageRead === pending) pageRead = undefined
    }
  }
  function aimPage(nextDirection: number) {
    direction = nextDirection
    if (pageRead && pageRead.direction !== direction) cancelPageRead()
  }
  function onScroll(event?: Event) {
    const previousOffset = scrollOffset.value
    const previousViewportHeight = viewportHeight.value
    updatePosition()
    const offset = scrollOffset.value
    const clampedHit = !input && layoutClampedOffset !== undefined && Math.abs(offset - layoutClampedOffset) <= 3
    const ownCorrection = !input && (
      offset === compensatedOffset
      || (programmaticOffset !== undefined && Math.abs(offset - programmaticOffset) <= 1)
      || clampedHit
    )
    compensatedOffset = undefined
    programmaticOffset = undefined
    layoutClampedOffset = undefined
    const viewportGrew = viewportHeight.value - previousViewportHeight
    const clampedByViewportGrowth = !input && following.value && viewportGrew > 0
      && offset < previousOffset && previousOffset - offset <= viewportGrew + 3
    if (clampedByViewportGrowth || (clampedHit && following.value && !atEnd.value)) {
      syncEnd()
      return
    }
    // A reply frame can scroll the list natively without a host wheel or
    // touch event. Detect movement at the follow boundary, not a growing
    // scroll range under an unchanged offset or a clamp to the new end.
    if (event?.isTrusted && !input && !ownCorrection && !paused.value && !loading.value && !jumpPhase.value
      && (following.value ? offset < previousOffset && !atEnd.value : !hasUnrenderedNewer() && offset > previousOffset && atEnd.value)) {
      navigate(Math.sign(offset - previousOffset))
    }
    if (!ownCorrection && offset !== previousOffset && (input || event?.isTrusted)) aimPage(Math.sign(offset - previousOffset))
    if (input && offset !== inputOffset) {
      const now = performance.now(), distance = Math.abs(offset - inputOffset)
      const height = Math.max(1, viewportHeight.value), elapsed = now - lastMovementAt
      seeking.value = virtualized.value && (distance >= height || (lastMovementAt > 0 && elapsed < 90
        && distance >= height / 4 && distance * 160 >= elapsed * height))
      lastMovementAt = now
      // Keep the gesture's original end across layout changes; only actual
      // movement away from it can cancel the reached-end intent.
      inputAtEnd = atEnd.value || offset > inputOffset && offset >= inputEnd - 3
      inputOffset = offset
    }
    if (!ownCorrection) rememberPosition()
    if (input) scheduleIdle()
    if (input || event?.isTrusted && !ownCorrection && offset !== previousOffset) void maybePage(direction)
  }
  function navigate(nextDirection: number) {
    if (!nextDirection || element.value?.classList.contains('usage-scroll-locked')) return
    takeControl()
    aimPage(nextDirection)
    if (options.viewportBudget && nextDirection < 0 && atStart.value) seekEarlierAtEdge = true
  }
  function onWheel(event: WheelEvent) {
    navigate(Math.sign(event.deltaY))
  }
  function releaseTouchTarget() {
    touchTarget?.removeEventListener('touchend', onTouchEnd as EventListener)
    touchTarget?.removeEventListener('touchcancel', onTouchEnd as EventListener)
    touchTarget = null
  }
  function onTouchStart(event: TouchEvent) {
    if (!touching.value) {
      // A touch can end on a row removed by conversation navigation.
      touchTarget = event.target
      touchStartY = event.touches[0]?.clientY
      touchTarget?.addEventListener('touchend', onTouchEnd as EventListener, { passive: true })
      touchTarget?.addEventListener('touchcancel', onTouchEnd as EventListener, { passive: true })
    }
    touching.value = true
    takeControl()
  }
  function onTouchMove(event: TouchEvent) {
    const y = event.touches[0]?.clientY
    if (y === undefined || touchStartY === undefined || Math.abs(y - touchStartY) <= 10) return
    // Touch movement at a native edge need not change scrollTop.
    const nextDirection = Math.sign(touchStartY - y)
    aimPage(nextDirection)
    if (options.viewportBudget && atStart.value && nextDirection < 0) seekEarlierAtEdge = true
    touchStartY = y
  }
  function onTouchEnd(event?: TouchEvent) {
    if (event?.touches.length) return
    touchStartY = undefined
    releaseTouchTarget()
    touching.value = false
    scheduleIdle()
  }
  function onBlur() { if (touching.value) onTouchEnd() }
  window.addEventListener('blur', onBlur)
  function onKeyDown(event: KeyboardEvent) {
    const target = event.target instanceof Element ? event.target : null
    if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
      || target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="combobox"]')
      || event.key === ' ' && target?.closest('button, a[href], summary, [role="button"]')) return
    navigate(['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey ? -1 : 1)
  }
  function inspect() {
    cancelDestination()
    cancelPageRead()
    cancelJumpRead()
    jumpPhase.value = null
    following.value = false
    if (smoothCommand && element.value) scrollToOffset(element.value.scrollTop)
    smoothCommand = false
  }
  function beginLocation(opening: boolean) {
    const followedEnd = location.value?.followedEnd ?? following.value
    updatePosition()
    // Keep the opening/latest reply readable while the source index is held.
    // Presentation may precede the opening layout's actual arrival at the end.
    // Stop keeping the end as soon as there is a real destination to prepare.
    const keepEndWhileReading = readingFromEnd.value || followedEnd && (opening || !presented.value || atEnd.value)
    if (keepEndWhileReading) readingAnchor = anchorAt(element.value?.scrollTop || 0) ?? readingAnchor
    inspect()
    clearTimeout(idleTimer)
    input = false; motion.value = false; seeking.value = false
    const controller = new AbortController()
    location.value = { controller, followedEnd, keepEndWhileReading }
    if (keepEndWhileReading) syncEnd()
    return controller.signal
  }
  function restoreLocation(signal: AbortSignal) {
    const active = location.value
    if (!active || active.controller.signal !== signal) return
    cancelDestination(true)
    // The attempt must not turn a reader who was following the latest reply
    // into an older-history reader when late trace measurements arrive.
    if (active.followedEnd) follow()
  }
  function revealLocation(signal: AbortSignal, key: string, lost: () => void) {
    const pending = location.value
    if (!pending || pending.controller.signal !== signal) return false
    if (options.viewportBudget) {
      const index = knownOrder.value.get(key)
      if (index === undefined) return false
      earlierOpened.value = true; refit = false
      windowReady.value = true
      if (index < range.value.start) bound(first, available.value[index])
      if (index >= range.value.end) bound(last, available.value[index])
    }
    if (!indices.value.has(key)) return false
    location.value = { ...pending, key, lost }
    return true
  }
  function onPointerDown(event: PointerEvent) {
    scrollbar.pointerDown(event)
    if ((event.target as Element | null)?.closest('.run-trace')) inspect()
  }
  function follow(behavior: ScrollBehavior | null = 'auto', preserveLocation = false) {
    cancelPageRead()
    cancelJumpRead()
    if (preserveLocation) clearPreparation()
    else cancelDestination()
    jumpPhase.value = null
    clearTimeout(idleTimer)
    input = false; motion.value = false; seeking.value = false
    following.value = !location.value
    smoothCommand = behavior === 'smooth'
    if (behavior) scrollToEnd({ behavior })
  }
  function jump() {
    const viewport = element.value
    if (!viewport || jumpPhase.value !== 'preparing') return
    // A newly published reply can be in the DOM before ResizeObserver fires.
    // Resolve the end against those real rows before issuing a scroll write.
    measureVisible()
    const end = endOffset()
    const target = rangeAt(end)
    if (virtualized.value || !ready(target.start, target.end)) {
      prepareDestination(end)
      if (preparation.value) return
    }
    // Budget at most one second at three viewport heights per second. Native
    // smooth scrolling is only a short transition, not a backlog playback.
    const short = end - viewport.scrollTop <= viewport.clientHeight * 3
    const uninterrupted = ready(rangeAt(viewport.scrollTop).start, target.end)
    follow(!refit && short && uninterrupted && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto')
    jumpPhase.value = 'scrolling'
    updatePosition()
  }
  // Prepare the destination before moving. An early automatic scroll would
  // bypass the later smooth journey and make user interruption ineffective.
  function beginJump() {
    follow(null)
    jumpRead = new AbortController()
    jumpPhase.value = 'preparing'
    return jumpRead.signal
  }
  function showLatest() {
    if (jumpPhase.value === 'preparing' && options.viewportBudget && pendingNewer.value) bound(last, available.value.at(-1))
  }
  function resetWindow(focusKey?: string) {
    if (virtualized.value) {
      windowing.value.measure()
      virtualized.value = false
    }
    clearMeasurements()
    collapsedSizes.clear()
    readingAnchor = undefined
    readingAnchors = []
    compensatedOffset = undefined
    programmaticOffset = undefined
    layoutClampedOffset = undefined
    cancelPageRead()
    earlierOpened.value = !!focusKey
    refit = !!options.viewportBudget && !focusKey
    windowReady.value = !options.viewportBudget || !!focusKey
    const all = available.value
    if (!all.length) {
      first.value = undefined
      last.value = undefined
      return
    }
    if (focusKey) {
      const index = knownOrder.value.get(focusKey)
      if (index !== undefined) {
        const beforeRows = useSlidingWindow() ? 3 : 4
        const afterRows = useSlidingWindow() ? 12 : 24
        bound(first, all[Math.max(0, index - beforeRows)])
        bound(last, all[Math.min(all.length - 1, index + afterRows)])
      } else {
        bound(first, all[0])
        bound(last, all.at(-1))
      }
    } else {
      bound(first, all[tailStartIndex(all)])
      bound(last, all.at(-1))
    }
    queueMeasure()
  }
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  let presenting: number | undefined
  let refitWhenOpeningReady = false
  async function present() {
    if (!options.prepared.value || presented.value || presenting === generation) return
    const current = presenting = generation
    await nextTick()
    if (current !== generation) return
    const reply = options.openingReply?.()
    const replyIndex = reply ? knownOrder.value.get(reply) : undefined
    const openingTail = available.value.at(-1)
    // Reuse the reader's destination path without requesting earlier history.
    if (reply && replyIndex !== undefined && openingTail && !location.value && following.value && !input && !paused.value && !jumpPhase.value
      && reply !== openingTail.key && openingTail.sequence > available.value[replyIndex]!.sequence
      && !(openingTail.step === '!status' && options.rowReady?.(openingTail) === false)) {
      const signal = beginLocation(true)
      if (!revealLocation(signal, reply, () => {})) restoreLocation(signal)
    }
    // A source can be clicked before the initial history has been presented.
    follow('auto', true)
    await frame()
    if (current !== generation) return
    measureVisible()
    await nextTick()
    await frame()
    if (current !== generation) return
    follow('auto', true)
    presenting = undefined
    const tail = rows.value.at(-1)
    const readable = !fittingSeed.value && !location.value && tail && options.readableSavedReply?.(tail) && viewport.value.some(row => row.key === tail.key)
    if ((!windowReady.value && !location.value) || !readable && options.openingReady &&
      (!options.openingReady.value || viewport.value.some(item => options.missing.value.has(String(item.key))))) return
    refitWhenOpeningReady = !!readable && options.openingReady?.value === false
    // A complete seed can run out before covering a tall viewport. Readiness
    // may already be true, so there is no later transition to resume fitting.
    const view = element.value
    const space = view?.querySelector('.message-space')
    refit = !!(options.viewportBudget && !refitWhenOpeningReady && range.value.start > 0
      && view && space && (space.getBoundingClientRect().height < view.clientHeight * 2 - 1 || messageRowCount(rows.value) < 2))
    presented.value = true
    if (refit) queueMeasure()
    readingAnchor = anchorAt(element.value?.scrollTop || 0)
  }
  watch([options.prepared, () => options.openingReady?.value, options.missing, windowReady, fittingSeed], () => { void present() }, { immediate: true, flush: 'post' })
  watch(() => options.openingReady?.value, ready => {
    if (!ready || !refitWhenOpeningReady) return
    refitWhenOpeningReady = false
    if (following.value && !earlierOpened.value && !location.value) {
      refit = !!options.viewportBudget
      queueMeasure()
    }
  })
  watch(options.session, () => {
    generation++
    presented.value = false
    if (virtualized.value) windowing.value.measure()
    virtualized.value = false
    refitWhenOpeningReady = false
    seedExhausted.value = false
    cancelDestination()
    cancelPageRead(); cancelJumpRead()
    first.value = undefined; last.value = undefined; earlierOpened.value = false
    seekEarlierAtEdge = false; touchStartY = undefined
    refit = !!options.viewportBudget
    windowReady.value = !options.viewportBudget
    collapsedSizes.clear()
    readingAnchor = undefined
    readingAnchors = []
    compensatedOffset = undefined
    programmaticOffset = undefined
    layoutClampedOffset = undefined
    jumpPhase.value = null
    clearMeasurements()
    reads.clear()
    following.value = true
    atEnd.value = true
    clearTimeout(idleTimer)
    releaseTouchTarget()
    input = false; touching.value = false; motion.value = false; seeking.value = false
    smoothCommand = false
    scrollbar.finish()
    void nextTick(present)
  }, { flush: 'sync' })
  watch(paused, value => { if (!value) void nextTick(measureVisible) }, { flush: 'post' })
  watch(element, viewport => {
    viewportObserver?.disconnect()
    if (!viewport) return
    viewportObserver = new ResizeObserver(() => { syncLayoutClamp(); measureVisible(); syncEnd(); updatePosition() })
    viewportObserver.observe(viewport)
    measureVisible()
  }, { flush: 'post' })
  function refitOnResize() { if (options.viewportBudget && !earlierOpened.value) { refit = true; queueMeasure() } }
  window.addEventListener('resize', refitOnResize)
  onScopeDispose(() => { generation++; cancelDestination(); cancelPageRead(); cancelJumpRead(); clearTimeout(idleTimer); releaseTouchTarget(); window.removeEventListener('blur', onBlur); window.removeEventListener('resize', refitOnResize); viewportObserver?.disconnect(); rowObserver?.disconnect(); cancelAnimationFrame(measureFrame) })
  return { rows, layouts, viewport, demand, presented, fittingSeed, loading, following, resolvingLocation, atStart, showJumpToLatest, dragging,
    virtualized, virtualHeight, measure, follow, beginJump, showLatest, resetWindow, jump, inspect, beginLocation, revealLocation, restoreLocation, onScroll, onWheel, onTouchStart, onTouchMove, onTouchEnd, onPointerDown, onKeyDown }
}
