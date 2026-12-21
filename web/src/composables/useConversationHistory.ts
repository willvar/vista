import { computed, hasInjectionContext, inject, nextTick, onScopeDispose, ref, shallowRef, watch, type InjectionKey, type Ref } from 'vue'
import { displayBodyVersion as bodyVersion, displayOutputKey, needsFullDisplayText } from '@vista/client'
import type { ConversationItem, DisplayBody } from '@vista/client'

export const historyReadKey: InjectionKey<(key: symbol, pending: boolean) => void> = Symbol('historyReads')
export function useHistoryRead(loading: Ref<boolean>) {
  const report = hasInjectionContext() ? inject(historyReadKey, undefined) : undefined
  if (!report) return
  const key = Symbol()
  watch(loading, value => report(key, value), { immediate: true, flush: 'sync' })
  onScopeDispose(() => report(key, false))
}

// This is a preparation batch, never a display page: committed records remain
// in the continuous timeline when another batch is prepared above them.
const batchSize = 20
const maxBodies = 32
const maxBodyBytes = 8 * 1024 * 1024
// Cache complete referenced text too, so releasing its source buffer preserves
// the prepared body and the existing bounded eviction behavior.
function needsBody(item: ConversationItem) { return !!item.mainOutput || (item.outputTurn || 0) > 0 && (item.outputBytes || 0) > 0 }
function sameFields(left: object, right: object, omitted: readonly string[]) {
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>
  return Object.keys(a).every(key => omitted.includes(key) || a[key] === b[key])
    && Object.keys(b).every(key => omitted.includes(key) || key in a)
}
function preview(item: ConversationItem): ConversationItem {
  // Only presentation previews are shortened. Original model output remains
  // durable and is read in full again when an evicted row enters the viewport.
  return { ...item, content: item.content.slice(0, 8192), mainOutput: item.mainOutput
    ? { ...item.mainOutput, content: '', deltas: [], loaded: false } : undefined }
}
export function useConversationHistory(options: {
  items: Ref<ConversationItem[]>
  session: () => string | undefined
  revision: Ref<number>
  synchronized: () => boolean
  paused: () => boolean
  output: (item: ConversationItem, retry?: boolean) => Promise<ReadonlyMap<string, DisplayBody> | undefined>
  text: (item: ConversationItem) => string
  release?: (item: ConversationItem) => void
  hasOlder: () => boolean
  older: (signal?: AbortSignal) => Promise<boolean | void>
  hasNewer?: () => boolean
  newer?: (signal?: AbortSignal) => Promise<boolean | void>
}) {
  const start = ref<number>()
  const items = shallowRef<ConversationItem[]>([])
  const prepared = ref(false)
  const loading = ref(false)
  const failure = ref('')
  const prepending = ref(false)
  const appending = ref(false)
  const missing = ref(new Set<string>())
  const failed = new Map<string, string>()
  const bodyRequests = new Map<string, Promise<void>>()
  const bodies = new Map<string, { version: string; text: string }>()
  let bodyBytes = 0
  let sourceChanged = true
  const changedBodies = new Set<string>()
  const positions = new Map<string, number>()
  let visible = new Set<string>()
  const candidates = computed(() => start.value === undefined ? [] : options.items.value.filter(item => item.displaySequence >= start.value!))
  const candidatesByKey = computed(() => new Map(candidates.value.map(item => [item.displayKey, item])))
  const hasEarlier = computed(() => options.hasOlder() || start.value !== undefined && options.items.value.some(item => item.displaySequence < start.value!))
  const hasLater = computed(() => !!options.hasNewer?.())
  let generation = 0
  let disposed = false
  let request: Promise<void> | undefined
  let olderRequest: { pending: Promise<false | void>; signal?: AbortSignal } | undefined
  let newerRequest: { pending: Promise<false | void>; signal?: AbortSignal } | undefined
  let changed = false
  let initialized = false
  let sessionIdentity: string | undefined
  let opening = true

  function removeBody(key: string) {
    const body = bodies.get(key)
    if (!body) return
    bodies.delete(key)
    bodyBytes -= body.text.length * 2
    changedBodies.add(key)
  }
  function trim() {
    for (const [key] of bodies) {
      if (bodies.size <= maxBodies && bodyBytes <= maxBodyBytes) break
      if (!visible.has(key)) removeBody(key)
    }
  }
  function project(item: ConversationItem, previous?: ConversationItem): ConversationItem {
    const large = needsBody(item)
    if (!large) {
      if (previous && sameFields(item, previous, [])) return previous
      return { ...item, content: options.text(item) }
    }
    const body = bodies.get(item.displayKey)
    const content = body?.version === bodyVersion(item) ? body.text : needsFullDisplayText(item) ? item.content.slice(0, 8192) : item.content
    const output = item.mainOutput, oldOutput = previous?.mainOutput
    const sameOutput = output && oldOutput ? sameFields(output, oldOutput, ['content', 'deltas', 'loaded']) : output === oldOutput
    if (previous && previous.content === content && sameOutput && sameFields(item, previous, ['content', 'mainOutput'])) return previous
    return { ...preview(item), content }
  }
  function publish() {
    if (disposed || options.paused() || !options.synchronized() || start.value === undefined) return
    trim()
    if (sourceChanged || changedBodies.size) {
      const previous = items.value
      const absent = sourceChanged ? new Set<string>() : new Set(missing.value)
      const update = (item: ConversationItem, old?: ConversationItem) => {
        if (needsFullDisplayText(item) && bodies.get(item.displayKey)?.version !== bodyVersion(item)
          && failed.get(item.displayKey) !== bodyVersion(item)) absent.add(item.displayKey)
        else absent.delete(item.displayKey)
        return project(item, old)
      }
      let next = previous
      if (sourceChanged) {
        const oldByKey = new Map(previous.map(item => [item.displayKey, item]))
        positions.clear()
        next = candidates.value.map((item, index) => {
          positions.set(item.displayKey, index)
          return update(item, oldByKey.get(item.displayKey))
        })
        for (const key of bodies.keys()) if (!positions.has(key)) removeBody(key)
        for (const key of failed.keys()) if (!positions.has(key)) failed.delete(key)
      } else {
        // Visibility changes affect only evicted/rehydrated bodies, not every
        // message already prepared in the continuous history.
        for (const key of changedBodies) {
          const index = positions.get(key), source = candidatesByKey.value.get(key)
          if (index === undefined || !source) continue
          const row = update(source, previous[index])
          if (row === previous[index]) continue
          if (next === previous) next = previous.slice()
          next[index] = row
        }
      }
      if (next !== previous && (next.length !== previous.length || next.some((item, index) => item !== previous[index]))) items.value = next
      if (absent.size !== missing.value.size || [...absent].some(key => !missing.value.has(key))) missing.value = absent
      sourceChanged = false
      changedBodies.clear()
    }
    prepared.value = true
    prepending.value = false
  }
  function cacheGroup(group: ConversationItem[], requested: Map<string, string>, texts?: ReadonlyMap<string, DisplayBody>) {
    let stale = false
    for (const item of group) {
      const latest = candidatesByKey.value.get(item.displayKey)
      if (!latest) continue
      const version = bodyVersion(latest)
      const body = texts?.get(item.displayKey)
      if (body && body.version !== version || !texts && requested.get(item.displayKey) !== version) {
        stale = true
        continue
      }
      removeBody(item.displayKey)
      if (body) {
        failed.delete(item.displayKey)
        bodies.set(item.displayKey, body)
        bodyBytes += body.text.length * 2
      } else {
        if (texts) failed.delete(item.displayKey)
        else failed.set(item.displayKey, version)
      }
      changedBodies.add(item.displayKey)
    }
    // All fragments must retain their text before the shared source is released.
    if (texts && group.length && group.every(item => bodies.get(item.displayKey)?.version === bodyVersion(item))) options.release?.(group[0]!)
    return stale
  }
  function prepareBody(item: ConversationItem, retry = false): Promise<void> {
    const latest = candidatesByKey.value.get(item.displayKey)
    if (!latest || disposed) return Promise.resolve()
    const current = generation, key = displayOutputKey(latest)
    const pending = bodyRequests.get(key)
    if (pending) return pending
    const requested = new Map(candidates.value.filter(row => displayOutputKey(row) === key).map(row => [row.displayKey, bodyVersion(row)]))
    let stale = false
    const reading = (latest.mainOutput || needsFullDisplayText(latest) ? options.output(latest, retry)
      : Promise.resolve(new Map([[latest.displayKey, { version: bodyVersion(latest), text: options.text(latest) }]]))).then(texts => {
      if (disposed || current !== generation) return
      stale = cacheGroup(candidates.value.filter(row => displayOutputKey(row) === key), requested, texts)
      if (stale) changed = true
      publish()
    }).finally(() => {
      if (bodyRequests.get(key) === reading) bodyRequests.delete(key)
      if (stale && !disposed && current === generation) void prepare()
    })
    // Share ownership transfer as well as the HTTP read. A second consumer
    // must never cache text after the first has released its source buffer.
    bodyRequests.set(key, reading)
    return reading
  }
  function retry(item: ConversationItem) { return prepareBody(item, true) }
  function prepare(): Promise<void> {
    if (!options.session() || !options.synchronized()) return Promise.resolve()
    // Publish the recent window immediately. Only the bodies in the measured
    // viewport (or its prepared destination) need to be hydrated.
    if (start.value === undefined) start.value = options.items.value.slice(-batchSize)[0]?.displaySequence ?? 0
    publish()
    changed = true
    if (request) return request
    const current = generation
    loading.value = true
    failure.value = ''
    const pending = Promise.resolve().then(async () => {
      do {
        changed = false
        if (disposed || current !== generation) return
        const groups = new Map<string, ConversationItem[]>()
        for (const id of visible) {
          const item = candidatesByKey.value.get(id)
          if (!item || !needsBody(item) || failed.get(id) === bodyVersion(item) || bodies.get(id)?.version === bodyVersion(item)) continue
          const key = displayOutputKey(item)
          const group = groups.get(key) || []
          group.push(item)
          groups.set(key, group)
        }
        const outputs = [...groups.values()]
        await Promise.all(Array.from({ length: Math.min(4, outputs.length) }, async () => {
          while (outputs.length && current === generation && !disposed) {
            const group = outputs.shift()!
            if (group.some(row => visible.has(row.displayKey))) await prepareBody(group[0]!)
          }
        }))
        if (disposed || current !== generation) return
      } while (changed)
    }).catch(cause => { if (current === generation && !disposed) failure.value = String(cause) }).finally(() => {
      if (current !== generation || disposed) return
      request = undefined
      // A scroll target can change after the last batch checks `changed`,
      // while callers can still see this request. Do not lose that demand.
      if (changed) return prepare()
      loading.value = false
    })
    request = pending
    return pending
  }
  function setVisible(keys: string[]) {
    if (keys.length === visible.size && keys.every(key => visible.has(key))) return
    visible = new Set(keys)
    for (const key of keys) {
      const body = bodies.get(key)
      if (body) { bodies.delete(key); bodies.set(key, body) }
    }
    void prepare()
  }
  function retainWindow() { opening = false }
  function settleOpening() {
    if (!opening || start.value === undefined) return
    opening = false
    // The saved reply can render before the index inserts older fragments.
    // Keep the opening window bounded without resetting a browsed window.
    const first = options.items.value.slice(-batchSize)[0]?.displaySequence
    if (first !== undefined && first > start.value) {
      sourceChanged = true; start.value = first; void prepare()
    }
  }
  function resetToWindow() {
    opening = false
    olderRequest = undefined
    newerRequest = undefined
    prepending.value = false
    appending.value = false
    start.value = options.items.value[0]?.displaySequence ?? 0
    sourceChanged = true
    publish()
    void prepare()
  }
  function resetToLatest() {
    opening = false
    olderRequest = undefined
    newerRequest = undefined
    prepending.value = false
    appending.value = false
    start.value = options.items.value.slice(-batchSize)[0]?.displaySequence ?? 0
    sourceChanged = true
    publish()
    void prepare()
  }
  async function newer(signal?: AbortSignal) {
    if (newerRequest && !newerRequest.signal?.aborted) return newerRequest.pending
    if (!hasLater.value || !options.newer || signal?.aborted) return false
    retainWindow()
    const current = generation
    appending.value = true
    const pending = (async () => {
      if (await options.newer!(signal) === false || signal?.aborted || disposed || current !== generation) return false
      syncStart(options.items.value)
      sourceChanged = true
      void prepare()
    })().finally(() => {
      if (newerRequest?.pending === pending) { newerRequest = undefined; appending.value = false }
    })
    newerRequest = { pending, signal }
    return pending
  }
  async function earlier(signal?: AbortSignal) {
    if (olderRequest && !olderRequest.signal?.aborted) return olderRequest.pending
    if (!hasEarlier.value || signal?.aborted) return false
    retainWindow()
    const current = generation
    prepending.value = true
    const pending = (async () => {
      const before = start.value ?? Infinity
      if (!options.items.value.some(item => item.displaySequence < before) && await options.older(signal) === false) return false
      if (signal?.aborted || disposed || current !== generation) return false
      const preceding = options.items.value.filter(item => item.displaySequence < before).slice(-batchSize)
      if (preceding.length) { sourceChanged = true; start.value = preceding[0]!.displaySequence; void prepare() }
    })().finally(() => {
      if (olderRequest?.pending === pending) { olderRequest = undefined; prepending.value = false }
    })
    olderRequest = { pending, signal }
    return pending
  }
  function syncStart(next: readonly ConversationItem[]) {
    if (start.value === undefined) return
    const first = next.find(row => row.displayKey === items.value[0]?.displayKey)
    if (first && first.displaySequence < start.value) start.value = first.displaySequence
    if (next.length && next[0]!.displaySequence > start.value) start.value = next[0]!.displaySequence
  }
  watch([options.session, options.revision], () => {
    const changedSession = !initialized || sessionIdentity !== options.session()
    initialized = true
    sessionIdentity = options.session()
    generation++
    bodyRequests.clear()
    failed.clear()
    sourceChanged = true
    request = undefined; olderRequest = undefined; newerRequest = undefined; changed = false; prepending.value = false; appending.value = false
    if (changedSession) {
      opening = true
      start.value = undefined; items.value = []; prepared.value = false
      visible.clear(); missing.value = new Set()
      failed.clear(); bodies.clear(); bodyBytes = 0; changedBodies.clear(); positions.clear()
    } else if (start.value !== undefined && !candidates.value.length) {
      start.value = options.items.value.slice(-batchSize)[0]?.displaySequence ?? 0
    }
    loading.value = false
    void nextTick(prepare)
  }, { immediate: true, flush: 'sync' })
  watch(options.items, next => {
    // An output inferred from a recent event can start earlier once its index
    // arrives. Keep the displayed window's first row by key, not its old offset.
    syncStart(next)
    sourceChanged = true
    void prepare()
  }, { flush: 'post' })
  watch(options.synchronized, ready => { if (ready) void prepare() }, { flush: 'post' })
  watch(options.paused, paused => { if (!paused) void prepare() }, { flush: 'post' })
  onScopeDispose(() => { disposed = true; generation++ })
  return { items, candidates, start, prepared, loading, failure, prepending, appending, hasEarlier, hasLater, earlier, newer, resetToWindow, resetToLatest, prepare, retry, missing, setVisible, settleOpening, retainWindow }
}
