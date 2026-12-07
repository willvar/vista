import type { ConversationItem } from '@vista/client'
import type { GenerationCard } from './generationCards.ts'

export type TraceTimelineEntry = { key: string; sequence: number; lastSequence: number }
export type TimelineEntry = {
  key: string
  sequence: number
  message?: ConversationItem
  generation?: GenerationCard
  trace?: string
  step?: string
}
export type TimelineLayout = { index: number; start: number; size: number; key: string; windowed?: boolean; seeking?: boolean }
export function traceTimelineKey(trace: string, step: string) { return `trace/${trace}/${step}` }

// Use the measured DOM viewport, not prefetch or bottom-follow intent.
// A reference is useful only after the user's complete row has left above it.
export function recentSentMessage(messages: readonly ConversationItem[], firstVisibleSequence?: number): ConversationItem | undefined {
  if (firstVisibleSequence === undefined) return
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role !== 'user' || message.contextSummary) continue
    return message.displaySequence < firstVisibleSequence && (message.content.trim() || message.imageCount) ? message : undefined
  }
}

export function conversationTimeline(messages: readonly ConversationItem[], traces: Readonly<Record<string, readonly TraceTimelineEntry[]>>, start: number,
  generations: readonly GenerationCard[] = []): TimelineEntry[] {
  const rows: TimelineEntry[] = messages.map(message => ({ key: message.displayKey, sequence: message.displaySequence, message }))
  for (const [trace, entries] of Object.entries(traces)) for (const entry of entries) {
    if (entry.lastSequence < start) continue
    rows.push({ key: traceTimelineKey(trace, entry.key), sequence: entry.sequence, trace, step: entry.key })
  }
  for (const generation of generations) if (generation.sequence >= start) {
    rows.push({ key: `generation/${generation.key}`, sequence: generation.sequence, generation })
  }
  return rows.sort((a, b) => a.sequence - b.sequence || a.key.localeCompare(b.key))
}
