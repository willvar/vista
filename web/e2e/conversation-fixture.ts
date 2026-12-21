import type { Page, Route } from '@playwright/test'
import type { ConversationSnapshot, Message, QueuedInput, Session, SessionPage, StreamEvent } from '@vista/client'

// Keep paging metadata and versions from the server; the mock changes only
// the execution state of its own conversation.
export async function patchSessionPage(route: Route, sessionId: string, executing: boolean) {
  const response = await route.fetch()
  const page: SessionPage = await response.json()
  return route.fulfill({ response, json: { ...page, items: page.items.map(row => row.id === sessionId ? { ...row, executing } : row) } })
}

// A mock core read must describe the same saved state as its message/events
// endpoints. Tests with delayed loads should delay this whole view together.
export function coreSnapshot(session: Session, messages: Message[] = [], events: StreamEvent[] = [], inputs: QueuedInput[] = []): ConversationSnapshot {
  return { session: { ...session, pendingInputCount: inputs.filter(item => ['queued', 'paused'].includes(item.status)).length, latestReplySequence: Math.max(0, ...messages.filter(message => message.role === 'assistant').map(message => message.sequence)) },
    throughSequence: Math.max(0, ...messages.map(message => message.sequence), ...events.map(event => event.sequence)),
    messages, events, queuedInputs: inputs.filter(item => ['queued', 'paused'].includes(item.status)), hasOlder: false, hasOlderEvents: false }
}

export function messageWindowResponse(messages: Message[], params: URLSearchParams, revertedSequence = 0) {
  const limit = Number(params.get('limit')) || 20
  const sorted = [...messages].sort((a, b) => a.sequence - b.sequence)
  if (params.has('latest')) {
    const page = sorted.slice(-limit)
    return { messages: page, hasOlder: sorted.length > page.length, hasNewer: false, revertedSequence }
  }
  if (params.has('before')) {
    const before = Number(params.get('before'))
    const older = sorted.filter(message => message.sequence < before)
    const page = older.slice(-limit)
    const last = page.at(-1)?.sequence ?? (before - 1)
    return { messages: page, hasOlder: older.length > page.length, hasNewer: sorted.some(message => message.sequence > last), revertedSequence }
  }
  if (params.has('after')) {
    const after = Number(params.get('after'))
    const newer = sorted.filter(message => message.sequence > after)
    const page = newer.slice(0, limit)
    const first = page[0]?.sequence ?? (after + 1)
    return { messages: page, hasOlder: sorted.some(message => message.sequence < first), hasNewer: newer.length > page.length, revertedSequence }
  }
  const around = Number(params.get('around'))
  const beforeCap = limit >= 4 ? Math.max(2, Math.floor(limit / 4)) : Math.floor(limit / 4)
  const older = sorted.filter(message => message.sequence < around)
  let beforeRows = older.slice(-beforeCap), hasOlder = older.length > beforeRows.length
  const afterCap = Math.max(1, limit - beforeRows.length)
  const newer = sorted.filter(message => message.sequence >= around)
  const afterRows = newer.slice(0, afterCap), hasNewer = newer.length > afterRows.length
  if (!hasNewer && hasOlder && beforeRows.length + afterRows.length < limit) {
    beforeRows = older.slice(-(limit - afterRows.length)); hasOlder = older.length > beforeRows.length
  }
  return { messages: [...beforeRows, ...afterRows], hasOlder, hasNewer, revertedSequence }
}

// Keep fixture streams open with valid checkpoints. Deliberate mutations can
// publish events through the returned sender, just as the real server does.
export async function installConversationStream(page: Page, snapshot: ConversationSnapshot | (() => ConversationSnapshot)) {
  const checkpoint = typeof snapshot === 'function' ? snapshot : () => snapshot
  const sessionId = checkpoint().session.id
  const binding = `__vistaFixtureCheckpoint_${sessionId}`
  await page.exposeFunction(binding, () => {
    const { session, throughSequence } = checkpoint()
    return { session, throughSequence }
  })
  await page.addInitScript(({ sessionId, binding }) => {
    const original = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url, location.href).pathname
      if (path !== `/api/sessions/${sessionId}/events`) return original(input, init)
      if (init?.signal?.aborted) throw init.signal.reason
      const checkpoint = await (window as any)[binding]()
      let finish: () => void
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(sink) {
          const frame = () => sink.enqueue(encoder.encode(`event: sync\ndata: ${JSON.stringify(checkpoint)}\n\n`))
          const publish = (event: Event) => {
            const detail = (event as CustomEvent).detail
            if (detail.sessionId === sessionId) sink.enqueue(encoder.encode(`data: ${JSON.stringify(detail.event)}\n\n`))
          }
          window.addEventListener('vista-fixture-event', publish)
          const timer = setInterval(frame, 15_000)
          finish = () => { clearInterval(timer); window.removeEventListener('vista-fixture-event', publish); try { sink.close() } catch {} }
          init?.signal?.addEventListener('abort', finish, { once: true })
          frame()
        },
        cancel() { finish(); init?.signal?.removeEventListener('abort', finish) },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    }
  }, { sessionId, binding })
  return (event: StreamEvent) => page.evaluate(detail => window.dispatchEvent(new CustomEvent('vista-fixture-event', { detail })), { sessionId, event })
}
