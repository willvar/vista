import test from 'node:test'
import assert from 'node:assert/strict'
import { writeClipboardText } from '../ui/clipboard.ts'

function withGlobals<T>(overrides: { navigator?: unknown; document?: unknown }, run: () => Promise<T>): Promise<T> {
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  if ('navigator' in overrides) Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: overrides.navigator })
  if ('document' in overrides) Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: overrides.document })
  return run().finally(() => {
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
    else delete (globalThis as Record<string, unknown>).navigator
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument)
    else delete (globalThis as Record<string, unknown>).document
  })
}

type FakeNode = {
  value?: string
  style: { cssText: string }
  children: FakeNode[]
  parent?: FakeNode
  selected: boolean
  focused: boolean
  focusOptions?: unknown[]
  append: (node: FakeNode) => void
  remove: () => void
  select: () => void
  focus: (options?: unknown) => void
  closest?: (selector: string) => FakeNode | null
}

function makeNode(closestTarget: FakeNode | null = null): FakeNode {
  const node: FakeNode = {
    style: { cssText: '' },
    children: [],
    selected: false,
    focused: false,
    focusOptions: [],
    append(child) { child.parent = node; node.children.push(child) },
    remove() {
      if (!node.parent) return
      const index = node.parent.children.indexOf(node)
      if (index >= 0) node.parent.children.splice(index, 1)
      node.parent = undefined
    },
    select() { node.selected = true },
    focus(options) { node.focused = true; node.focusOptions?.push(options) },
    closest: () => closestTarget,
  }
  return node
}

test('writeClipboardText uses navigator.clipboard.writeText when available and propagates rejections', async () => {
  const writes: string[] = []
  await withGlobals({ navigator: { clipboard: { writeText: async (text: string) => { writes.push(text) } } } }, async () => {
    await writeClipboardText('hello', 'failed')
  })
  assert.deepEqual(writes, ['hello'])

  await withGlobals({ navigator: { clipboard: { writeText: async () => { throw new Error('denied') } } } }, async () => {
    await assert.rejects(writeClipboardText('hello', 'failed'), /denied/)
  })
})

test('writeClipboardText falls back to execCommand inside the active dialog and restores focus', async () => {
  const body = makeNode()
  const dialog = makeNode()
  const trigger = makeNode(dialog)
  let created: FakeNode | undefined
  let copiedDuringCommand = ''
  let mountedInDialog = false

  const fakeDocument = {
    activeElement: trigger,
    body,
    querySelectorAll: () => [dialog],
    createElement(tag: string) {
      assert.equal(tag, 'textarea')
      created = makeNode()
      return created
    },
    execCommand(command: string) {
      assert.equal(command, 'copy')
      copiedDuringCommand = created?.value ?? ''
      mountedInDialog = created?.parent === dialog && Boolean(created?.selected)
      return true
    },
  }

  await withGlobals({ navigator: {}, document: fakeDocument }, async () => {
    await writeClipboardText('plain-http-payload', 'Copy failed')
  })

  assert.equal(copiedDuringCommand, 'plain-http-payload')
  assert.equal(mountedInDialog, true)
  assert.equal(dialog.children.length, 0)
  assert.equal(body.children.length, 0)
  assert.equal(trigger.focused, true)
  assert.deepEqual(trigger.focusOptions, [{ preventScroll: true }])
})

test('writeClipboardText falls back to the topmost open dialog when activeElement is outside and cleans up on failure', async () => {
  const body = makeNode()
  const dialog = makeNode()
  let created: FakeNode | undefined

  const fakeDocument = {
    activeElement: body,
    body,
    querySelectorAll: () => [dialog],
    createElement() {
      created = makeNode()
      return created
    },
    execCommand() { return false },
  }

  await withGlobals({ navigator: {}, document: fakeDocument }, async () => {
    await assert.rejects(writeClipboardText('data', 'Could not copy.'), /Could not copy\./)
  })

  assert.equal(created?.parent, undefined)
  assert.equal(dialog.children.length, 0)
  assert.equal(body.focused, true)
})
