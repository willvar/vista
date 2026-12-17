import { conversationItems, mergeMainOutputs, needsFullMessageText, replyTraceSegments } from '@vista/client'
import type { MainOutput, Message, OutputView, RunOverview } from '@vista/client'
import { continuationFooters, conversationTimeline } from './conversationTimeline.ts'
import { buildRunTrace, projectTraceActivity } from './runTrace.ts'
import { runTraceRangeQuery } from './runTraceRange.ts'

type Read = <T>(path: string) => Promise<T>
const encoder = new TextEncoder()
const decoder = new TextDecoder()

// The footer can be mounted without its trace or the beginning of its reply.
// Resolve the same saved reply range and timeline ordering independently of the viewport.
export async function readReplyCopy(read: Read, sessionId: string, reply: Message, messages: readonly Message[], hasOlder: boolean, resident?: (runId: string, turn: number) => string | undefined): Promise<string[]> {
  const session = `/sessions/${encodeURIComponent(sessionId)}`
  const run = `${session}/runs/${encodeURIComponent(reply.runId)}`
  const through = reply.sequence
  let history = [...messages.filter(message => message.sequence < through), messages.find(message => message.id === reply.id) ?? reply]
  let parts: readonly Message[]
  for (;;) {
    parts = continuationFooters(history).get(reply.id) || [reply]
    const first = parts[0]!
    if (!hasOlder || first.resultsAfter === 0 || history.some(message => message.sequence < first.sequence && !message.contextSummary)) break
    const before = history[0]!.sequence
    const page = await read<Message[]>(`${session}/messages?before=${before}`)
    if (!page.length) break
    if (page.some(message => message.sequence >= before)) throw new Error('Reply history did not advance')
    history = [...page, ...history]
  }
  const after = replyTraceSegments(history).get(parts[0]!.id)?.after ?? 0
  const range = { runId: reply.runId, after, through, active: false }
  async function readIndexes() {
    const outputs: MainOutput[] = []
    for (let before = through + 1;;) {
      const page = await read<MainOutput[]>(`${run}/main-outputs?before=${before}`)
      outputs.push(...page.filter(item => item.sequence > after && item.sequence <= through))
      const next = page[0]?.sequence
      if (page.length < 100 || !next || next <= after + 1) return outputs
      if (next >= before) throw new Error('Reply output index did not advance')
      before = next
    }
  }
  const [overview, outputs] = await Promise.all([
    read<RunOverview>(`${run}/overview${runTraceRangeQuery(range)}`), readIndexes(),
  ])
  const reports = projectTraceActivity(buildRunTrace(overview.events, range), reply.runId).filter(item => item.report)
  const rows = conversationTimeline(conversationItems(parts, mergeMainOutputs([], outputs)), { [reply.runId]: reports }, after + 1)
  const saved = new Map<string, Uint8Array>()
  for (const part of parts) {
    if (!part.outputTurn || !part.outputBytes) continue
    const bytes = encoder.encode(part.content)
    if (bytes.length === part.outputBytes) saved.set(`${part.runId}/${part.outputTurn}`, bytes)
  }
  async function output(runId: string, turn: number, end: number) {
    const key = `${runId}/${turn}`
    let bytes = saved.get(key)
    if (!bytes) {
      const cached = resident?.(runId, turn)
      if (cached !== undefined) bytes = encoder.encode(cached)
    }
    if (!bytes || bytes.length < end) {
      const result = await read<OutputView>(`${session}/runs/${encodeURIComponent(runId)}/model-output?turn=${turn}&full=1`)
      bytes = encoder.encode(result.content)
    }
    saved.set(key, bytes)
    if (bytes.length < end) throw new Error('Saved reply body is incomplete')
    return bytes
  }
  const text: string[] = []
  let previous: { key: string; end: number } | undefined
  function append(body: string, key?: string, start?: number, end?: number) {
    // Reasoning or tools may split a single answer on screen. When no other
    // published body intervenes, keep its original spacing and HTML envelope.
    if (key && previous?.key === key && previous.end === start) text[text.length - 1] += body
    else text.push(body)
    previous = key && end !== undefined ? { key, end } : undefined
  }
  for (const row of rows) {
    if (row.sequence <= after || row.sequence > through) continue
    const report = row.report
    if (report) {
      const bytes = await output(report.runId, report.turn, report.bytes)
      append(decoder.decode(bytes.subarray(0, report.bytes)))
    } else if (row.message) {
      const message = row.message
      const span = message.mainOutput?.spans.find(part => part.sequence === message.displaySequence)
      if (span && message.outputTurn) {
        const bytes = await output(message.runId, message.outputTurn, span.endOffset)
        append(decoder.decode(bytes.subarray(span.offset, span.endOffset)), `${message.runId}/${message.outputTurn}`, span.offset, span.endOffset)
      } else if (needsFullMessageText(message)) {
        const bytes = await output(message.runId, message.outputTurn!, message.outputBytes!)
        append(decoder.decode(bytes.subarray(0, message.outputBytes)))
      } else append(message.content)
    }
  }
  return text.filter(part => part.trim())
}
