import assert from 'node:assert/strict'
import test from 'node:test'
import {
  STREAM_REVEAL_ATTR,
  STREAM_REVEAL_BLOCK_CLASS,
  STREAM_REVEAL_CLASS,
  STREAM_REVEAL_INLINE_ATTR,
  commonPrefixLength,
  patchStreamingFragment,
  settleAllReveals,
  settleRevealElement,
  shouldAnimateInitialFragment,
} from '../ui/streamingMarkdown.ts'
import { createLiveEntryTracker } from './useLiveEntryMotion.ts'
import { mountStreamHtml, unmountStreamHtml, updateStreamHtml } from './useStreamingHtml.ts'

class FakeNode {
  nodeType: number
  parentNode: FakeContainer | null = null
  ownerDocument: FakeDocument
  constructor(nodeType: number, doc: FakeDocument) {
    this.nodeType = nodeType
    this.ownerDocument = doc
  }
  get isConnected(): boolean {
    let current: FakeNode | null = this
    while (current) {
      if (current === this.ownerDocument.root) return true
      current = current.parentNode
    }
    return false
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const index = this.parentNode.childNodes.indexOf(this)
    return index > 0 ? this.parentNode.childNodes[index - 1]! : null
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const index = this.parentNode.childNodes.indexOf(this)
    return index >= 0 && index + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[index + 1]! : null
  }
}

class FakeText extends FakeNode {
  nodeValue: string
  constructor(value: string, doc: FakeDocument) {
    super(3, doc)
    this.nodeValue = value
  }
  get textContent() { return this.nodeValue }
  set textContent(value: string) { this.nodeValue = value }
  cloneNode() { return new FakeText(this.nodeValue, this.ownerDocument) }
}

class FakeContainer extends FakeNode {
  childNodes: FakeNode[] = []
  get firstChild() { return this.childNodes[0] || null }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null }
  get textContent(): string {
    return this.childNodes.map(child => child instanceof FakeText ? child.nodeValue : (child as FakeContainer).textContent).join('')
  }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value) this.appendChild(new FakeText(value, this.ownerDocument))
  }
  insertBefore(node: FakeNode, anchor: FakeNode | null) {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    if (!anchor) {
      this.childNodes.push(node)
      return node
    }
    const index = this.childNodes.indexOf(anchor)
    if (index < 0) this.childNodes.push(node)
    else this.childNodes.splice(index, 0, node)
    return node
  }
  appendChild(node: FakeNode) { return this.insertBefore(node, null) }
  removeChild(node: FakeNode) {
    const index = this.childNodes.indexOf(node)
    if (index >= 0) this.childNodes.splice(index, 1)
    node.parentNode = null
    return node
  }
  replaceChild(next: FakeNode, old: FakeNode) {
    const index = this.childNodes.indexOf(old)
    if (index < 0) throw new Error('node not found')
    if (next.parentNode) next.parentNode.removeChild(next)
    old.parentNode = null
    next.parentNode = this
    this.childNodes[index] = next
    return old
  }
  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.split(',').map(part => part.trim())
    const out: FakeElement[] = []
    const visit = (parent: FakeContainer) => {
      for (const child of parent.childNodes) {
        if (!(child instanceof FakeElement)) continue
        if (parts.some(part => matchesSimple(child, part))) out.push(child)
        visit(child)
      }
    }
    visit(this)
    return out
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] || null
  }
}

function matchesSimple(element: FakeElement, selector: string): boolean {
  if (selector.startsWith('[') && selector.endsWith(']')) {
    return element.hasAttribute(selector.slice(1, -1))
  }
  if (selector.startsWith('.')) {
    return element.classList.contains(selector.slice(1))
  }
  return element.tagName === selector.toUpperCase()
}

class FakeFragment extends FakeContainer {
  constructor(doc: FakeDocument) { super(11, doc) }
}

class FakeElement extends FakeContainer {
  tagName: string
  private attrs = new Map<string, string>()
  private listeners = new Map<string, Array<() => void>>()
  content?: FakeFragment
  constructor(tag: string, doc: FakeDocument) {
    super(1, doc)
    this.tagName = tag.toUpperCase()
    if (this.tagName === 'TEMPLATE') this.content = new FakeFragment(doc)
  }
  get attributes() {
    return Array.from(this.attrs.entries()).map(([name, value]) => ({ name, value }))
  }
  get className() { return this.attrs.get('class') || '' }
  set className(value: string) {
    if (value) this.attrs.set('class', value)
    else this.attrs.delete('class')
  }
  get classList() {
    const tokens = () => (this.attrs.get('class') || '').split(/\s+/).filter(Boolean)
    return {
      contains: (name: string) => tokens().includes(name),
      add: (name: string) => {
        const list = tokens()
        if (!list.includes(name)) list.push(name)
        this.attrs.set('class', list.join(' '))
      },
      remove: (name: string) => {
        const list = tokens().filter(item => item !== name)
        if (list.length) this.attrs.set('class', list.join(' '))
        else this.attrs.delete('class')
      },
    }
  }
  getAttribute(name: string) { return this.attrs.has(name) ? this.attrs.get(name)! : null }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)) }
  removeAttribute(name: string) { this.attrs.delete(name) }
  hasAttribute(name: string) { return this.attrs.has(name) }
  addEventListener(type: string, handler: () => void, _options?: { once?: boolean }) {
    const list = this.listeners.get(type) || []
    list.push(handler)
    this.listeners.set(type, list)
  }
  dispatchAnimationEnd() {
    const list = this.listeners.get('animationend') || []
    this.listeners.delete('animationend')
    for (const handler of list) handler()
  }
  get innerHTML(): string {
    const target = this.content || this
    return target.childNodes.map(serializeNode).join('')
  }
  set innerHTML(html: string) {
    const target = this.content || this
    for (const child of target.childNodes) child.parentNode = null
    target.childNodes = []
    parseMiniHtml(this.ownerDocument, html, target)
  }
  get outerHTML(): string {
    return serializeNode(this)
  }
  cloneNode(deep = false): FakeElement {
    const copy = new FakeElement(this.tagName, this.ownerDocument)
    for (const [k, v] of this.attrs) copy.attrs.set(k, v)
    if (deep) {
      for (const child of this.childNodes) {
        copy.appendChild(child instanceof FakeElement ? child.cloneNode(true) : (child as FakeText).cloneNode())
      }
    }
    return copy
  }
}

function serializeNode(node: FakeNode): string {
  if (node instanceof FakeText) return node.nodeValue
  if (!(node instanceof FakeElement)) return ''
  const tag = node.tagName.toLowerCase()
  const attrs = node.attributes.map(a => a.value === '' ? ` ${a.name}` : ` ${a.name}="${a.value}"`).join('')
  if (tag === 'img' || tag === 'hr' || tag === 'br') return `<${tag}${attrs}>`
  return `<${tag}${attrs}>${node.childNodes.map(serializeNode).join('')}</${tag}>`
}

function parseMiniHtml(doc: FakeDocument, html: string, root: FakeContainer) {
  const stack: FakeContainer[] = [root]
  const token = /<\/([a-z0-9-]+)>|<([a-z0-9-]+)([^>]*)>|([^<]+)/gi
  let match: RegExpExecArray | null
  while ((match = token.exec(html))) {
    if (match[1]) {
      if (stack.length > 1) stack.pop()
    } else if (match[2]) {
      const tag = match[2].toLowerCase()
      const el = doc.createElement(tag)
      const attrRe = /([a-z0-9:-]+)(?:="([^"]*)")?/gi
      let attr: RegExpExecArray | null
      while ((attr = attrRe.exec(match[3] || ''))) {
        el.setAttribute(attr[1]!, attr[2] ?? '')
      }
      stack[stack.length - 1]!.appendChild(el)
      if (tag !== 'img' && tag !== 'hr' && tag !== 'br') stack.push(el)
    } else if (match[4]) {
      stack[stack.length - 1]!.appendChild(doc.createTextNode(match[4]))
    }
  }
}

class FakeDocument {
  root: FakeElement
  defaultView: { getSelection: () => { isCollapsed: boolean; rangeCount: number; getRangeAt: (i: number) => { intersectsNode: (node: Node) => boolean } } | null }
  selectedNodes = new Set<FakeNode>()
  constructor() {
    this.root = new FakeElement('div', this)
    this.defaultView = {
      getSelection: () => this.selectedNodes.size === 0 ? null : {
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => ({ intersectsNode: (node: Node) => this.selectedNodes.has(node as unknown as FakeNode) }),
      },
    }
  }
  createElement(tag: string) { return new FakeElement(tag, this) }
  createTextNode(value: string) { return new FakeText(value, this) }
  fragment(html: string): DocumentFragment {
    const frag = new FakeFragment(this)
    parseMiniHtml(this, html, frag)
    return frag as unknown as DocumentFragment
  }
}

test('commonPrefixLength keeps surrogate pairs intact', () => {
  assert.equal(commonPrefixLength('你好世界', '你好朋友'), 2)
  assert.equal(commonPrefixLength('😀a', '😁a'), 0)
  assert.equal(commonPrefixLength('const a = 1\n', 'const a = 1 + 2\n'), 11)
})

test('incremental streaming patch appends reveal spans without disturbing existing text or earlier animations', () => {
  const doc = new FakeDocument()
  const container = doc.root as unknown as Element
  patchStreamingFragment(container, doc.fragment('<p>Hello</p>'), { animate: true })
  const p = doc.root.firstChild as FakeElement
  const firstSpan = p.firstChild as FakeElement
  assert.equal(firstSpan.tagName, 'SPAN')
  assert.equal(firstSpan.hasAttribute(STREAM_REVEAL_ATTR), true)
  assert.equal(firstSpan.textContent, 'Hello')

  patchStreamingFragment(container, doc.fragment('<p>Hello world</p>'), { animate: true })
  assert.equal(p.childNodes.length, 2)
  assert.equal(p.childNodes[0], firstSpan)
  assert.equal((p.childNodes[1] as FakeElement).textContent, ' world')

  firstSpan.dispatchAnimationEnd()
  assert.equal(p.childNodes[0] instanceof FakeText, true)
  assert.equal(p.childNodes[0]!.textContent, 'Hello')
  assert.equal((p.childNodes[1] as FakeElement).hasAttribute(STREAM_REVEAL_ATTR), true)

  patchStreamingFragment(container, doc.fragment('<p>Hello world!</p>'), { animate: true })
  assert.equal(p.childNodes.length, 3)
  assert.equal(p.childNodes[0]!.textContent, 'Hello')
  assert.equal((p.childNodes[1] as FakeElement).textContent, ' world')
  assert.equal((p.childNodes[2] as FakeElement).textContent, '!')

  assert.equal(settleAllReveals(container), true)
  assert.equal(p.childNodes.length, 1)
  assert.equal(p.childNodes[0] instanceof FakeText, true)
  assert.equal(doc.root.innerHTML, '<p>Hello world!</p>')
})

test('fenced code block trailing newline and inline markdown closure preserve unchanged prefixes', () => {
  const doc = new FakeDocument()
  const container = doc.root as unknown as Element
  doc.root.innerHTML = '<pre><code>const a = 1\n</code></pre>'
  const code = (doc.root.firstChild as FakeElement).firstChild as FakeElement
  const originalText = code.firstChild as FakeText

  patchStreamingFragment(container, doc.fragment('<pre><code>const a = 1 + 2\n</code></pre>'), { animate: true })
  assert.equal(code.childNodes[0], originalText)
  assert.equal(originalText.nodeValue, 'const a = 1')
  assert.equal((code.childNodes[1] as FakeElement).textContent, ' + 2\n')
  assert.equal((code.childNodes[1] as FakeElement).hasAttribute(STREAM_REVEAL_ATTR), true)

  doc.root.innerHTML = '<p>这是 **平滑</p>'
  const p = doc.root.firstChild as FakeElement
  const prefixNode = p.firstChild as FakeText
  patchStreamingFragment(container, doc.fragment('<p>这是 <strong>平滑淡入</strong> 效果</p>'), { animate: true })
  assert.equal(p.childNodes[0], prefixNode)
  assert.equal(prefixNode.nodeValue, '这是 ')
  const strong = p.childNodes[1] as FakeElement
  assert.equal(strong.tagName, 'STRONG')
  // Already-visible "平滑" stays settled plain text (no blackout replay); only new "淡入" reveals.
  assert.equal(strong.childNodes[0] instanceof FakeText, true)
  assert.equal((strong.childNodes[0] as FakeText).nodeValue, '平滑')
  assert.equal((strong.childNodes[1] as FakeElement).textContent, '淡入')
  assert.equal((strong.childNodes[1] as FakeElement).hasAttribute(STREAM_REVEAL_ATTR), true)
  assert.equal((p.childNodes[2] as FakeElement).textContent, ' 效果')

  // Closing an already-started inline code span keeps the visible prefix solid and reveals only the new suffix.
  doc.root.innerHTML = '<p>当前：`正常语</p>'
  patchStreamingFragment(container, doc.fragment('<p>当前：<code>正常语速</code></p>'), { animate: true })
  const closedPill = doc.root.querySelector('code')!
  assert.equal(closedPill.hasAttribute(STREAM_REVEAL_INLINE_ATTR), false)
  assert.equal((closedPill.childNodes[0] as FakeText).nodeValue, '正常语')
  assert.equal((closedPill.childNodes[1] as FakeElement).textContent, '速')

  // Brand-new inline <code> pills (zero prior visible overlap) reveal as one element (no empty pill frame).
  doc.root.innerHTML = '<p>当前：</p>'
  patchStreamingFragment(container, doc.fragment('<p>当前：<code>正常语速</code></p>'), { animate: true })
  const pill = doc.root.querySelector('code')!
  assert.equal(pill.hasAttribute(STREAM_REVEAL_INLINE_ATTR), true)
  assert.equal(pill.classList.contains(STREAM_REVEAL_CLASS), true)
  assert.equal(pill.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).length, 0)
  pill.dispatchAnimationEnd()
  assert.equal(pill.hasAttribute(STREAM_REVEAL_INLINE_ATTR), false)
  assert.equal(pill.classList.contains(STREAM_REVEAL_CLASS), false)
  assert.equal(doc.root.innerHTML, '<p>当前：<code>正常语速</code></p>')
})

test('structural whitespace is never wrapped and atomic image/math elements stay intact', () => {
  const doc = new FakeDocument()
  const container = doc.root as unknown as Element
  patchStreamingFragment(container, doc.fragment('<ul>\n<li>第一项</li>\n</ul>'), { animate: true })
  const ul = doc.root.firstChild as FakeElement
  assert.equal(ul.childNodes[0] instanceof FakeText, true)
  assert.equal((ul.childNodes[0] as FakeText).nodeValue, '\n')
  const li = ul.childNodes[1] as FakeElement
  assert.equal((li.firstChild as FakeElement).hasAttribute(STREAM_REVEAL_ATTR), true)

  doc.root.innerHTML = '<p><button class="message-file" data-image-preview="img-1" data-image-resource="abc" title="custom.png"><img src="/r/abc"><span class="message-file-name">custom.png</span></button>说明</p>'
  const button = doc.root.querySelector('button')!
  patchStreamingFragment(container, doc.fragment('<p><button class="message-file" data-image-preview="img-1" data-image-resource="abc" title="Image"><img src="/r/abc"><span class="message-file-name">Image</span></button>说明补充</p>'), { animate: true })
  assert.equal(doc.root.querySelector('button'), button)
  assert.equal(button.getAttribute('title'), 'custom.png')
  assert.equal(doc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).map(el => el.textContent).join(''), '补充')

  patchStreamingFragment(container, doc.fragment('<p><button class="message-file" data-image-preview="img-1" data-image-resource="abc" title="Image"><img src="/r/abc"><span class="message-file-name">Image</span></button>说明补充</p><div class="math-block"><span>x</span></div>'), { animate: true })
  const math = doc.root.querySelector('.math-block')!
  assert.equal(math.classList.contains(STREAM_REVEAL_BLOCK_CLASS), true)
  assert.equal(math.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).length, 0)
  math.dispatchAnimationEnd()
  assert.equal(math.classList.contains(STREAM_REVEAL_BLOCK_CLASS), false)
})

test('active text selection defers unwrapping while still clearing the reveal animation class', () => {
  const doc = new FakeDocument()
  const container = doc.root as unknown as Element
  patchStreamingFragment(container, doc.fragment('<p>选中我</p>'), { animate: true })
  const span = doc.root.querySelector(`[${STREAM_REVEAL_ATTR}]`)!
  doc.selectedNodes.add(span)
  assert.equal(settleRevealElement(span as unknown as Element), false)
  assert.equal(span.classList.contains(STREAM_REVEAL_CLASS), false)
  assert.equal(span.isConnected, true)
  doc.selectedNodes.clear()
  assert.equal(settleRevealElement(span as unknown as Element), true)
  assert.equal(doc.root.innerHTML, '<p>选中我</p>')
})

test('shouldAnimateInitialFragment animates fresh short chunks and skips long mid-stream rejoins', () => {
  const doc = new FakeDocument()
  assert.equal(shouldAnimateInitialFragment(doc.fragment('<p>嘿，你好！</p>')), true)
  assert.equal(shouldAnimateInitialFragment(doc.fragment(`<p>${'长'.repeat(250)}</p>`)), false)
  assert.equal(shouldAnimateInitialFragment(doc.fragment('<p>1</p><p>2</p><p>3</p>')), false)
})

test('streamHtml directive animates synchronously on mount and final chunk on completion without snapping', t => {
  const doc = new FakeDocument()
  const el = doc.root as unknown as HTMLElement
  t.after(() => unmountStreamHtml(el))
  mountStreamHtml(el, { html: '<p>你好</p>', streaming: true })
  const reveals = () => doc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`)
  assert.deepEqual(reveals().map(node => node.textContent), ['你好'])

  // Final delta arrives in the same update that marks streaming complete.
  updateStreamHtml(el, { html: '<p>你好，世界！</p>', streaming: false })
  assert.deepEqual(reveals().map(node => node.textContent), ['你好', '，世界！'])

  // Unchanged HTML while streaming=false preserves in-flight reveal spans until animationend.
  updateStreamHtml(el, { html: '<p>你好，世界！</p>', streaming: false })
  assert.deepEqual(reveals().map(node => node.textContent), ['你好', '，世界！'])

  for (const span of reveals()) span.dispatchAnimationEnd()
  assert.equal(reveals().length, 0)
  assert.equal(doc.root.innerHTML, '<p>你好，世界！</p>')
})

test('mountStreamHtml skips initial reveal when animateInitial is false and still reveals appended Markdown suffixes', t => {
  const doc = new FakeDocument()
  const el = doc.root as unknown as HTMLElement
  t.after(() => unmountStreamHtml(el))
  const reveals = () => doc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`)

  mountStreamHtml(el, { html: '<p>Start **clear</p>', streaming: true, animateInitial: false })
  assert.equal(doc.root.innerHTML, '<p>Start **clear</p>')
  assert.equal(reveals().length, 0)

  updateStreamHtml(el, { html: '<p>Start <strong>clearly</strong> now.</p>', streaming: true, animateInitial: false })
  assert.deepEqual(reveals().map(node => node.textContent), ['ly', ' now.'])
  for (const span of reveals()) span.dispatchAnimationEnd()
  assert.equal(reveals().length, 0)
  assert.equal(doc.root.innerHTML, '<p>Start <strong>clearly</strong> now.</p>')
})

test('remounting a previously rendered live stream block does not replay initial reveal, while new suffixes animate', t => {
  const tracker = createLiveEntryTracker()
  tracker.arm(10)

  // First live mount animates initial short fragment.
  const firstDoc = new FakeDocument()
  const firstEl = firstDoc.root as unknown as HTMLElement
  t.after(() => unmountStreamHtml(firstEl))
  mountStreamHtml(firstEl, {
    html: '<p>Start **clear</p>',
    streaming: true,
    animateInitial: tracker.claimStream('msg:output/r1/main/1', 11),
  })
  assert.deepEqual(
    firstDoc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).map(node => node.textContent),
    ['Start **clear'],
  )
  unmountStreamHtml(firstEl)

  // Virtual remount of the same streaming block renders intact without fading again.
  const remountDoc = new FakeDocument()
  const remountEl = remountDoc.root as unknown as HTMLElement
  t.after(() => unmountStreamHtml(remountEl))
  mountStreamHtml(remountEl, {
    html: '<p>Start **clear</p>',
    streaming: true,
    animateInitial: tracker.claimStream('msg:output/r1/main/1', 11),
  })
  assert.equal(remountDoc.root.innerHTML, '<p>Start **clear</p>')
  assert.equal(remountDoc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).length, 0)

  // Subsequent appended text still fades in cleanly.
  updateStreamHtml(remountEl, { html: '<p>Start <strong>clearly</strong> now.</p>', streaming: true })
  assert.deepEqual(
    remountDoc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).map(node => node.textContent),
    ['ly', ' now.'],
  )
})

test('one-shot animateInitial callback is consumed even under reduced motion so toggling motion never replays on remount', t => {
  const origWindow = globalThis.window
  let reduce = true
  ;(globalThis as unknown as { window?: { matchMedia: () => { matches: boolean } } }).window = {
    matchMedia: () => ({ matches: reduce }),
  }
  t.after(() => { (globalThis as unknown as { window?: Window }).window = origWindow })

  let pending = true
  const consume = () => { if (!pending) return false; pending = false; return true }
  const doc = new FakeDocument()
  const el = doc.root as unknown as HTMLElement
  t.after(() => unmountStreamHtml(el))
  mountStreamHtml(el, { html: '<p>Hello</p>', streaming: true, animateInitial: consume })
  assert.equal(doc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).length, 0)
  reduce = false
  mountStreamHtml(el, { html: '<p>Hello</p>', streaming: true, animateInitial: consume })
  assert.equal(doc.root.querySelectorAll(`[${STREAM_REVEAL_ATTR}]`).length, 0)
})
