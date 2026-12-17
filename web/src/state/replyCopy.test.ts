import assert from 'node:assert/strict'
import test from 'node:test'
import type { MainOutput, Message } from '@vista/client'
import { readReplyCopy } from './replyCopy.ts'

const createdAt = '2026-01-02T03:04:05Z'
const mainText = '准备📝接着看。'
const reportText = '还有 48 张活动卡。\n\n完整核对已保存。'
const message = (id: string, role: string, sequence: number, content: string, data: Partial<Message> = {}): Message => ({
  id, role, runId: 'work', sequence, content, createdAt, ...data,
})

test('copy hydrates the complete visible reply, including an off-page continuation and an intervening report', async () => {
  const preceding = message('previous', 'assistant', 4, '别的一轮')
  const user = message('user', 'user', 5, '这轮检查什么？')
  const part = message('first', 'assistant', 16, '短预览', { resultsAfter: 4, outputTurn: 1, outputBytes: Buffer.byteLength(mainText) })
  const reply = message('final', 'assistant', 23, '物料够用。', { resultsAfter: 16 })
  const indexes: MainOutput[] = [
    { runId: 'work', taskId: 'main', turn: 1, sequence: 7, lastSequence: 8, createdAt, complete: true, bytes: Buffer.byteLength(mainText), offset: 0, endOffset: Buffer.byteLength('准备📝') },
    { runId: 'work', taskId: 'main', turn: 1, sequence: 14, lastSequence: 15, createdAt, complete: true, bytes: Buffer.byteLength(mainText), offset: Buffer.byteLength('准备📝'), endOffset: Buffer.byteLength(mainText) },
  ]
  const requests: string[] = []
  async function read<T>(path: string): Promise<T> {
    requests.push(path)
    switch (path) {
      case '/sessions/s/messages?before=23': return [preceding, user, part] as T
      case '/sessions/s/runs/work/main-outputs?before=24': return indexes as T
      case '/sessions/s/runs/work/overview?after=4&through=23': return { events: [
        { sequence: 3, kind: 'agent_task', createdAt, data: { runId: 'work', task: { id: 'unrelated', status: 'succeeded', report: { runId: 'work', turn: 99, bytes: 13 } } } },
        { sequence: 10, kind: 'agent_task', createdAt, data: { runId: 'work', task: { id: 'child', parentId: 'main', join: 'required', status: 'succeeded', report: { runId: 'work', turn: 2, bytes: Buffer.byteLength(reportText) } } } },
        { sequence: 21, kind: 'tool', createdAt, data: { runId: 'work', status: 'failed', tool: { name: 'shell', callId: 'shell' }, content: 'private diagnostic' } },
      ] } as T
      case '/sessions/s/runs/work/model-output?turn=1&full=1': return { content: mainText } as T
      case '/sessions/s/runs/work/model-output?turn=2&full=1': return { content: reportText } as T
      default: throw new Error(`Unexpected read: ${path}`)
    }
  }
  const text = await readReplyCopy(read, 's', reply, [reply], true)
  assert.deepEqual(text, ['准备📝', reportText, '接着看。', '物料够用。'])
  assert.equal(requests.filter(path => path.endsWith('turn=1&full=1')).length, 1)
  const noReport = <T>(path: string) => path.includes('/overview?') ? Promise.resolve({ events: [] } as T) : read<T>(path)
  assert.deepEqual(await readReplyCopy(noReport, 's', reply, [reply], true), [mainText, '物料够用。'])
  const incomplete = <T>(path: string) => path.endsWith('turn=2&full=1') ? Promise.resolve({ content: '截断了' } as T) : read<T>(path)
  await assert.rejects(readReplyCopy(incomplete, 's', reply, [reply], true), /incomplete/)
})
