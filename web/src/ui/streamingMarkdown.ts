export const STREAM_REVEAL_ATTR = 'data-vista-stream-reveal'
export const STREAM_REVEAL_INLINE_ATTR = 'data-vista-stream-reveal-inline'
export const STREAM_REVEAL_CLASS = 'vista-stream-reveal'
export const STREAM_REVEAL_BLOCK_CLASS = 'vista-stream-reveal-block'
export const STREAM_REVEAL_SETTLE_MS = 420
const INITIAL_STREAM_ANIMATE_MAX_CHARS = 240
const INITIAL_STREAM_ANIMATE_MAX_BLOCKS = 2

const ATOMIC_TAGS = new Set([
  'SVG', 'MATH', 'IMG', 'BR', 'HR', 'VIDEO', 'AUDIO', 'IFRAME', 'CANVAS', 'INPUT', 'BUTTON',
])
const STRUCTURAL_CONTAINER_TAGS = new Set([
  'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'COLGROUP', 'DL',
])

type TextUnit = { kind: 'text'; nodes: Node[]; text: string }
type ElementUnit = { kind: 'element'; node: Element }
type LogicalUnit = TextUnit | ElementUnit
type CarryCursor = { text: string; pos: number }

export interface PatchStreamingOptions {
  animate: boolean
  now?: number
  onRevealCreated?: (element: Element, createdAt: number) => void
}

export function prefersReducedMotion(win: Pick<Window, 'matchMedia'> | undefined = typeof window !== 'undefined' ? window : undefined): boolean {
  return !!win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

export function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let i = 0
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++
  // Do not split a UTF-16 surrogate pair in the middle.
  if (i > 0 && i < limit) {
    const code = a.charCodeAt(i - 1)
    if (code >= 0xd800 && code <= 0xdbff) i--
  }
  return i
}

export function stripMarkdownSyntax(text: string): string {
  return text
    .replace(/^\s*(?:[-*+]|\d+\.|#{1,6}|>)\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .trimStart()
}

export function isRevealSpan(node: Node): node is Element {
  return node.nodeType === 1 && (node as Element).hasAttribute(STREAM_REVEAL_ATTR)
}

function isAtomicElement(element: Element): boolean {
  if (ATOMIC_TAGS.has(element.tagName)) return true
  if (element.hasAttribute('data-image-preview') || element.hasAttribute('data-image-resource')) return true
  const cls = element.classList
  return cls.contains('katex') || cls.contains('math-block') || cls.contains('message-file')
}

function canAnimateTextIn(parent: ParentNode): boolean {
  if (parent.nodeType !== 1) return true
  return !STRUCTURAL_CONTAINER_TAGS.has((parent as Element).tagName)
}

function hasVisibleText(node: Node): boolean {
  if (node.nodeType === 3) return /\S/.test(node.nodeValue || '')
  if (node.nodeType !== 1) return false
  const element = node as Element
  if (isAtomicElement(element)) return false
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (hasVisibleText(child)) return true
  }
  return false
}

function isInlineRevealLeaf(element: Element, parentTag?: string): boolean {
  if (element.tagName === 'KBD') return true
  if (element.tagName === 'CODE') {
    const owner = parentTag ?? (element.parentNode && element.parentNode.nodeType === 1 ? (element.parentNode as Element).tagName : '')
    return owner !== 'PRE'
  }
  return false
}

function hasActiveReveal(element: Element): boolean {
  if (element.hasAttribute(STREAM_REVEAL_ATTR) || element.hasAttribute(STREAM_REVEAL_INLINE_ATTR) || element.classList.contains(STREAM_REVEAL_BLOCK_CLASS)) return true
  return !!element.querySelector?.(`[${STREAM_REVEAL_ATTR}], [${STREAM_REVEAL_INLINE_ATTR}], .${STREAM_REVEAL_BLOCK_CLASS}`)
}

function atomicElementsEqual(live: Element, next: Element): boolean {
  if (live.tagName !== next.tagName) return false
  const livePreview = live.getAttribute('data-image-preview')
  const nextPreview = next.getAttribute('data-image-preview')
  if (livePreview !== null || nextPreview !== null) {
    if (livePreview !== nextPreview) return false
    if (live.getAttribute('data-image-resource') !== next.getAttribute('data-image-resource')) return false
    const liveImg = live.querySelector('img')
    const nextImg = next.querySelector('img')
    return liveImg?.getAttribute('src') === nextImg?.getAttribute('src')
  }
  if (live.classList.contains(STREAM_REVEAL_BLOCK_CLASS)) {
    const clone = live.cloneNode(true) as Element
    clone.classList.remove(STREAM_REVEAL_BLOCK_CLASS)
    if (!clone.getAttribute('class')) clone.removeAttribute('class')
    return clone.outerHTML === next.outerHTML
  }
  return live.outerHTML === next.outerHTML
}

function collectUnits(parent: ParentNode): LogicalUnit[] {
  const units: LogicalUnit[] = []
  let textNodes: Node[] | null = null
  let text = ''
  const flush = () => {
    if (textNodes) {
      units.push({ kind: 'text', nodes: textNodes, text })
      textNodes = null
      text = ''
    }
  }
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      textNodes ??= []
      textNodes.push(child)
      text += child.nodeValue || ''
    } else if (isRevealSpan(child)) {
      textNodes ??= []
      textNodes.push(child)
      text += child.textContent || ''
    } else if (child.nodeType === 1) {
      flush()
      units.push({ kind: 'element', node: child as Element })
    }
  }
  flush()
  return units
}

function syncAttributes(live: Element, next: Element) {
  const keepBlockClass = live.classList.contains(STREAM_REVEAL_BLOCK_CLASS)
  const keepInlineReveal = live.hasAttribute(STREAM_REVEAL_INLINE_ATTR)
  const keepRevealClass = keepInlineReveal && live.classList.contains(STREAM_REVEAL_CLASS)
  for (const attr of Array.from(live.attributes)) {
    if (!next.hasAttribute(attr.name)) live.removeAttribute(attr.name)
  }
  for (const attr of Array.from(next.attributes)) {
    if (live.getAttribute(attr.name) !== attr.value) live.setAttribute(attr.name, attr.value)
  }
  if (keepBlockClass) live.classList.add(STREAM_REVEAL_BLOCK_CLASS)
  if (keepInlineReveal) {
    live.setAttribute(STREAM_REVEAL_INLINE_ATTR, '')
    if (keepRevealClass) live.classList.add(STREAM_REVEAL_CLASS)
  }
}

function intersectsSelection(node: Node): boolean {
  const selection = node.ownerDocument?.defaultView?.getSelection?.()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false
  for (let i = 0; i < selection.rangeCount; i++) {
    if (selection.getRangeAt(i).intersectsNode(node)) return true
  }
  return false
}

export function settleRevealElement(element: Element): boolean {
  if (!element.isConnected && !element.parentNode) return true
  if (element.classList.contains(STREAM_REVEAL_BLOCK_CLASS)) {
    element.classList.remove(STREAM_REVEAL_BLOCK_CLASS)
    if (!element.getAttribute('class')) element.removeAttribute('class')
  }
  if (element.hasAttribute(STREAM_REVEAL_INLINE_ATTR)) {
    element.removeAttribute(STREAM_REVEAL_INLINE_ATTR)
    element.classList.remove(STREAM_REVEAL_CLASS)
    if (!element.getAttribute('class')) element.removeAttribute('class')
  }
  if (!element.hasAttribute(STREAM_REVEAL_ATTR)) return true
  element.classList.remove(STREAM_REVEAL_CLASS)
  if (intersectsSelection(element)) return false
  const parent = element.parentNode
  if (!parent) return true
  const text = element.textContent || ''
  if (!text) {
    parent.removeChild(element)
    return true
  }
  const prev = element.previousSibling
  const next = element.nextSibling
  if (prev && prev.nodeType === 3) {
    prev.nodeValue = (prev.nodeValue || '') + text
    parent.removeChild(element)
    if (next && next.nodeType === 3) {
      prev.nodeValue = (prev.nodeValue || '') + (next.nodeValue || '')
      parent.removeChild(next)
    }
    return true
  }
  if (next && next.nodeType === 3) {
    next.nodeValue = text + (next.nodeValue || '')
    parent.removeChild(element)
    return true
  }
  parent.replaceChild(element.ownerDocument!.createTextNode(text), element)
  return true
}

export function settleAllReveals(container: Element): boolean {
  let allSettled = true
  const nodes = Array.from(container.querySelectorAll(`[${STREAM_REVEAL_ATTR}], [${STREAM_REVEAL_INLINE_ATTR}], .${STREAM_REVEAL_BLOCK_CLASS}`))
  for (const node of nodes) {
    if (!settleRevealElement(node)) allSettled = false
  }
  return allSettled
}

function createRevealSpan(doc: Document, text: string, options: PatchStreamingOptions): Element {
  const span = doc.createElement('span')
  span.className = STREAM_REVEAL_CLASS
  span.setAttribute(STREAM_REVEAL_ATTR, '')
  span.textContent = text
  const createdAt = options.now ?? Date.now()
  span.addEventListener?.('animationend', () => { settleRevealElement(span) }, { once: true })
  options.onRevealCreated?.(span, createdAt)
  return span
}

function markBlockReveal(element: Element, options: PatchStreamingOptions) {
  element.classList.add(STREAM_REVEAL_BLOCK_CLASS)
  const createdAt = options.now ?? Date.now()
  element.addEventListener?.('animationend', () => { settleRevealElement(element) }, { once: true })
  options.onRevealCreated?.(element, createdAt)
}

function markInlineReveal(element: Element, options: PatchStreamingOptions) {
  element.classList.add(STREAM_REVEAL_CLASS)
  element.setAttribute(STREAM_REVEAL_INLINE_ATTR, '')
  const createdAt = options.now ?? Date.now()
  element.addEventListener?.('animationend', () => { settleRevealElement(element) }, { once: true })
  options.onRevealCreated?.(element, createdAt)
}

function consumeCarryPrefix(carry: CarryCursor | undefined, text: string): number {
  if (!carry || carry.pos >= carry.text.length || !text) return 0
  const remaining = carry.text.slice(carry.pos)
  const matched = commonPrefixLength(remaining, text)
  if (matched > 0) carry.pos += matched
  return matched
}

function wrapTextNodeWithCarry(doc: Document, parent: Element, textNode: Node, options: PatchStreamingOptions, carry?: CarryCursor) {
  const value = textNode.nodeValue || ''
  if (!/\S/.test(value)) return
  const alreadyVisible = consumeCarryPrefix(carry, value)
  if (alreadyVisible >= value.length) return
  if (alreadyVisible > 0) {
    textNode.nodeValue = value.slice(0, alreadyVisible)
    const suffix = value.slice(alreadyVisible)
    if (/\S/.test(suffix)) {
      parent.insertBefore(createRevealSpan(doc, suffix, options), textNode.nextSibling)
    } else {
      textNode.nodeValue = value
    }
    return
  }
  parent.replaceChild(createRevealSpan(doc, value, options), textNode)
}

function wrapNewSubtreeText(doc: Document, element: Element, options: PatchStreamingOptions, parentTag?: string, carry?: CarryCursor) {
  if (isInlineRevealLeaf(element, parentTag)) {
    const fullText = element.textContent || ''
    const remaining = carry && carry.pos < carry.text.length ? carry.text.slice(carry.pos) : ''
    const alreadyVisible = remaining ? commonPrefixLength(remaining, fullText) : 0
    // When inline syntax closes (`foo` -> <code>foobar</code>), keep already-visible
    // characters solid and reveal only the newly appended suffix so the pill never blinks.
    if (alreadyVisible > 0) {
      for (let child = element.firstChild; child; ) {
        const next = child.nextSibling
        if (child.nodeType === 3) wrapTextNodeWithCarry(doc, element, child, options, carry)
        child = next
      }
      return
    }
    markInlineReveal(element, options)
    return
  }
  if (isAtomicElement(element) || !hasVisibleText(element)) {
    markBlockReveal(element, options)
    return
  }
  const canWrap = canAnimateTextIn(element)
  for (let child = element.firstChild; child; ) {
    const next = child.nextSibling
    if (child.nodeType === 3) {
      if (canWrap) wrapTextNodeWithCarry(doc, element, child, options, carry)
    } else if (child.nodeType === 1) {
      wrapNewSubtreeText(doc, child as Element, options, element.tagName, carry)
    }
    child = next
  }
}

function appendTextOrReveal(doc: Document, parent: ParentNode, anchor: Node | null, text: string, options: PatchStreamingOptions, carry?: CarryCursor) {
  if (!text) return
  const alreadyVisible = options.animate ? consumeCarryPrefix(carry, text) : 0
  if (alreadyVisible > 0) {
    const settled = text.slice(0, alreadyVisible)
    const prev = anchor ? anchor.previousSibling : parent.lastChild
    if (prev && prev.nodeType === 3) prev.nodeValue = (prev.nodeValue || '') + settled
    else parent.insertBefore(doc.createTextNode(settled), anchor)
    text = text.slice(alreadyVisible)
    if (!text) return
  }
  if (options.animate && canAnimateTextIn(parent) && /\S/.test(text)) {
    parent.insertBefore(createRevealSpan(doc, text, options), anchor)
    return
  }
  const prev = anchor ? anchor.previousSibling : parent.lastChild
  if (prev && prev.nodeType === 3) {
    prev.nodeValue = (prev.nodeValue || '') + text
  } else {
    parent.insertBefore(doc.createTextNode(text), anchor)
  }
}

function patchTextRun(doc: Document, parent: ParentNode, live: TextUnit, nextText: string, options: PatchStreamingOptions): string {
  if (live.text === nextText) return ''
  const anchor = live.nodes[live.nodes.length - 1]!.nextSibling
  const prefix = commonPrefixLength(live.text, nextText)
  const removedTail = live.text.slice(prefix)
  let remaining = prefix
  for (const node of live.nodes) {
    const content = node.nodeType === 3 ? (node.nodeValue || '') : (node.textContent || '')
    if (remaining >= content.length) {
      remaining -= content.length
    } else if (remaining > 0) {
      const kept = content.slice(0, remaining)
      if (node.nodeType === 3) node.nodeValue = kept
      else node.textContent = kept
      remaining = 0
    } else {
      parent.removeChild(node)
    }
  }
  appendTextOrReveal(doc, parent, anchor, nextText.slice(prefix), options)
  return removedTail
}

function unitText(unit: LogicalUnit): string {
  return unit.kind === 'text' ? unit.text : (unit.node.textContent || '')
}

function prepareNewUnit(doc: Document, unit: LogicalUnit, parent: ParentNode, anchor: Node | null, options: PatchStreamingOptions, carry?: CarryCursor) {
  if (unit.kind === 'text') {
    appendTextOrReveal(doc, parent, anchor, unit.text, options, carry)
    return
  }
  const clone = unit.node.cloneNode(true) as Element
  const parentTag = parent.nodeType === 1 ? (parent as Element).tagName : ''
  if (options.animate) wrapNewSubtreeText(doc, clone, options, parentTag, carry)
  parent.insertBefore(clone, anchor)
}

function removeUnit(parent: ParentNode, unit: LogicalUnit) {
  if (unit.kind === 'text') {
    for (const node of unit.nodes) {
      if (node.parentNode === parent) parent.removeChild(node)
    }
  } else if (unit.node.parentNode === parent) {
    parent.removeChild(unit.node)
  }
}

function unitAnchor(unit: LogicalUnit): Node | null {
  return unit.kind === 'text' ? unit.nodes[unit.nodes.length - 1]!.nextSibling : unit.node.nextSibling
}

function pushCarry(carry: CarryCursor, rawRemoved: string) {
  const cleaned = stripMarkdownSyntax(rawRemoved)
  if (!cleaned) return
  carry.text = carry.text.slice(carry.pos) + cleaned
  carry.pos = 0
}

function reconcileChildren(doc: Document, liveParent: ParentNode, nextParent: ParentNode, options: PatchStreamingOptions) {
  const liveUnits = collectUnits(liveParent)
  const nextUnits = collectUnits(nextParent)
  const shared = Math.min(liveUnits.length, nextUnits.length)
  const carry: CarryCursor = { text: '', pos: 0 }
  for (let i = 0; i < shared; i++) {
    const live = liveUnits[i]!
    const next = nextUnits[i]!
    if (live.kind === 'text' && next.kind === 'text') {
      const removed = patchTextRun(doc, liveParent, live, next.text, options)
      if (removed) pushCarry(carry, removed)
      continue
    }
    if (live.kind === 'element' && next.kind === 'element' && live.node.tagName === next.node.tagName) {
      if (isAtomicElement(live.node) || isAtomicElement(next.node)) {
        if (atomicElementsEqual(live.node, next.node)) continue
        const anchor = live.node.nextSibling
        liveParent.removeChild(live.node)
        prepareNewUnit(doc, next, liveParent, anchor, options, carry)
        continue
      }
      if (!hasActiveReveal(live.node) && live.node.outerHTML === next.node.outerHTML) continue
      syncAttributes(live.node, next.node)
      reconcileChildren(doc, live.node, next.node, options)
      continue
    }
    const anchor = unitAnchor(live)
    pushCarry(carry, unitText(live))
    removeUnit(liveParent, live)
    prepareNewUnit(doc, next, liveParent, anchor, options, carry)
  }
  for (let i = shared; i < nextUnits.length; i++) {
    prepareNewUnit(doc, nextUnits[i]!, liveParent, null, options, carry)
  }
  for (let i = liveUnits.length - 1; i >= shared; i--) {
    removeUnit(liveParent, liveUnits[i]!)
  }
}

export function shouldAnimateInitialFragment(fragment: DocumentFragment): boolean {
  let blocks = 0
  for (let child = fragment.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) blocks++
    if (blocks > INITIAL_STREAM_ANIMATE_MAX_BLOCKS) return false
  }
  const text = fragment.textContent || ''
  return text.trim().length > 0 && text.length <= INITIAL_STREAM_ANIMATE_MAX_CHARS
}

export function parseHtmlFragment(doc: Document, html: string): DocumentFragment {
  const template = doc.createElement('template') as HTMLTemplateElement
  template.innerHTML = html
  return template.content
}

export function patchStreamingHtml(container: Element, html: string, options: PatchStreamingOptions) {
  const doc = container.ownerDocument!
  const fragment = parseHtmlFragment(doc, html)
  reconcileChildren(doc, container, fragment, options)
}

export function patchStreamingFragment(container: Element, fragment: DocumentFragment, options: PatchStreamingOptions) {
  reconcileChildren(container.ownerDocument!, container, fragment, options)
}
