import assert from 'node:assert/strict'
import test from 'node:test'
import { continuationFooters, conversationTimeline, recentSentMessage } from './conversationTimeline.ts'
import type { ConversationItem, Message } from '@vista/client'
import { formatQuotedReply, readQuotedReply, sentMessageBody, type QuotedReply } from './quotedReply.ts'
import { catalogs } from '../i18n/catalogs.ts'

const t = (key: string, values?: Record<string, unknown>) =>
  catalogs['zh-CN'][key as keyof typeof catalogs.en].replace(/\{(\w+)\}/g, (_, name) => String(values?.[name]))

test('automatic continuations share one footer without crossing real inputs or history gaps', () => {
  const message = (sequence: number, fields: Partial<Message> = {}): Message =>
    ({ id: `m${sequence}`, sequence, runId: 'run', role: 'assistant', content: `Part ${sequence}`, createdAt: '', ...fields })
  const user = message(2, { role: 'user' })
  const first = message(5)
  const second = message(9, { resultsAfter: 5 })
  const third = message(13, { resultsAfter: 9, runDurationMs: 125_542 })
  const summary = message(7, { contextSummary: true })
  const followup = message(8, { role: 'user' })
  assert.deepEqual(continuationFooters([user, first], 'run'), new Map([[first.id, []]]))
  assert.deepEqual(continuationFooters([user, first, summary, second], 'run'), new Map([[first.id, []], [second.id, []]]))
  assert.deepEqual(continuationFooters([user, first, summary, second, third]),
    new Map([[first.id, []], [second.id, []], [third.id, [first, second, third]]]))
  assert.deepEqual(continuationFooters([user, first]), new Map(), 'Keep the last real reply if execution ends without more text')
  assert.deepEqual(continuationFooters([user, first, followup, second]), new Map())
  assert.deepEqual(continuationFooters([user, first, followup], 'run'), new Map(), 'The user starts another answer within the run')
  assert.deepEqual(continuationFooters([user, first, { ...second, runId: 'different-run' }]), new Map())
  assert.deepEqual(continuationFooters([first, third]), new Map(), 'Do not invent coverage for an unloaded predecessor')
  for (const boundary of [message(8, { questionCallId: 'question' }), message(8, { failure: true })]) {
    assert.deepEqual(continuationFooters([user, first, boundary, { ...second, resultsAfter: 8 }]), new Map())
  }
})

test('messages and execution steps share event order and stable keys across prepends', () => {
  const message = (sequence: number): ConversationItem => ({ id: `m${sequence}`, displayKey: `m${sequence}`, sequence, displaySequence: sequence, runId: 'run', role: 'assistant', content: 'text', createdAt: '' })
  const traces = { run: [{ key: 'tool', sequence: 3, lastSequence: 5 }] }
  const before = conversationTimeline([message(2), message(6)], traces, 2)
  const after = conversationTimeline([message(1), message(2), message(6)], traces, 1)
  assert.deepEqual(before.map(row => row.sequence), [2, 3, 6])
  assert.deepEqual(after.slice(1).map(row => row.key), before.map(row => row.key))
  assert.equal(conversationTimeline([message(6)], traces, 6).length, 1)
  const sent = { ...message(2), role: 'user', content: 'The latest request' }
  const rows = [{ ...message(1), role: 'user' }, sent, message(6)]
  assert.equal(recentSentMessage(rows), undefined)
  assert.equal(recentSentMessage(rows, 1, () => true), undefined, 'Reading earlier history must not pin the latest request')
  assert.equal(recentSentMessage(rows, 2, () => false), undefined, 'Visible content does not need a duplicate reference')
  assert.equal(recentSentMessage(rows, 2, item => item === sent), sent, 'An in-view footer is not readable content')
  assert.equal(recentSentMessage(rows, 3), sent)
  assert.equal(recentSentMessage([...rows, { ...message(8), role: 'user' }], 6), undefined)
  const image = { ...sent, content: '', imageCount: 2 }
  assert.equal(recentSentMessage([image, message(6)], 6), image)
  assert.equal(recentSentMessage([{ ...sent, content: '' }, message(6)], 6), undefined)
  assert.equal(recentSentMessage([message(6)], 6), undefined)
  const sourceQuote = 'Quote 1 · Quoted reply · #5 · 2026-01-01T12:00:00.000Z\n> Earlier text\n> \n> More quoted text'
  const secondQuote = '引用2 · 引用消息 · #6\n> 另一段引用'
  const combined = [sourceQuote, secondQuote, 'Quote 3\n> New quote', 'My own question.\n\nKeep this paragraph.'].join('\n\n')
  assert.equal(sentMessageBody(combined), 'My own question.\n\nKeep this paragraph.')
  assert.equal(sentMessageBody(sourceQuote + '\n\n'), '')
  assert.equal(sentMessageBody('> Earlier single quote\n> \n> More context\n\nMy own question.'), 'My own question.')
  const ordinary = 'Phase 1\r\n> Ordinary Markdown\r\n\r\nMy question'
  assert.equal(sentMessageBody(ordinary), ordinary, 'Do not guess at unrecognized quote headers')
  assert.equal(rows[1]!.content, 'The latest request', 'Reference selection never rewrites canonical messages')
})

test('restored source-less quotes keep their full text while previews show the question', ctx => {
  const text = 'Older quoted text 中文 🙂\r\n\r\n'.repeat(40)
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => JSON.stringify({ role: 'assistant', text }) } })
  ctx.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const restored = readQuotedReply('legacy-session')!
  assert.deepEqual(restored.items, [{ id: 1, role: 'assistant', text }])
  const question = 'My actual question.\n\nKeep this paragraph.'
  const formatted = formatQuotedReply(question, restored, t).content
  assert.equal(sentMessageBody(formatted), question)
  assert.ok(formatted.startsWith('引用1\n> Older quoted text 中文 🙂\n> \n'))
  assert.equal(formatted.match(/Older quoted text 中文 🙂/g)?.length, 40)
  assert.ok(formatted.endsWith('\n\n' + question))
  const mixed = { items: [...restored.items, { id: 2, text: 'Current quote', role: 'user' as const,
    source: { key: 'message/current', sequence: 6, createdAt: '2026-01-01T12:01:00.000Z' } }], nextId: 3 }
  const mixedText = formatQuotedReply(question, mixed, t).content
  assert.equal(sentMessageBody(mixedText), question)
  assert.equal(sentMessageBody(formatQuotedReply('', restored, t).content), '')
})

test('draft quote numbers follow the remaining order without changing identity or source', () => {
  const source = { key: 'message/source', sequence: 8, createdAt: '2026-01-01T12:00:00.000Z' }
  const reply = { nextId: 10, items: [
    { id: 2, text: 'First remaining', role: 'assistant' as const, source },
    { id: 9, text: 'Second remaining', role: 'user' as const },
  ] }
  const before = JSON.stringify(reply)
  const text = formatQuotedReply('Question', reply, t).content
  assert.equal(text, '引用1\n> First remaining\n\n引用2\n> Second remaining\n\nQuestion')
  assert.equal(JSON.stringify(reply), before)
  assert.equal(sentMessageBody(text), 'Question')
  assert.equal(formatQuotedReply('Next', { nextId: 11, items: [reply.items[1]!] }, t).content,
    '引用1\n> Second remaining\n\nNext')
  assert.equal(formatQuotedReply('No quotes', { nextId: 11, items: [] }, t).content, 'No quotes')
})

test('every locale can preview sent numbered quotes independent of the current language', () => {
  for (const catalog of Object.values(catalogs)) {
    assert.equal(sentMessageBody(`${catalog.quoteNumber.replace('{number}', '2')}\n> Excerpt\n\nQuestion`), 'Question')
  }
})

test('nearby cues share a byte budget without displacing quoted text or the question', () => {
  const reply: QuotedReply = { nextId: 6, items: [1, 2, 3, 4, 5].map(id => ({
    id, role: 'assistant', text: `第${id}处\r\n> 原文 🙂`, hint: { side: 'before', text: '界'.repeat(id === 5 ? 33 : 32) },
  })) }
  const withoutHints = { ...reply, items: reply.items.map(({ hint, ...quote }) => quote) }
  const base = formatQuotedReply('Question', withoutHints, t).content
  const display = formatQuotedReply('Question', reply, t)
  assert.match(display.content, /引用1\n> 紧邻上文：界{32}\n> 选中的原文：第1处\n> > 原文 🙂/)
  assert.ok(Buffer.byteLength(display.content) - Buffer.byteLength(base) <= 288)
  assert.deepEqual(display.items.filter(quote => quote.hint).map(quote => quote.id), [1, 2])
  for (const id of [3, 4, 5]) assert.ok(display.content.includes(`引用${id}\n> 第${id}处\n> > 原文 🙂`))
  assert.equal(sentMessageBody(display.content), 'Question')
  const question = 'x'.repeat(65536 - Buffer.byteLength(base) + 'Question'.length)
  const atLimit = formatQuotedReply(question, reply, t)
  assert.equal(atLimit.content, formatQuotedReply(question, withoutHints, t).content)
  assert.equal(Buffer.byteLength(atLimit.content), 65536)
  assert.ok(atLimit.items.every(quote => !quote.hint))
  assert.ok(reply.items.every(quote => quote.hint), 'Budgeting must not discard saved cues')
})
