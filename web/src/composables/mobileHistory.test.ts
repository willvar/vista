import assert from 'node:assert/strict'
import test from 'node:test'
import type { Router, RouterHistory } from 'vue-router'
import { mobileBackHistory } from './mobileHistory.ts'

type Listener = Parameters<RouterHistory['listen']>[0]
type Tail = Parameters<Router['afterEach']>[0]

function historyFixture(initial: number, consume: () => boolean, locations = ['/home', '/settings', '/editor', '/details']) {
  let position = initial
  let callback: Listener | undefined
  let afterEach!: Tail
  const go: [number, boolean?][] = []
  const delivered: string[] = []
  const base: RouterHistory = {
    base: '',
    get location() { return locations[position]! },
    get state() { return { position } },
    go(delta, notify) { go.push([delta, notify]) },
    listen(next) { callback = next; return () => { callback = undefined } },
    createHref: value => value,
    replace() {}, push() {}, destroy() {},
  }
  const adapter = mobileBackHistory(base, consume)
  adapter.bind({ beforeEach() {}, afterEach(tail: Tail) { afterEach = tail }, onError() {} } as unknown as Router)
  adapter.history.listen(to => { delivered.push(to) })
  function settle(location = base.location, failure?: Parameters<Tail>[2]) {
    afterEach({ fullPath: location } as Parameters<Tail>[0], {} as Parameters<Tail>[1], failure)
  }
  settle()
  function pop(to: number) {
    const from = position
    position = to
    const delta = to - from
    callback?.(base.location, locations[from]!, { type: 'pop', direction: delta < 0 ? 'back' : 'forward', delta } as Parameters<Listener>[2])
  }
  return { ...adapter, go, delivered, pop, settle }
}

test('a consumed pop restores the actual entry even if both locations are identical', () => {
  const fixture = historyFixture(2, () => true, ['/home', '/editor', '/editor', '/details'])
  fixture.pop(1)
  assert.deepEqual(fixture.go, [[1, undefined]])
  assert.equal(fixture.restoring(), true)
  fixture.pop(2)
  assert.equal(fixture.restoring(), false)
  assert.deepEqual(fixture.delivered, [])
  fixture.pop(3)
  assert.deepEqual(fixture.delivered, ['/details'])
})

test('after a second Back cancels a routed guard, its late rollback does not move the restored cursor', () => {
  let confirmation = false
  const fixture = historyFixture(3, () => confirmation)
  fixture.pop(2)
  confirmation = true
  fixture.pop(1)
  fixture.pop(3)
  fixture.history.go(1, false)
  assert.deepEqual(fixture.go, [[2, undefined]])
  assert.deepEqual(fixture.delivered, ['/editor'])
  fixture.settle('/editor', new Error('aborted') as Parameters<Tail>[2])
  fixture.history.go(1, false)
  assert.deepEqual(fixture.go, [[2, undefined], [1, false]])
})

test('a rapid extra Back is not delivered or duplicated while the cursor is recovering', () => {
  const fixture = historyFixture(3, () => true)
  fixture.pop(2)
  fixture.pop(1)
  assert.deepEqual(fixture.go, [[1, undefined]])
  fixture.pop(2)
  assert.deepEqual(fixture.go, [[1, undefined], [1, undefined]])
  fixture.pop(3)
  assert.equal(fixture.restoring(), false)
  assert.deepEqual(fixture.delivered, [])
})
