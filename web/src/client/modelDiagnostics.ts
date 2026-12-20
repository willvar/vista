import type { ModelDiagnosticSummary, RunOverview, StreamEvent, VistaClient } from '@vista/client'

export function mergeDiagnosticSummaries(current: ModelDiagnosticSummary[], updates: ModelDiagnosticSummary[], sessionId: string, runId: string) {
  const records = new Map(current.map(record => [record.id, record]))
  for (const record of updates) if (record.sessionId === sessionId && record.runId === runId) records.set(record.id, record)
  return [...records.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
}

// The overview is a projection, not an event page. Read the public event range
// up to its fixed high-water mark; a live run may keep growing while we read.
export async function readDiagnosticEvents(client: Pick<VistaClient, 'request'>, sessionId: string, runId: string, signal: AbortSignal) {
  const base = `/sessions/${encodeURIComponent(sessionId)}`
  const { firstSequence, throughSequence } = await client.request<RunOverview>(`${base}/runs/${encodeURIComponent(runId)}/overview`, { signal })
  if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) throw new Error('Invalid event range')
  if (throughSequence === 0) return []
  const first = firstSequence ?? 1
  if (!Number.isSafeInteger(first) || first < 1 || first > throughSequence) throw new Error('Invalid event range')
  const result: StreamEvent[] = []
  let cursor = first - 1
  while (cursor < throughSequence) {
    signal.throwIfAborted()
    const page = await client.request<StreamEvent[]>(`${base}/event-page?after=${cursor}&through=${throughSequence}`, { signal })
    if (!page.length) throw new Error('Event history ended before the execution checkpoint')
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
