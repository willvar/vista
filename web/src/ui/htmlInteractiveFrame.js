(() => {
  const root = document.documentElement
  const content = document.getElementById('vista-reply-content')
  const app = document.querySelector('meta[name="vista-reply-parent"]')?.content || location.origin
  const send = parent.postMessage.bind(parent)
  // This realm is untrusted once model scripts start. Only the prepared
  // native-link handler can relay a host action. Selections are candidates only.
  function mount(markup, proof) {
    if (proof) {
      // Capture the native event and DOM accessors before model code runs.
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
    let scheduled = 0, last = -1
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
    addEventListener('message', ({ source, origin, data }) => {
      if (source !== parent || origin !== app) return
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
  }

  const source = document.getElementById('vista-reply-markup')
  if (source) {
    const proof = document.querySelector('meta[name="vista-reply-link-proof"]')
    proof?.remove()
    source.remove()
    mount(source.content, proof?.content)
    return
  }
  if (parent === window) return
  // The HTTP shell has no model content. Accept one initialization from the
  // expected parent and close its port before starting any model script.
  function connect(event) {
    if (event.source !== parent || event.origin !== app || event.data !== 'vista-interactive-connect'
      || event.ports.length !== 1) return
    removeEventListener('message', connect)
    const port = event.ports[0]
    port.onmessage = ({ data }) => {
      port.close()
      if (data?.kind !== 'initialize' || typeof data.markup !== 'string' || typeof data.proof !== 'string') return
      root.dataset.appearance = data.appearance === 'dark' ? 'dark' : 'light'
      root.lang = data.language
      const range = document.createRange()
      range.selectNodeContents(content)
      // Unlike innerHTML, a contextual fragment keeps inline scripts runnable
      // on insertion. Link listeners are bound before that insertion.
      mount(range.createContextualFragment(data.markup), data.proof)
    }
    port.postMessage({ kind: 'ready' })
  }
  addEventListener('message', connect)
})()
