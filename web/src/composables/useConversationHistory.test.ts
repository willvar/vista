import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, effectScope, nextTick, ref, watch } from 'vue'
import { useConversationHistory } from './useConversationHistory.ts'
import { conversationItems, displayBodyVersion, hydrateMainOutput, mergeMainOutputs } from '@vista/client'
import type { ConversationItem } from '@vista/client'

const item = (sequence: number): ConversationItem => ({ id: String(sequence), displayKey: String(sequence), sequence, displaySequence: sequence, runId: String(sequence), role: 'assistant', content: 'text', createdAt: '' })
const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)) }
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done }); return { promise, resolve } }
const body = (row: ConversationItem, text: string) => [row.displayKey, { version: displayBodyVersion(row), text }] as const
function defaults(items = ref([item(1)])) {
  return { items, session: () => 'a', revision: ref(0), synchronized: () => true, paused: () => false,
    output: async (row: ConversationItem) => new Map([body(row, row.content)]), text: (row: ConversationItem) => row.content,
    hasOlder: () => false, older: async () => {} }
}

test('a viewport change during queue teardown still reads the new row', async () => {
  const scope = effectScope()
  const full = 'Full body '.repeat(1000)
  const source = ref([item(1), { ...item(2), outputTurn: 2, outputBytes: full.length }])
  const reads: string[] = []
  const history = scope.run(() => useConversationHistory({ ...defaults(source), output: async row => {
    reads.push(row.id)
    return new Map([body(row, full)])
  } }))!
  try {
    await settle()
    const oldViewport = history.prepare()
    // The empty batch has finished, but the in-flight marker is cleared by
    // the finally handler in a subsequent microtask.
    await Promise.resolve()
    await Promise.resolve()
    history.setVisible(['2'])
    await oldViewport
    assert.deepEqual(reads, ['2'])
    assert.equal(history.items.value.at(-1)?.content, full)
  } finally { scope.stop() }
})

test('short referenced summaries load missing UTF-8 bytes without rereading complete text', async () => {
  const full = '<v>中&</v> '.repeat(600)
  const bytes = Buffer.byteLength(full)
  assert.ok(bytes < 8192)
  const source = ref([
    { ...item(1), contextSummary: true, outputTurn: 1, outputBytes: bytes, content: full.slice(0, 100) },
    { ...item(2), contextSummary: true, outputTurn: 2, outputBytes: bytes, content: full },
  ])
  const reads: string[] = [], loaded = new Map<string, string>()
  const scope = effectScope()
  try {
    const history = scope.run(() => useConversationHistory({ ...defaults(source),
      output: async row => { reads.push(row.id); loaded.set(row.id, full); return new Map([body(row, full)]) },
      text: row => loaded.get(row.id) ?? row.content,
      release: row => { loaded.delete(row.id) },
    }))!
  history.setVisible(source.value.map(row => row.displayKey))
    await settle()
    assert.equal(history.prepared.value, true)
    assert.deepEqual(reads, ['1'])
    assert.deepEqual(history.items.value.map(row => row.content), [full, full])
    assert.equal(loaded.size, 0)
    history.setVisible(['1', '2'])
    await settle()
    assert.deepEqual(reads, ['1'])
    assert.equal(history.missing.value.size, 0)
  } finally { scope.stop() }
})

test('all fragments of one reply prepare from one shared body before releasing it', async () => {
  const scope = effectScope()
  const fragments = Array.from({ length: 6 }, (_, index) => String(index).repeat(10_000))
  const full = fragments.join('')
  const records = ref(mergeMainOutputs([], fragments.map((_, index) => ({ runId: 'run', taskId: 'main', turn: 1,
    sequence: index * 2 + 2, lastSequence: index * 2 + 2, createdAt: '', bytes: full.length, complete: true,
    offset: index * 10_000, endOffset: (index + 1) * 10_000 }))))
  const reply = { ...item(14), runId: 'run', outputTurn: 1, outputBytes: full.length, content: full.slice(0, 8192) }
  const source = computed(() => conversationItems([reply], records.value))
  let reads = 0, releases = 0
  const history = scope.run(() => useConversationHistory({ ...defaults(), items: source,
    output: async () => {
      reads++
      records.value = records.value.map(record => hydrateMainOutput(record, {
        content: full, offset: 0, nextOffset: full.length, availableBytes: full.length, lastSequence: 12,
      }))
      return new Map(source.value.map(row => body(row, row.content)))
    },
    release: () => {
      releases++
      records.value = records.value.map(record => ({ ...record, content: '', contentSequence: 0, deltas: [], loaded: false }))
    },
  }))!
  history.setVisible(source.value.map(row => row.displayKey))
  await settle()
  assert.equal(history.prepared.value, true)
  assert.deepEqual(history.items.value.map(row => row.content), fragments)
  assert.equal(reads, 1)
  assert.equal(releases, 1)
  assert.ok(records.value.every(record => !record.content && !record.loaded), 'The history owns the prepared fragments, without a second full-body cache')
  scope.stop()
})

test('retry restores every shared fragment and respects a paused history view', async () => {
  const scope = effectScope(), paused = ref(false), gate = deferred()
  const fragments = ['First recovered fragment. '.repeat(400), 'Second recovered fragment. '.repeat(400)]
  const full = fragments.join(''), boundary = fragments[0]!.length
  const records = ref(mergeMainOutputs([], [0, boundary].map((offset, index) => ({
    runId: 'run', taskId: 'main', turn: 1, sequence: index + 2, lastSequence: index + 2,
    createdAt: '', bytes: full.length, complete: true, offset, endOffset: index ? full.length : boundary,
  }))))
  const reply = { ...item(4), runId: 'run', outputTurn: 1, outputBytes: full.length, content: 'Preview.' }
  const source = computed(() => conversationItems([reply], records.value))
  let reads = 0, releases = 0
  const history = scope.run(() => useConversationHistory({ ...defaults(), items: source, paused: () => paused.value,
    output: async () => {
      if (++reads === 1) return undefined
      await gate.promise
      records.value = records.value.map(record => hydrateMainOutput(record, {
        content: full, offset: 0, nextOffset: full.length, availableBytes: full.length, lastSequence: 3,
      }))
      return new Map(source.value.map(row => body(row, row.content)))
    },
    release: () => {
      releases++
      records.value = records.value.map(record => ({ ...record, content: '', contentSequence: 0, deltas: [], loaded: false }))
    },
  }))!
  history.setVisible(source.value.map(row => row.displayKey))
  try {
    await settle()
    assert.equal(reads, 1)
    assert.equal(releases, 0)
    assert.equal(history.missing.value.size, 0)
    const previous = history.items.value
    paused.value = true
    const retry = history.retry(previous[1]!)
    gate.resolve()
    await retry
    await settle()
    assert.equal(history.items.value, previous, 'A retry does not replace rows during native scrolling')
    paused.value = false
    await settle()
    assert.deepEqual(history.items.value.map(row => row.content), fragments)
    assert.equal(reads, 2)
    assert.equal(releases, 1)
    assert.ok(records.value.every(record => !record.loaded && !record.content))
  } finally { scope.stop() }
})

test('a late body retry cannot update a newly selected session', async () => {
  const scope = effectScope(), session = ref('a'), gate = deferred()
  const source = ref([{ ...item(1), content: 'Preview.', outputTurn: 1, outputBytes: 9000 }])
  let reads = 0, releases = 0
  const history = scope.run(() => useConversationHistory({ ...defaults(source), session: () => session.value,
    output: async () => { if (++reads === 1) return undefined; await gate.promise; return new Map(source.value.map(row => body(row, 'Recovered previous-session body'))) },
    text: row => row.outputTurn ? 'Recovered previous-session body' : row.content, release: () => { releases++ },
  }))!
  history.setVisible(source.value.map(row => row.displayKey))
  try {
    await settle()
    const retry = history.retry(history.items.value[0]!)
    session.value = 'b'
    source.value = [{ ...item(1), content: 'New session body', outputTurn: 0, outputBytes: 0 }]
    await settle()
    const previous = history.items.value
    gate.resolve()
    await retry
    await settle()
    assert.equal(history.items.value, previous)
    assert.equal(history.items.value[0]!.content, 'New session body')
    assert.equal(releases, 0)
  } finally { scope.stop() }
})

test('authoritative recovery retries a failed body after clearing its view errors', async () => {
  const scope = effectScope(), revision = ref(0)
  const source = ref([{ ...item(1), content: 'Preview.', outputTurn: 1, outputBytes: 9000 }])
  const full = 'x'.repeat(9000)
  let reads = 0
  const history = scope.run(() => useConversationHistory({ ...defaults(source), revision,
    output: async row => ++reads > 1 ? new Map([body(row, full)]) : undefined, text: () => full,
  }))!
  history.setVisible(source.value.map(row => row.displayKey))
  try {
    await settle()
    assert.equal(history.items.value[0]!.content, 'Preview.')
    assert.equal(reads, 1)
    revision.value++
    await settle()
    assert.equal(reads, 2)
    assert.equal(history.items.value[0]!.content, full)
  } finally { scope.stop() }
})

test('history publishes complete messages while hydrating only the visible missing body', async () => {
  const scope = effectScope(), text = deferred()
  const source = ref(Array.from({ length: 80 }, (_, i) => i === 79 ? item(80) : { ...item(i + 1), outputTurn: i + 1, outputBytes: 9000 }))
  const reads: number[] = []
  const history = scope.run(() => useConversationHistory({ ...defaults(source),
    output: async row => { reads.push(row.sequence); await text.promise; return new Map([body(row, 'x'.repeat(9000))]) },
  }))!
  await settle()
  assert.equal(history.prepared.value, true)
  assert.equal(history.items.value[0]?.sequence, 61)
  assert.equal(history.items.value.at(-1)?.content, 'text')
  assert.deepEqual(reads, [])
  history.setVisible(['79', '80'])
  await settle()
  assert.deepEqual(reads, [79])
  assert.ok(history.missing.value.has('79'))
  assert.equal(history.items.value.at(-1)?.content, 'text')
  text.resolve()
  await settle()
  assert.ok(!history.missing.value.has('79'))
  assert.ok(history.missing.value.has('78'))
  scope.stop()
})

test('a complete saved reply does not hide its final fragment while the turn body is pending', async () => {
  const scope = effectScope(), waiting = deferred()
  const first = 'Opening🙂. ', tail = 'Final answer🙂.', full = first + tail
  const bytes = Buffer.byteLength(full), split = Buffer.byteLength(first)
  const index = { runId: 'split', taskId: 'main', turn: 1, createdAt: '', bytes, complete: true }
  const records = mergeMainOutputs([], [
    { ...index, sequence: 2, lastSequence: 2, offset: 0, endOffset: split },
    { ...index, sequence: 4, lastSequence: 4, offset: split, endOffset: bytes },
  ])
  const reply = { ...item(6), runId: 'split', outputTurn: 1, outputBytes: bytes, content: full }
  const rows = ref(conversationItems([reply], records))
  const history = scope.run(() => useConversationHistory({ ...defaults(rows), output: async () => { await waiting.promise; return undefined } }))!
  history.setVisible(rows.value.map(row => row.displayKey))
  try {
    await settle()
    assert.equal(history.items.value.at(-1)?.content, tail)
    assert.equal(history.missing.value.size, 0)
    rows.value = conversationItems([{ ...reply, content: first }], records)
    await settle()
    assert.ok(history.missing.value.has(rows.value.at(-1)!.displayKey))
  } finally { waiting.resolve(); scope.stop() }
})

test('a late opening index bounds the recent window without resetting a browsed prefix', async () => {
  const scope = effectScope(), source = ref([item(1), item(111)])
  const history = scope.run(() => useConversationHistory(defaults(source)))!
  try {
    await settle()
    assert.deepEqual(history.items.value.map(row => row.sequence), [1, 111])
    source.value = Array.from({ length: 111 }, (_, i) => item(i + 1))
    history.settleOpening()
    await settle()
    assert.equal(history.start.value, 92)
    assert.equal(history.items.value.length, 20)
    await history.earlier()
    history.settleOpening()
    await settle()
    assert.equal(history.start.value, 72)
    assert.equal(history.items.value.at(-1)?.sequence, 111)
  } finally { scope.stop() }
})

test('navigation claims the provisional window before its first index resolves', async () => {
  const scope = effectScope(), source = ref([item(1), item(111)])
  const history = scope.run(() => useConversationHistory(defaults(source)))!
  try {
    // The click may precede even the first snapshot render.
    history.retainWindow()
    await settle()
    source.value = Array.from({ length: 111 }, (_, i) => item(i + 1))
    history.settleOpening()
    await settle()
    assert.equal(history.start.value, 1)
    assert.equal(history.items.value.find(row => row.sequence === 11)?.displayKey, '11')
  } finally { scope.stop() }
})

test('earlier history extends the continuous list and retains its latest end', async () => {
  const scope = effectScope(), source = ref(Array.from({ length: 73 }, (_, index) => item(index + 1)))
  const history = scope.run(() => useConversationHistory(defaults(source)))!
  await settle()
  assert.equal(history.items.value[0]!.sequence, 54)
  await history.earlier()
  await settle()
  assert.equal(history.items.value[0]!.sequence, 34)
  assert.equal(history.items.value.at(-1)!.sequence, 73)
  assert.equal(history.items.value.length, 40)
  await history.earlier()
  await history.earlier()
  await settle()
  assert.deepEqual(history.items.value.map(row => row.sequence), source.value.map(row => row.sequence))
  assert.equal(history.hasEarlier.value, false)
  scope.stop()
})

test('native drag stages older history, new replies and changed text without discarding them', async () => {
  const scope = effectScope(), paused = ref(false), source = ref(Array.from({ length: 40 }, (_, index) => item(index + 1)))
  const history = scope.run(() => useConversationHistory({ ...defaults(source), paused: () => paused.value }))!
  await settle()
  paused.value = true
  await history.earlier()
  source.value = [...source.value.map(row => row.id === '40' ? { ...row, content: 'complete streamed text' } : row), item(41)]
  await settle()
  assert.equal(history.items.value[0]!.sequence, 21)
  assert.equal(history.items.value.at(-1)!.content, 'text')
  assert.equal(history.prepared.value, true)
  paused.value = false
  await settle()
  assert.equal(history.items.value[0]!.sequence, 1)
  assert.equal(history.items.value.at(-1)!.sequence, 41)
  assert.equal(history.items.value.find(row => row.id === '40')!.content, 'complete streamed text')
  scope.stop()
})

test('scrolling near the top coalesces an outstanding history read into one bounded batch', async () => {
  const scope = effectScope(), gate = deferred(), source = ref([item(100)])
  let requests = 0
  const history = scope.run(() => useConversationHistory({ ...defaults(source), hasOlder: () => true,
    older: async () => { requests++; await gate.promise; source.value = [item(99), ...source.value] },
  }))!
  await settle()
  const first = history.earlier()
  void history.earlier()
  void history.earlier()
  await settle()
  assert.equal(requests, 1)
  assert.equal(history.prepending.value, true)
  gate.resolve()
  await first
  await settle()
  assert.deepEqual(history.items.value.map(row => row.id), ['99', '100'])
  assert.equal(history.prepending.value, false)
  scope.stop()
})

test('transport reconnect keeps displayed history readable while snapshot replacement prepares anew', async () => {
  const scope = effectScope(), synchronized = ref(true), revision = ref(0)
  const history = scope.run(() => useConversationHistory({ ...defaults(), revision, synchronized: () => synchronized.value }))!
  await settle()
  synchronized.value = false
  await settle()
  assert.equal(history.prepared.value, true)
  assert.equal(history.items.value.length, 1)
  synchronized.value = true
  await settle()
  revision.value++
  await settle()
  assert.equal(history.prepared.value, true)
  assert.equal(history.items.value.length, 1)
  scope.stop()
})

test('body eviction preserves all indexes and rehydrates only the newly visible body', async () => {
  const scope = effectScope()
  const source = ref(Array.from({ length: 80 }, (_, index) => ({ ...item(index + 1), outputTurn: index + 1, outputBytes: 300_000 })))
  const loaded = new Map<string, string>(), reads: string[] = []
  const history = scope.run(() => useConversationHistory({ ...defaults(source),
    output: async row => { reads.push(row.id); loaded.set(row.id, row.id + 'x'.repeat(150_000)); return new Map([body(row, loaded.get(row.id)!)]) },
    text: row => loaded.get(row.id) ?? row.content,
    release: row => { loaded.delete(row.id) },
  }))!
  await settle()
  history.setVisible(['80'])
  await history.earlier()
  await history.earlier()
  await history.earlier()
  await settle()
  assert.equal(history.items.value.length, 80)
  assert.equal(loaded.size, 0, 'The source does not retain copies of full historical bodies')
  assert.ok(history.items.value.filter(row => row.content.length > 8192).length <= 32)
  assert.ok(history.items.value.reduce((sum, row) => sum + row.content.length * 2, 0) < 9 * 1024 * 1024)
  assert.equal(history.missing.value.has('80'), false, 'Visible bodies survive cache pressure')
  const target = history.items.value.find(row => history.missing.value.has(row.displayKey))!
  const before = reads.length
  history.setVisible([target.displayKey])
  await settle()
  assert.equal(reads.length, before + 1)
  assert.equal(reads.at(-1), target.id)
  assert.equal(history.missing.value.has(target.id), false)
  assert.ok(history.items.value.find(row => row.id === target.id)!.content.endsWith('x'.repeat(150_000)))
  scope.stop()
})

test('authoritative recovery prepares a replacement without discarding the browsed prefix', async () => {
  const scope = effectScope(), source = ref(Array.from({ length: 60 }, (_, index) => item(index + 1))), revision = ref(0)
  const history = scope.run(() => useConversationHistory({ ...defaults(source), revision }))!
  await settle()
  await history.earlier()
  await settle()
  source.value = [...source.value, item(61)]
  revision.value++
  await settle()
  assert.equal(history.prepared.value, true)
  assert.equal(history.items.value[0]!.sequence, 21)
  assert.equal(history.items.value.at(-1)!.sequence, 61)
  scope.stop()
})

test('a final message reuses its already prepared complete streaming body', async () => {
  const scope = effectScope(), text = 'Complete streamed text. '.repeat(500)
  const record = { runId: 'run', taskId: 'main', turn: 1, sequence: 2, lastSequence: 5, createdAt: '', bytes: text.length,
    complete: true, content: text, contentSequence: 5, loaded: true, deltas: [],
    spans: [{ sequence: 2, lastSequence: 5, createdAt: '', offset: 0, endOffset: text.length, closed: true }] }
  const source = ref<ConversationItem[]>([{ ...item(2), id: 'output/run/main/1', displayKey: 'output/run/main/1', runId: 'run',
    outputTurn: 1, outputBytes: text.length, mainOutput: record, progress: true, content: text }])
  let reads = 0
  const history = scope.run(() => useConversationHistory({ ...defaults(source), output: async row => { reads++; return new Map([body(row, row.content)]) } }))!
  history.setVisible(source.value.map(row => row.displayKey))
  await settle()
  source.value = [{ ...item(6), id: 'formal-reply', displayKey: 'output/run/main/1', displaySequence: 2, runId: 'run',
    outputTurn: 1, outputBytes: text.length, content: 'Short persisted preview.' }]
  await settle()
  assert.equal(reads, 1)
  assert.equal(history.items.value[0]!.content, text)
  assert.equal(history.items.value[0]!.progress, undefined)
  scope.stop()
})

test('visible keys and equivalent source projections preserve prepared rows without publishing again', async () => {
  const scope = effectScope(), source = ref(Array.from({ length: 1000 }, (_, index) => item(index + 1)))
  let texts = 0, reads = 0, publications = 0
  const history = scope.run(() => useConversationHistory({ ...defaults(source),
    output: async row => { reads++; return new Map([body(row, row.content)]) }, text: row => { texts++; return row.content },
  }))!
  await settle()
  while (history.hasEarlier.value) { await history.earlier(); await settle() }
  const previous = history.items.value
  scope.run(() => watch(history.items, () => { publications++ }, { flush: 'sync' }))
  texts = 0
  history.setVisible(['998', '999', '1000'])
  await settle()
  assert.equal(history.items.value, previous)
  assert.equal(publications, 0)
  assert.equal(texts, 0)
  source.value = source.value.map(row => ({ ...row }))
  await settle()
  assert.equal(history.items.value, previous, 'Regenerated indexes with unchanged fields do not replace rows')
  source.value = [...source.value, item(1001)]
  await settle()
  assert.equal(publications, 1)
  assert.equal(texts, 1)
  assert.equal(reads, 0, 'Short messages never enter the output hydration queue')
  assert.equal(history.items.value.length, 1001)
  assert.ok(previous.every((row, index) => history.items.value[index] === row))
  scope.stop()
})

test('changed metadata and text still replace the affected row once', async () => {
  const scope = effectScope(), source = ref([item(1), item(2)])
  const history = scope.run(() => useConversationHistory(defaults(source)))!
  await settle()
  const first = history.items.value[0]
  source.value = [source.value[0]!, { ...source.value[1]!, content: 'corrected text', provider: 'identified-provider' }]
  await settle()
  assert.equal(history.items.value[0], first)
  assert.equal(history.items.value[1]!.content, 'corrected text')
  assert.equal(history.items.value[1]!.provider, 'identified-provider')
  scope.stop()
})

test('newer history eviction advances start so subsequent earlier paging works cleanly', async () => {
  const scope = effectScope()
  const source = ref(Array.from({ length: 10 }, (_, index) => item(index + 1)))
  const hasOlder = ref(false), hasNewer = ref(true)
  let olderCalls = 0, newerCalls = 0
  const history = scope.run(() => useConversationHistory({
    ...defaults(source),
    hasOlder: () => hasOlder.value,
    hasNewer: () => hasNewer.value,
    older: async () => {
      olderCalls++
      source.value = [item(1), item(2), item(3), ...source.value.slice(0, 7)]
      hasOlder.value = false; hasNewer.value = true
    },
    newer: async () => {
      newerCalls++
      source.value = [...source.value.slice(3), item(11), item(12), item(13)]
      hasOlder.value = true; hasNewer.value = false
    },
  }))!
  await settle()
  assert.equal(history.start.value, 1)
  await history.newer()
  await settle()
  assert.equal(newerCalls, 1)
  assert.equal(history.start.value, 4)
  assert.deepEqual(history.items.value.map(row => row.sequence), [4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
  await history.earlier()
  await settle()
  assert.equal(olderCalls, 1)
  assert.equal(history.start.value, 1)
  assert.deepEqual(history.items.value.map(row => row.sequence), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  scope.stop()
})
