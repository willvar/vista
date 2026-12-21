import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LIVE_ENTER_ATTR,
  applyLiveEntry,
  clearLiveEntry,
  createLiveEntryTracker,
  liveEntryClass,
} from './useLiveEntryMotion.ts'

function createFakeElement() {
  const classes = new Set<string>()
  const attrs = new Map<string, string>()
  const listeners = new Map<string, Array<() => void>>()
  return {
    classList: {
      add: (name: string) => { classes.add(name) },
      remove: (name: string) => { classes.delete(name) },
      contains: (name: string) => classes.has(name),
    },
    setAttribute: (name: string, value: string) => { attrs.set(name, value) },
    getAttribute: (name: string) => attrs.get(name) ?? null,
    removeAttribute: (name: string) => { attrs.delete(name) },
    addEventListener: (type: string, handler: () => void) => {
      const list = listeners.get(type) || []
      list.push(handler)
      listeners.set(type, list)
    },
    removeEventListener: (type: string, handler: () => void) => {
      const list = listeners.get(type)
      if (!list) return
      const index = list.indexOf(handler)
      if (index >= 0) list.splice(index, 1)
    },
    dispatchAnimationEnd() {
      const list = [...(listeners.get('animationend') || [])]
      listeners.delete('animationend')
      for (const handler of list) handler()
    },
  }
}

test('historical session load, older prepends, and virtual remounts never animate', () => {
  const tracker = createLiveEntryTracker()
  // Initial load before presentation completes: items record watermark and never animate.
  assert.equal(tracker.claim('msg:1', 10, 'user'), '')
  assert.equal(tracker.claim('msg:2', 12, 'card'), '')
  assert.equal(tracker.claim('footer:2', 12, 'footer'), '')
  tracker.arm(20)
  assert.equal(tracker.armed, true)
  assert.equal(tracker.watermark, 20)

  // Scrolling up loads older history (sequence <= watermark): never animates.
  assert.equal(tracker.claim('msg:old', 5, 'user'), '')
  assert.equal(tracker.claim('trace:old', 18, 'step'), '')

  // Live newly arrived items (sequence > watermark) animate exactly once.
  assert.equal(tracker.claim('msg:new-user', 21, 'user'), 'user')
  assert.equal(tracker.claim('trace:tool-1', 22, 'step'), 'step')
  assert.equal(tracker.claim('gen:img-1', 23, 'card'), 'card')
  assert.equal(tracker.claim('footer:reply-1', 24, 'footer'), 'footer')

  // Virtual window unmount/remount repeats the same key: never re-animates.
  assert.equal(tracker.claim('msg:new-user', 21, 'user'), '')
  assert.equal(tracker.claim('trace:tool-1', 22, 'step'), '')
  assert.equal(tracker.claim('footer:reply-1', 24, 'footer'), '')
})

test('sending from the welcome screen arms the new session so the first message animates', () => {
  const tracker = createLiveEntryTracker()
  tracker.markWelcomeSend()
  tracker.reset()
  assert.equal(tracker.armed, true)
  assert.equal(tracker.watermark, 0)
  // arm() on presentation must not raise the watermark above the first welcome message.
  tracker.arm(1)
  assert.equal(tracker.watermark, 0)
  assert.equal(tracker.claim('msg:first', 1, 'user'), 'user')
  assert.equal(tracker.claim('msg:first', 1, 'user'), '')

  // Switching afterward to another existing session disarms again until presented.
  tracker.reset()
  assert.equal(tracker.armed, false)
  assert.equal(tracker.claim('msg:existing', 1, 'user'), '')
})

test('ephemeral live UI (execution bar, pending input, question card) animates only after armed', () => {
  const tracker = createLiveEntryTracker()
  assert.equal(tracker.claim('exec:existing-run', 0, 'status'), '')
  assert.equal(tracker.claim('pending:existing', 0, 'step'), '')
  tracker.arm(10)
  assert.equal(tracker.claim('exec:new-run', 0, 'status'), 'status')
  assert.equal(tracker.claim('pending:new-1', 0, 'step'), 'step')
  assert.equal(tracker.claim('question:run-2/call-1', 0, 'card'), 'card')
  assert.equal(tracker.claim('exec:new-run', 0, 'status'), '')
})

test('applyLiveEntry adds class/attribute before paint and cleans up cleanly on animationend', () => {
  const tracker = createLiveEntryTracker()
  tracker.arm(10)
  const el = createFakeElement()
  applyLiveEntry(el as unknown as HTMLElement, { tracker, key: 'trace:1', sequence: 11, kind: 'step' })
  assert.equal(el.classList.contains(liveEntryClass('step')), true)
  assert.equal(el.getAttribute(LIVE_ENTER_ATTR), 'step')

  el.dispatchAnimationEnd()
  assert.equal(el.classList.contains(liveEntryClass('step')), false)
  assert.equal(el.getAttribute(LIVE_ENTER_ATTR), null)
  clearLiveEntry(el as unknown as HTMLElement)
})

test('enabled=false does not mark key seen so a deferred state cannot consume the entry slot', () => {
  const tracker = createLiveEntryTracker()
  tracker.arm(5)
  const el = createFakeElement()
  applyLiveEntry(el as unknown as HTMLElement, { tracker, key: 'card:1', sequence: 6, kind: 'card', enabled: false })
  assert.equal(el.getAttribute(LIVE_ENTER_ATTR), null)
  assert.equal(tracker.claim('card:1', 6, 'card'), 'card')
})

test('claimStream suppresses recovered or remounted streams and allows live first-arrival streams once', () => {
  const tracker = createLiveEntryTracker()
  // Snapshot recovery before arming: existing in-flight reply and reasoning do not animate.
  assert.equal(tracker.claimStream('msg:output/r1/main/1', 8), false)
  assert.equal(tracker.claimStream('trace:trace-r1-0-reasoning%2Fmain%2F1', 7), false)
  tracker.arm(10)

  // Late mount of an item at or below the presented watermark never replays.
  assert.equal(tracker.claimStream('msg:output/r1/main/0', 10), false)
  assert.equal(tracker.claimStream('msg:output/r1/main/1', 8), false)

  // Genuinely new live reply and reasoning blocks animate exactly once.
  assert.equal(tracker.claimStream('trace:trace-r2-0-reasoning%2Fmain%2F1', 11), true)
  assert.equal(tracker.claimStream('msg:output/r2/main/1', 12), true)

  // Virtual/DOM remounts of already-rendered live blocks do not replay.
  assert.equal(tracker.claimStream('trace:trace-r2-0-reasoning%2Fmain%2F1', 11), false)
  assert.equal(tracker.claimStream('msg:output/r2/main/1', 12), false)

  // Entry and stream tracking namespaces do not collide, and reset clears state on session switch.
  assert.equal(tracker.claim('msg:output/r2/main/1', 12, 'card'), 'card')
  tracker.reset()
  assert.equal(tracker.armed, false)
  assert.equal(tracker.claimStream('msg:output/r2/main/1', 12), false)
  tracker.arm(12)
  assert.equal(tracker.claimStream('msg:output/r2/main/1', 12), false)
  assert.equal(tracker.claimStream('msg:output/r3/main/1', 13), true)
})

test('bounded tracker eviction advances sequence watermarks without replaying evicted blocks', () => {
  const tracker = createLiveEntryTracker({ maxEntries: 2, maxStreams: 2 })
  tracker.arm(0)
  assert.equal(tracker.claimStream('s1', 1), true)
  assert.equal(tracker.claimStream('s2', 2), true)
  assert.equal(tracker.claimStream('s3', 3), true)
  // s1 was evicted from the bounded map, but its sequence is still covered by the stream watermark.
  assert.equal(tracker.claimStream('s1', 1), false)
  assert.equal(tracker.claimStream('s2', 2), false)
  assert.equal(tracker.claimStream('s4', 4), true)

  assert.equal(tracker.claim('e1', 10, 'step'), 'step')
  assert.equal(tracker.claim('e2', 11, 'step'), 'step')
  assert.equal(tracker.claim('e3', 12, 'step'), 'step')
  assert.equal(tracker.claim('e1', 10, 'step'), '')
  assert.equal(tracker.claim('e4', 13, 'step'), 'step')
})

test('claimStream rejects empty keys', () => {
  const tracker = createLiveEntryTracker()
  tracker.arm(0)
  assert.equal(tracker.claimStream('', 1), false)
})
