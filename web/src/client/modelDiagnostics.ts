import type { ModelDiagnosticRecord, ModelDiagnosticSummary, RunOverview, StreamEvent, VistaClient } from '@vista/client'

export function mergeDiagnosticSummaries(current: ModelDiagnosticSummary[], updates: ModelDiagnosticSummary[], sessionId: string, runId: string) {
  const records = new Map(current.map(record => [record.id, record]))
  for (const record of updates) if (record.sessionId === sessionId && record.runId === runId) records.set(record.id, record)
  return [...records.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
}

// The overview is a projection, not an event page. Read the public event range
// up to its fixed high-water mark; a live run may keep growing while we read.
export async function readDiagnosticEvents(client: Pick<VistaClient, 'request'>, sessionId: string, runId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const base = `/sessions/${encodeURIComponent(sessionId)}`
  const options = { signal, cache: 'no-store' } as const
  const overview = await client.request<RunOverview>(`${base}/runs/${encodeURIComponent(runId)}/overview`, options)
  signal.throwIfAborted()
  if (!overview || typeof overview !== 'object') throw new Error('Invalid event range')
  const { firstSequence, throughSequence } = overview
  if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) throw new Error('Invalid event range')
  if (throughSequence === 0 && (firstSequence ?? 0) === 0) return []
  const first = firstSequence ?? 0
  if (!Number.isSafeInteger(first) || first < 1 || first > throughSequence) throw new Error('Invalid event range')
  const result: StreamEvent[] = []
  let cursor = first - 1
  while (cursor < throughSequence) {
    signal.throwIfAborted()
    const page = await client.request<StreamEvent[]>(`${base}/event-page?after=${cursor}&through=${throughSequence}`, options)
    signal.throwIfAborted()
    if (!Array.isArray(page) || !page.length) throw new Error('Event history ended before the execution checkpoint')
    // Rollback can leave interior gaps, and an internal event can cover a
    // boundary without exposing its run ID. Both checkpoint rows must exist.
    if (cursor === first - 1 && page[0]?.sequence !== first) throw new Error('Event history is missing the start of the execution checkpoint')
    for (const event of page) {
      if (!Number.isSafeInteger(event.sequence) || event.sequence <= cursor || event.sequence > throughSequence) {
        throw new Error('Invalid execution event cursor')
      }
      cursor = event.sequence
      if (event.data?.runId === runId) result.push(event)
    }
  }
  return result
}

export function diagnosticPath(sessionId: string, runId: string) {
  return `/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/diagnostics`
}

export async function readDiagnosticRecord(client: Pick<VistaClient, 'request'>, sessionId: string, runId: string, id: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const record = await client.request<ModelDiagnosticRecord>(`${diagnosticPath(sessionId, runId)}/${encodeURIComponent(id)}`, { signal, cache: 'no-store' })
  signal.throwIfAborted()
  if (record?.id !== id || record.runId !== runId || record.sessionId !== sessionId || !Array.isArray(record.exchanges)) {
    throw new Error('Invalid diagnostic record')
  }
  return record
}

export async function readDiagnosticRecords(client: Pick<VistaClient, 'request'>, sessionId: string, runId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const index = await client.request<ModelDiagnosticSummary[]>(diagnosticPath(sessionId, runId), { signal, cache: 'no-store' })
  signal.throwIfAborted()
  if (!Array.isArray(index)) throw new Error('Invalid diagnostic index')
  const ids = new Set<string>()
  for (const item of index) {
    if (typeof item?.id !== 'string' || !item.id || item.sessionId !== sessionId || item.runId !== runId || ids.has(item.id)) {
      throw new Error('Invalid diagnostic index')
    }
    ids.add(item.id)
  }
  // Read the bodies sequentially. A record that disappears after this index
  // snapshot invalidates the copy rather than leaking a stale body or silently
  // omitting a request. A new copy will take a new index snapshot.
  const records: ModelDiagnosticRecord[] = []
  for (const id of ids) records.push(await readDiagnosticRecord(client, sessionId, runId, id, signal))
  return records
}
