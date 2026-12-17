(() => {
  // This realm is untrusted once model scripts start. Only the prepared
  // native-link handler can relay a host action. Selections are candidates only.
  const root = document.documentElement
  const content = document.getElementById('vista-reply-content')
  const source = document.getElementById('vista-reply-markup')
  const markup = source.content
  source.remove()
  const app = document.querySelector('meta[name="vista-reply-parent"]').content
  const send = parent.postMessage.bind(parent)
  const linkProof = document.querySelector('meta[name="vista-reply-link-proof"]')
  if (linkProof) {
    // Read and remove the per-document proof before any model script runs.
    // Capture the native event and DOM accessors before they can be replaced.
    const proof = linkProof.content
    linkProof.remove()
    const bind = fn => Function.call.bind(fn)
    const get = (prototype, name) => bind(Object.getOwnPropertyDescriptor(prototype, name).get)
    const target = get(Event.prototype, 'target')
    const nodeType = get(Node.prototype, 'nodeType')
    const key = get(KeyboardEvent.prototype, 'key')
    const button = get(MouseEvent.prototype, 'button')
    const mouseModifier = bind(MouseEvent.prototype.getModifierState)
    const keyModifier = bind(KeyboardEvent.prototype.getModifierState)
    const closest = bind(Element.prototype.closest)
    const contains = bind(Node.prototype.contains)
    const prevent = bind(Event.prototype.preventDefault)
    const lookup = bind(WeakMap.prototype.get)
    const links = new WeakMap()
    // Bind the inert, authored nodes before inserting them can run scripts.
    // Later attribute edits and clones do not change the authorized target.
    for (const link of markup.querySelectorAll('a[data-vista-reply-link]')) {
      links.set(link, Number(link.getAttribute('data-vista-reply-link')))
    }
    const modified = (getModifier, event) => getModifier(event, 'Control') || getModifier(event, 'Meta')
      || getModifier(event, 'Shift') || getModifier(event, 'Alt')
    function open(event, separate) {
      const node = target(event)
      const link = node && node !== window && nodeType(node) === 1 && closest(node, 'a')
      if (!link || !contains(content, link)) return
      const index = lookup(links, link)
      if (index === undefined) return
      prevent(event)
      send({ kind: 'vista-interactive-link', proof, index, separate }, app)
    }
    function click(event) {
      if (event.isTrusted && button(event) <= 1) open(event, button(event) === 1 || modified(mouseModifier, event))
    }
    // Observe the browser's target before author event handlers run.
    addEventListener('click', click, true)
    addEventListener('auxclick', click, true)
    addEventListener('keydown', event => {
      if (event.isTrusted && key(event) === 'Enter') open(event, modified(keyModifier, event))
    }, true)
  }
  // CSP connect-src does not govern WebRTC on all browsers. Disable the
  // direct peer-connection APIs in this document as defense in depth.
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection']) {
    Reflect.defineProperty(window, name, { value: undefined, writable: false, configurable: false })
  }
  let scheduled = 0, last = 0
  function measure() {
    if (scheduled) return
    scheduled = requestAnimationFrame(() => {
      scheduled = 0
      const height = Math.ceil(Math.max(content.getBoundingClientRect().height, content.scrollHeight))
      if (height === last) return
      last = height
      send({ kind: 'vista-interactive-height', height }, app)
    })
  }
  const reportSelection = (text, rect, extent) => send({ kind: 'vista-interactive-selection', text, rect, extent }, app)
  document.addEventListener('selectionchange', () => {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return reportSelection('')
    const range = selection.getRangeAt(0)
    const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
    const backwards = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset
    const rect = backwards ? rects[0] : rects.at(-1)
    if (!rect) return reportSelection('')
    const extent = range.getBoundingClientRect()
    reportSelection(selection.toString(), [rect.left, rect.top, rect.right, rect.bottom],
      [extent.left, extent.top, extent.right, extent.bottom])
  })
  document.addEventListener('copy', () => reportSelection(''), true)
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') reportSelection('')
  }, true)
  addEventListener('message', ({ source, origin, data }) => {
    if (source !== parent || origin !== app) return
    if (data?.kind === 'vista-interactive-clear-selection') {
      window.getSelection()?.removeAllRanges()
      return
    }
    if (data?.kind !== 'vista-interactive-theme') return
    root.dataset.appearance = data.appearance === 'dark' ? 'dark' : 'light'
    root.lang = data.language
    measure()
  })
  new ResizeObserver(measure).observe(content)
  content.addEventListener('load', measure, true)
  addEventListener('resize', measure)
  content.append(markup)
  measure()
})()
