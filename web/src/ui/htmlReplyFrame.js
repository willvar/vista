(() => {
  // This shell runs before any reply markup and never evaluates model code.
  const root = document.documentElement
  const content = document.getElementById('vista-reply-content')
  const parentOrigin = document.querySelector('meta[name="vista-reply-parent"]')?.content || location.origin
  let port, revision = 0, lastHeight = -1, animation = 0, links = new WeakMap()
  function measure() {
    if (animation || !port) return
    animation = requestAnimationFrame(() => {
      animation = 0
      // The document's scrollHeight is at least the assigned iframe height,
      // so it cannot tell the parent when the content has become shorter.
      const height = Math.ceil(Math.max(content.getBoundingClientRect().height, content.scrollHeight))
      if (height !== lastHeight) {
        lastHeight = height
        port.postMessage({ kind: 'height', height })
      }
    })
  }
  new ResizeObserver(measure).observe(content)
  addEventListener('resize', measure)
  content.addEventListener('load', measure, true)
  content.addEventListener('error', measure, true)

  function activate(event) {
    if (!event.isTrusted || (event.type === 'keydown' ? event.key !== 'Enter' : event.button > 1)) return
    const link = event.target instanceof Element && event.target.closest('[data-vista-reply-link]')
    if (!link || !links.has(link)) return
    event.preventDefault()
    const separate = event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
    port.postMessage({ kind: 'link', revision, index: links.get(link), separate })
  }
  for (const type of ['click', 'auxclick', 'keydown']) content.addEventListener(type, activate)

  function connect(event) {
    if (port || event.source !== parent || event.origin !== parentOrigin || event.data !== 'vista-reply-connect' || event.ports.length !== 1) return
    port = event.ports[0]
    removeEventListener('message', connect)
    port.onmessage = ({ data }) => {
      if (data?.kind !== 'view') return
      root.dataset.appearance = data.appearance === 'dark' ? 'dark' : 'light'
      root.lang = data.language
      if (data.revision !== revision) {
        revision = data.revision
        // Fragment insertion (as opposed to navigation) does not execute
        // scripts. The shell CSP also restricts scripts to this exact code.
        const template = document.createElement('template')
        template.innerHTML = data.html
        // Document controls are not part of static prose. Remove them after
        // parsing here, particularly refresh and embedded frame navigation.
        for (const node of template.content.querySelectorAll('base,meta,link,frame,iframe,object,embed,portal,fencedframe,animate,animateColor,animateMotion,animateTransform,set,discard')) node.remove()
        for (const anchor of template.content.querySelectorAll('a,area')) {
          anchor.removeAttribute('href')
          anchor.removeAttribute('xlink:href')
        }
        links = new WeakMap()
        for (const link of template.content.querySelectorAll('a[data-vista-reply-link]')) {
          links.set(link, Number(link.getAttribute('data-vista-reply-link')))
        }
        content.replaceChildren(template.content)
      }
      measure()
    }
    port.postMessage({ kind: 'ready' })
  }
  addEventListener('message', connect)
})()
