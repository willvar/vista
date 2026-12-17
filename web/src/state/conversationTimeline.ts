import type { AgentTaskView, ConversationItem, Message } from '@vista/client'
import type { GenerationCard } from './generationCards.ts'

export type TraceTimelineEntry = { key: string; sequence: number; lastSequence: number; report?: AgentTaskView['report'] }
export type TimelineEntry = {
  key: string
  sequence: number
  message?: ConversationItem
  report?: AgentTaskView['report']
  generation?: GenerationCard
  trace?: string
  step?: string
}
export type TimelineLayout = { index: number; start: number; size: number; key: string; windowed?: boolean; seeking?: boolean }
export function traceTimelineKey(trace: string, step: string) { return `trace/${trace}/${step}` }

// An absent entry uses the ordinary footer. An empty entry defers it, and a
// populated entry supplies its saved replies in copy order. Use the message
// window, not the mounted rows: scrolling must not change a footer's scope.
export function continuationFooters(messages: readonly Message[], activeRunId = ''): Map<string, readonly Message[]> {
  const footers = new Map<string, readonly Message[]>()
  let parts: Message[] = []
  for (const message of messages) {
    if (message.contextSummary) continue
    if (message.role !== 'assistant' || !message.runId || message.questionCallId || message.failure) {
      parts = []
      continue
    }
    const previous = parts.at(-1)
    if (previous && previous.runId === message.runId && previous.sequence === message.resultsAfter) {
      footers.set(previous.id, [])
      parts.push(message)
      footers.set(message.id, parts)
    } else parts = [message]
  }
  const last = parts.at(-1)
  if (last && last.runId === activeRunId) footers.set(last.id, [])
  return footers
}

// Use the measured DOM viewport, not prefetch or bottom-follow intent.
// The first row may still show only controls or padding below its content.
export function recentSentMessage(messages: readonly ConversationItem[], firstVisibleSequence?: number,
  contentAbove?: (message: ConversationItem) => boolean): ConversationItem | undefined {
  if (firstVisibleSequence === undefined) return
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role !== 'user' || message.contextSummary) continue
    if (!message.content.trim() && !message.imageCount) return
    if (message.displaySequence < firstVisibleSequence || message.displaySequence === firstVisibleSequence && contentAbove?.(message)) return message
    return
  }
}

export function conversationTimeline(messages: readonly ConversationItem[], traces: Readonly<Record<string, readonly TraceTimelineEntry[]>>, start: number,
  generations: readonly GenerationCard[] = []): TimelineEntry[] {
  const rows: TimelineEntry[] = messages.map(message => ({ key: message.displayKey, sequence: message.displaySequence, message }))
  for (const [trace, entries] of Object.entries(traces)) for (const entry of entries) {
    if (entry.lastSequence < start) continue
    rows.push({ key: traceTimelineKey(trace, entry.key), sequence: entry.sequence, trace, step: entry.key, ...(entry.report ? { report: entry.report } : {}) })
  }
  for (const generation of generations) if (generation.sequence >= start) {
    rows.push({ key: `generation/${generation.key}`, sequence: generation.sequence, generation })
  }
  return rows.sort((a, b) => a.sequence - b.sequence || a.key.localeCompare(b.key))
}
