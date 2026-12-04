import type { StreamEvent } from '@vista/client'

export type GenerationCard = {
  key: string; runId: string; source: number; sequence: number; kind: 'image' | 'video'
  status: 'started' | 'succeeded' | 'failed' | 'stopped' | 'canceled'
  hash?: string
  file?: { name: string; mediaType: string; bytes: number }
}

export function isGenerationEvent(event: StreamEvent) {
  return event.kind === 'run_finished' || event.kind === 'tool' &&
    (event.data?.tool?.name === 'generate_image' || event.data?.tool?.name === 'generate_video')
}

export function generationCards(events: readonly StreamEvent[]): GenerationCard[] {
  const cards = new Map<string, GenerationCard>()
  const ended = new Map<string, number>()
  for (const event of events.filter(isGenerationEvent).sort((a, b) => a.sequence - b.sequence)) {
    const data = event.data
    if (event.kind === 'run_finished' && data?.runId) ended.set(data.runId, event.sequence)
    if (event.kind !== 'tool' || !data?.runId || !data.tool?.callId || !data.tool.sourceSequence) continue
    const tool = data.tool
    const kind = tool.name === 'generate_image' ? 'image' : tool.name === 'generate_video' ? 'video' : undefined
    if (!kind) continue
    const key = `${data.runId}/${tool.callId}`
    const previous = cards.get(key)
    if (previous && previous.status !== 'started' && data.status === 'started') continue
    const hash = /^[a-f0-9]{64}$/.test(tool.generated?.hash || '') ? String(tool.generated.hash) : undefined
    const status = data.status === 'started' ? 'started' : data.status === 'succeeded' && hash ? 'succeeded' : tool.mediaState === 'canceled' ? 'canceled' : tool.mediaState === 'stopped' ? 'stopped' : 'failed'
    // A compact copy of the same terminal event cannot replace its result.
    if (event.sequence === previous?.sequence && previous.hash && !hash) continue
    const result = tool.generated
    const file = hash && typeof result?.name === 'string' && typeof result.mediaType === 'string' &&
      Number.isSafeInteger(result.bytes) && result.bytes > 0 ? { name: result.name, mediaType: result.mediaType, bytes: result.bytes } : undefined
    cards.set(key, { key, kind, runId: data.runId, source: tool.sourceSequence, sequence: event.sequence, status, hash,
      ...(file ? { file } : {}) })
  }
  return [...cards.values()].map(card => {
    const end = ended.get(card.runId)
    return card.status === 'started' && end !== undefined && end >= card.sequence
      ? { ...card, status: 'stopped', sequence: end } : card
  })
}
