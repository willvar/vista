import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, ref } from 'vue'
import { advancePacedCursor, usePacedText } from './usePacedText.ts'

test('advancePacedCursor preserves UTF-16 surrogate pairs and repeated markdown delimiters', () => {
  assert.equal(advancePacedCursor('😀你好', 0, 1), 2)
  assert.equal(advancePacedCursor('**粗体**', 0, 1), 2)
  assert.equal(advancePacedCursor('### 标题', 0, 1), 3)
})

test('usePacedText smoothly drains burst chunks across frames and flushes immediately on completion', t => {
  const queue: Array<(now: number) => void> = []
  let nextId = 1
  const origRaf = globalThis.requestAnimationFrame
  const origCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    queue.push(cb)
    return nextId++
  }
  globalThis.cancelAnimationFrame = () => {
    queue.length = 0
  }
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancel
  })

  const scope = effectScope()
  t.after(() => scope.stop())
  const source = ref('你好，这是一段模拟后台批量推送的二十多个字符。')
  const streaming = ref(true)
  const paced = scope.run(() => usePacedText(() => source.value, () => streaming.value))!

  // Initial mount renders first few chars immediately (never empty) and schedules pacing.
  assert.equal(paced.value, '你好，')
  assert.equal(queue.length, 1)

  // Step forward in 30ms increments and confirm monotonic growth.
  let now = 100
  let steps = 0
  while (queue.length && steps < 20) {
    const prevLen: number = paced.value.length
    const cb = queue.shift()!
    now += 30
    cb(now)
    assert.ok(paced.value.length >= prevLen)
    steps++
  }
  assert.equal(paced.value, source.value)
  assert.ok(steps >= 3, `expected multi-step pacing, got ${steps}`)

  // New burst followed by immediate completion flushes synchronously.
  source.value += '后面还有一大段马上结束的文字内容。'
  assert.ok(paced.value.length < source.value.length)
  streaming.value = false
  assert.equal(paced.value, source.value)
})

test('usePacedText does not pace long mid-stream rejoins, huge bursts, or non-streaming text', t => {
  const queue: Array<(now: number) => void> = []
  const origRaf = globalThis.requestAnimationFrame
  const origCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => { queue.push(cb); return queue.length }
  globalThis.cancelAnimationFrame = () => { queue.length = 0 }
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancel
  })

  const scope = effectScope()
  t.after(() => scope.stop())
  const longText = '长'.repeat(200)
  const paced = scope.run(() => usePacedText(() => longText, () => true))!
  assert.equal(paced.value, longText)

  // A massive single delta bypasses per-frame re-parsing and flushes immediately.
  const source = ref('短开场')
  const streaming = ref(true)
  const burst = scope.run(() => usePacedText(() => source.value, () => streaming.value))!
  source.value += '大'.repeat(600)
  assert.equal(burst.value, source.value)
})

test('usePacedText renders recovered or remounted initial text intact when animateInitial is false, then paces appended suffixes', t => {
  const queue: Array<(now: number) => void> = []
  const origRaf = globalThis.requestAnimationFrame
  const origCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => { queue.push(cb); return queue.length }
  globalThis.cancelAnimationFrame = () => { queue.length = 0 }
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancel
  })

  const scope = effectScope()
  t.after(() => scope.stop())
  const source = ref('Start **clear')
  const streaming = ref(true)
  const paced = scope.run(() => usePacedText(() => source.value, () => streaming.value, { animateInitial: false }))!

  // Recovered short text renders completely on first render without scheduling pacing.
  assert.equal(paced.value, 'Start **clear')
  assert.equal(queue.length, 0)

  // Appended suffix still paces smoothly across frames.
  source.value = 'Start **clearly** now.'
  assert.equal(paced.value, 'Start **clear')
  assert.equal(queue.length, 1)
  let now = 100
  while (queue.length) {
    const cb = queue.shift()!
    now += 30
    cb(now)
  }
  assert.equal(paced.value, 'Start **clearly** now.')
})
