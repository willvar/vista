import test from 'node:test'
import assert from 'node:assert/strict'
import { generationCards } from './generationCards.ts'
import { conversationTimeline } from './conversationTimeline.ts'
import { markdownResourceImages } from '../ui/markdown.ts'
import type { ConversationItem } from '@vista/client'

const running = { sequence: 6, kind: 'tool', data: { runId: 'run', status: 'started', tool: { name: 'generate_video', callId: 'tool-1', sourceSequence: 5 } } }

test('generation projection keeps the original message and ignores a late duplicate start', () => {
  const hash = '0'.repeat(64)
  const done = { sequence: 22, kind: 'tool', data: { ...running.data, status: 'succeeded', tool: { ...running.data.tool, generated: { hash } } } }
  const pending = generationCards([running])[0]
  assert.equal(pending?.status, 'started')
  const result = generationCards([done, running, { ...running, sequence: 25 }])
  assert.deepEqual(result, [{ key: pending?.key, kind: 'video', runId: 'run', source: 5, sequence: 22, status: 'succeeded', hash }])
  const messages = [5, 8, 30].map(n => ({ displayKey: `message/${n}`, displaySequence: n }) as ConversationItem)
  assert.deepEqual(conversationTimeline(messages, {}, 0, result).map(row => row.sequence), [5, 8, 22, 30])
})

test('stopped execution is not reported as upstream cancellation', () => {
  const [stopped] = generationCards([running, { sequence: 9, kind: 'run_finished', data: { runId: 'run' } }])
  assert.deepEqual([stopped?.status, stopped?.sequence], ['stopped', 9])
  const canceled = { sequence: 9, kind: 'tool', data: { ...running.data, status: 'failed', tool: { ...running.data.tool, mediaState: 'canceled' } } }
  assert.equal(generationCards([running, canceled])[0]?.status, 'canceled')
})

test('only actual Markdown images in this conversation scope can replace a generated preview', () => {
  const hash = 'a'.repeat(64), root = new URL('http://localhost/api/sessions/fixture/resources/')
  const local = root.pathname + hash
  const content = [
    `![Result][image]`, '', `[image]: ${local}?download=0`, '',
    `[Plain link](${local})`, `\`![inline code](${local})\``, '',
    '```md', `![fenced code](${local})`, '```', '',
    `![Another session](${local.replace('/fixture/', '/other/')})`,
    `![Foreign origin](https://example.test${local})`,
  ].join('\n')
  assert.deepEqual(markdownResourceImages(content, root, root.origin + '/sessions/fixture'), [hash])
})
