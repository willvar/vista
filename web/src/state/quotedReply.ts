import { inlineMessageBytes, messageBecomesFile } from '@vista/client'
import { workspaceStorageKey } from '../client/workspaceScope.ts'

export type QuoteSource = { key: string; sequence: number; createdAt: string }
export type QuoteHint = { side: 'before' | 'after'; text: string }
export type QuotedText = { text: string; role: 'user' | 'assistant'; source?: QuoteSource; hint?: QuoteHint }
export type QuotedExcerpt = QuotedText & { id: number }
export type QuotedReply = { items: QuotedExcerpt[]; nextId: number }
type TranslateQuote = (key: string, values?: Record<string, unknown>) => string

export const quoteStoragePrefix = 'vista-session-quote:'
export const quoteHintBytes = 96
const encoder = new TextEncoder()
const size = (text: string) => encoder.encode(text).length

function readHint(value: unknown): QuoteHint | undefined {
  const hint = value as Partial<QuoteHint> | undefined
  if (hint && (hint.side === 'before' || hint.side === 'after') && typeof hint.text === 'string'
    && hint.text.length <= quoteHintBytes && !/[\r\n]/.test(hint.text) && hint.text.trim() && size(hint.text) <= quoteHintBytes)
    return { side: hint.side, text: hint.text }
}

export function quoteHintLabel(hint: QuoteHint, t: TranslateQuote) {
  return t(hint.side === 'before' ? 'quoteNearbyBefore' : 'quoteNearbyAfter', { text: hint.text })
}

function readText(value: unknown): QuotedText | null {
  if (!value || typeof value !== 'object') return null
  const quote = value as Record<string, unknown>
  if (typeof quote.text !== 'string' || !quote.text.trim() || quote.role !== 'user' && quote.role !== 'assistant') return null
  const source = quote.source as Partial<QuoteSource> | undefined
  const hint = readHint(quote.hint)
  return { text: quote.text, role: quote.role,
    ...(source && typeof source.key === 'string' && source.key && Number.isSafeInteger(source.sequence) && source.sequence! > 0
      && typeof source.createdAt === 'string' && Number.isFinite(Date.parse(source.createdAt))
      ? { source: { key: source.key, sequence: source.sequence!, createdAt: new Date(source.createdAt).toISOString() } } : {}), ...(hint ? { hint } : {}) }
}

export function readQuotedReply(sessionId: string, workspaceId = 'default'): QuotedReply | null {
  try {
    const value = JSON.parse(localStorage.getItem(workspaceStorageKey(quoteStoragePrefix, workspaceId) + sessionId) || 'null')
    if (!value || typeof value !== 'object') return null
    // Earlier clients stored a single selection without numbering or a source.
    const legacy = readText(value)
    if (legacy) return { items: [{ ...legacy, id: 1 }], nextId: 2 }
    if (!Array.isArray(value.items)) return null
    const items: QuotedExcerpt[] = []
    let lastId = 0
    for (const item of value.items) {
      const quote = readText(item)
      if (!quote || !Number.isSafeInteger(item.id) || item.id <= lastId || item.id >= Number.MAX_SAFE_INTEGER) continue
      items.push({ ...quote, id: item.id })
      lastId = item.id
    }
    const nextId = Number.isSafeInteger(value.nextId) && value.nextId > lastId ? value.nextId : lastId + 1
    return items.length || nextId > 1 ? { items, nextId } : null
  } catch { return null }
}

// Match the numbered source heading or the older form with a UTC timestamp.
const sourcedQuoteHeader = /^[^·]+\d · [^·]+ · #\d+$| · #\d+ · \d{4}-\d{2}-\d{2}T[\d:.]+Z$/
// Stored headings can use any supported locale, not just the current one.
export const numberedQuoteHeader = /^(?:引用|(?:Quote|Zitat|Cita|Citation|인용|Citação|Цитата) )[1-9]\d*$/

// Display-only extraction of leading quote context, including older quote drafts.
// Unknown Markdown stays intact; the canonical message is never changed.
export function sentMessageBody(content: string): string {
  let body = content.replace(/\r\n?/g, '\n')
  let stripped = false
  while (body) {
    const end = body.indexOf('\n\n')
    if (end < 0) break
    const [header, ...lines] = body.slice(0, end).split('\n')
    const bare = header?.startsWith('> ')
    const quoted = bare ? [header!, ...lines] : lines
    if ((!bare && !numberedQuoteHeader.test(header || '') && !sourcedQuoteHeader.test(header || ''))
      || !quoted.length || quoted.some(line => !line.startsWith('> '))) break
    body = body.slice(end + 2)
    stripped = true
  }
  return stripped ? body : content
}

const quoteLines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n').map(line => `> ${line}`).join('\n')

export function formatQuotedReply(text: string, reply: QuotedReply | null, t: TranslateQuote, paths: string[] = []) {
  if (!reply?.items.length) return { content: text, items: reply?.items ?? [] }
  const headers = reply.items.map((_, i) => t('quoteNumber', { number: i + 1 }))
  const blocks = reply.items.map((quote, i) => `${headers[i]}\n${quoteLines(quote.text)}`)
  const suffix = `\n\n${text}`
  const base = blocks.join('\n\n') + suffix
  if (!reply.items.some(quote => quote.hint)) return { content: base, items: reply.items }
  // Optional text (including labels) must not spend more than 288 bytes or push
  // an inline message into an attachment.
  let budget = Math.min(288, inlineMessageBytes - size(base))
  const items = reply.items.map((quote, i) => {
    if (!quote.hint) return quote
    const hint = readHint(quote.hint)
    if (hint && budget > 0) {
      const block = `${headers[i]}\n${quoteLines(quoteHintLabel(hint, t))}\n${quoteLines(t('quoteSelectedOriginal', { text: quote.text }))}`
      const original = blocks[i]!
      const extra = size(block) - size(original)
      if (extra <= budget) {
        blocks[i] = block
        if (!paths.length || !messageBecomesFile(blocks.join('\n\n') + suffix, paths)) {
          budget -= extra
          return quote
        }
        blocks[i] = original
      }
    }
    return { ...quote, hint: undefined }
  })
  return { content: blocks.join('\n\n') + suffix, items }
}
