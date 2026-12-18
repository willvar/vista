import type { ConversationSnapshot, SessionActionPreview, StreamEvent, SyncCheckpoint } from './types.js'
import type { VistaClient } from './vista.js'

export type ConversationSyncStatus = {
  phase: 'connecting' | 'recovering' | 'ready' | 'error' | 'stopped'
  error?: string
  httpStatus?: number
}
export type SyncDiagnostic = { at: string; reason: string; cursor: number; error?: string }
export type ConversationSyncDiagnostics = {
  sessionId: string; scope?: number; cursor: number; lastActivityAt?: string; checkpoint?: SyncCheckpoint; history: SyncDiagnostic[]
}
type Options = {
  client: Pick<VistaClient, 'request' | 'streamEvents'>; sessionId: string; scope?: number; signal: AbortSignal
  /** Recent message and event page size for initial reads and recovery (1–100). */
  snapshotLimit?: number
  seedOpening?: boolean
  cursor: () => number; replySequence: () => number
  inputQueue: () => { count: number; paused: boolean }
  applyEvent: (event: StreamEvent, live: boolean) => void
  applySnapshot: (snapshot: ConversationSnapshot, preferLatest?: boolean) => void
  applySessionAction?: (action: SessionActionPreview | null) => void
  applyCheckpoint?: (checkpoint: SyncCheckpoint) => void
  status: (status: ConversationSyncStatus) => void
  diagnostics: (value: ConversationSyncDiagnostics) => void
}

// One selected-conversation owner serializes repairs; the SSE transport owns
// reconnect/backoff. Neither path submits messages or invokes model execution.
export function createConversationSync(options: Options) {
  const { client, sessionId, signal } = options
  const base = `/sessions/${encodeURIComponent(sessionId)}`
  let initialized = false, dirty = true, snapshotRequired = true
  let stopped = false, verifiedStream = false, preferLatest = false
  let foregroundCheck: Promise<void> | undefined
  let stream: AbortController | undefined
  let repair: Promise<void> | undefined
  let revision = 0
  let checkpoint: SyncCheckpoint | undefined
  let lastActivityAt: string | undefined
  const history: SyncDiagnostic[] = []
  function diagnostic(reason: string, error?: unknown) {
    history.push({ at: new Date().toISOString(), reason, cursor: options.cursor(), ...(error ? { error: (error instanceof Error ? error.stack || String(error) : String(error)).slice(0, 2000) } : {}) })
    if (history.length > 32) history.shift()
    options.diagnostics({ sessionId, scope: options.scope, cursor: options.cursor(), lastActivityAt, checkpoint, history: [...history] })
  }
  async function read<T>(path: string): Promise<T> {
    const controller = new AbortController()
    const abort = () => controller.abort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error('Conversation synchronization timed out')), 10_000)
    try {
      if (signal.aborted) throw signal.reason
      return await client.request<T>(path, { signal: controller.signal })
    } finally { clearTimeout(timer); signal.removeEventListener('abort', abort) }
  }
  function active() { return !signal.aborted }
  function validate(snapshot: ConversationSnapshot) {
    if (!snapshot || snapshot.session?.id !== sessionId || !Number.isSafeInteger(snapshot.throughSequence) || snapshot.throughSequence < 0
      || !Array.isArray(snapshot.messages) || !Array.isArray(snapshot.events) || !Array.isArray(snapshot.queuedInputs)
      || snapshot.queuedInputs.some(input => !input.id || typeof input.content !== 'string' || !['queued', 'paused'].includes(input.status))
      || new Set(snapshot.queuedInputs.map(input => input.id)).size !== snapshot.queuedInputs.length
      || snapshot.messages.some(message => !message.id || typeof message.content !== 'string' || !Number.isSafeInteger(message.sequence) || message.sequence <= 0 || message.sequence > snapshot.throughSequence)
      || snapshot.events.some(event => !Number.isSafeInteger(event.sequence) || event.sequence <= 0 || event.sequence > snapshot.throughSequence || typeof event.kind !== 'string' || !event.data || typeof event.data !== 'object')) {
      throw new Error('Invalid conversation snapshot')
    }
    const anchors = snapshot.anchors
    if (anchors !== undefined && (!Array.isArray(anchors)
      || new Set(anchors.map(anchor => anchor?.id)).size !== anchors.length
      || anchors.some((anchor, index) => !anchor?.id || typeof anchor.preview !== 'string' || typeof anchor.createdAt !== 'string'
        || !Number.isSafeInteger(anchor.sequence) || anchor.sequence <= (anchors[index - 1]?.sequence ?? 0) || anchor.sequence > snapshot.throughSequence))) {
      throw new Error('Invalid conversation snapshot')
    }
    const runs = snapshot.openingRuns
    if (runs !== undefined && (!Array.isArray(runs) || runs.length > 2 || new Set(runs.map(run => run?.runId)).size !== runs.length
      || runs.some(run => typeof run?.runId !== 'string' || !run.runId || !Array.isArray(run.events) || !run.events.length || run.events.some((event, index) =>
        !Number.isSafeInteger(event?.sequence) || event.sequence <= (run.events[index - 1]?.sequence ?? 0) || event.sequence > snapshot.throughSequence
        || typeof event.kind !== 'string' || event.data?.runId !== run.runId))
      || runs.reduce((size, run) => size + run.events.length, 0) > 100)) throw new Error('Invalid opening history seed')
  }
  function queueMismatch(point: SyncCheckpoint) {
    if (point.throughSequence !== options.cursor()) return false
    const queue = options.inputQueue()
    return queue.count !== (point.session.pendingInputCount || 0) || queue.paused !== !!point.session.inputQueuePaused
  }
  async function rebuild() {
    const params = new URLSearchParams()
    if (options.snapshotLimit !== undefined) params.set('limit', String(options.snapshotLimit))
    if (!initialized && options.seedOpening) params.set('opening', '1')
    const snapshot = await read<ConversationSnapshot>(`${base}/snapshot${params.size ? `?${params}` : ''}`)
    validate(snapshot)
    if (!active()) return
    options.applySnapshot(snapshot, preferLatest)
    preferLatest = false
    checkpoint = { throughSequence: snapshot.throughSequence, session: snapshot.session }
    initialized = true
    diagnostic('snapshot applied')
  }
  async function reconcile() {
    if (!active() || !dirty) return
    if (repair) return repair
    options.status({ phase: initialized ? 'recovering' : 'connecting' })
    repair = (async () => {
      while (active() && dirty) {
        const started = revision
        // Consume this request only. A later invalidation must survive this read.
        const rebuildRequested = snapshotRequired
        snapshotRequired = false
        if (!initialized || rebuildRequested) await rebuild()
        else {
          try {
            const target = checkpoint && checkpoint.throughSequence > options.cursor() ? checkpoint.throughSequence : undefined
            for (let pageNumber = 0; active(); pageNumber++) {
              if (pageNumber === 10) throw new Error('Conversation replay exceeds recovery window')
              const cursor = options.cursor()
              const bounded = target !== undefined && target > cursor
              const events = await read<StreamEvent[]>(`${base}/event-page?after=${cursor}${bounded ? `&through=${target}` : ''}`)
              if (!active()) return
              for (const event of events) {
                if (event.sequence > options.cursor()) {
                  if (event.kind === 'conversation_reverted') { snapshotRequired = true; break }
                  options.applyEvent(event, false)
                }
                if (snapshotRequired) break
              }
              if (snapshotRequired) { snapshotRequired = false; await rebuild(); break }
              if (events.length && options.cursor() <= cursor) throw new Error('Conversation replay did not advance')
              if (target !== undefined && options.cursor() >= target || target === undefined && events.length < 100) break
              if (events.length < 100) throw new Error('Conversation replay did not reach checkpoint')
            }
            if (checkpoint && (options.replySequence() < (checkpoint.session.latestReplySequence || 0) || queueMismatch(checkpoint))) await rebuild()
            diagnostic('replay applied')
          } catch (error) {
            if (!active()) return
            diagnostic('replay failed; rebuilding', error)
            await rebuild()
          }
        }
        if (active() && revision === started) dirty = false
      }
    })().catch(error => { snapshotRequired = true; throw error }).finally(() => { repair = undefined })
    return repair
  }
  function launch() {
    if (!active()) return
    verifiedStream = false
    stream?.abort()
    const controller = stream = new AbortController()
    const current = () => active() && stream === controller && !controller.signal.aborted
    void client.streamEvents(sessionId, {
      signal: controller.signal,
      after: options.cursor,
      beforeConnect: reconcile,
      onActivity() { if (current()) lastActivityAt = new Date().toISOString() },
      onEvent(event) {
        if (!current()) return
        if (event.kind === 'conversation_reverted') {
          reconnect('rollback', true)
          return
        }
        try { options.applyEvent(event, true) }
        catch (error) { snapshotRequired = true; throw error }
      },
      onSessionAction(action) { if (current()) options.applySessionAction?.(action) },
      onCheckpoint(point) {
        if (!current()) return
        if (point.session.id !== sessionId) throw new Error('Checkpoint belongs to another conversation')
        checkpoint = point
        diagnostic('checkpoint')
        if (point.throughSequence < options.cursor()) return // A newer snapshot/replay can win the race.
        if (point.throughSequence > options.cursor() || options.replySequence() < (point.session.latestReplySequence || 0) || queueMismatch(point)) {
          if (point.throughSequence === options.cursor()) snapshotRequired = true
          throw new Error('Conversation is behind the server checkpoint')
        }
        verifiedStream = point.session.open
        options.applyCheckpoint?.(point)
        options.status({ phase: point.session.open ? 'ready' : 'stopped' })
        if (!point.session.open) { stopped = true; controller.abort() }
      },
      onDisconnect() { if (current()) { verifiedStream = false; dirty = true; checkpoint = undefined; options.status({ phase: 'recovering' }); diagnostic('stream ended') } },
      onError(error, permanent) {
        if (!current()) return
        verifiedStream = false
        dirty = true
        stopped = !!permanent
        options.status({ phase: 'error', error: String(error).slice(0, 2000), httpStatus: failureStatus(error) || undefined })
        diagnostic(permanent ? 'stream stopped' : 'stream failed', error)
      },
    }).catch(error => {
      if (current()) { verifiedStream = false; dirty = true; options.status({ phase: 'error', error: String(error) }); diagnostic('stream failed', error) }
    })
  }
  async function start() {
    try { await reconcile() }
    catch (error) {
      if (active()) { options.status({ phase: 'error', error: String(error), httpStatus: failureStatus(error) || undefined }); diagnostic('initialization failed', error) }
      if (terminal(error)) { stopped = true; return }
    }
    if (active()) launch()
  }
  function reconnect(reason: string, rebuildView = false) {
    if (!active() || stopped && reason !== 'manual recovery' && reason !== 'conversation reopened') return
    stopped = false
    dirty = true
    revision++
    snapshotRequired ||= rebuildView
    if (reason === 'online') checkpoint = undefined
    diagnostic(reason)
    options.status({ phase: initialized ? 'recovering' : 'connecting' })
    launch()
  }
  function foreground(followLatest: () => boolean = () => false) {
    if (!active() || stopped || !initialized) return
    if (foregroundCheck) return foregroundCheck
    const owner = stream
    const current = () => active() && !stopped && stream === owner
    foregroundCheck = read<SyncCheckpoint>(`${base}/checkpoint`).then(point => {
      if (!current()) return
      if (point?.session?.id !== sessionId || !Number.isSafeInteger(point.throughSequence) || point.throughSequence < 0) {
        throw new Error('Invalid conversation checkpoint')
      }
      const cursor = options.cursor()
      const missedReply = (point.session.latestReplySequence || 0) > options.replySequence()
      const mismatch = queueMismatch(point) || missedReply && point.throughSequence <= cursor
      if (verifiedStream && point.session.open && point.throughSequence <= cursor && !mismatch) return
      checkpoint = point
      // A committed reply is directly renderable from the latest snapshot.
      // Don't make a bottom follower replay its intermediate tool/token events.
      preferLatest = missedReply && followLatest()
      reconnect('foreground gap', preferLatest || mismatch || !point.session.open)
    }).catch(error => {
      if (current()) diagnostic('foreground check failed', error)
      // The existing transport still owns idle detection/retry. A failed
      // HTTP probe alone isn't a reason to destroy a usable connection.
    }).finally(() => { foregroundCheck = undefined })
    return foregroundCheck
  }
  signal.addEventListener('abort', () => stream?.abort(), { once: true })
  return { start, foreground, reconnect, diagnostic }
}

function failureStatus(error: unknown) {
  return error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0
}

function terminal(error: unknown) {
  const status = failureStatus(error)
  return status >= 400 && status < 500 && status !== 408 && status !== 429
}
