// Loaded only into the CI simulator build, on its authenticated main page.
(async () => {
  const params = new URLSearchParams(location.search)
  const download = params.has('native-original-download')
  const report = text => window.webkit.messageHandlers.vistaSmoke.postMessage(text)
  const require = (ok, reason) => { if (!ok) throw new Error(reason) }
  async function api(path, init) {
    const response = await fetch(`/api${path}`, init)
    require(response.ok, `${path} returned HTTP ${response.status}`)
    return response.json()
  }
  function element(selector) {
    return new Promise((resolve, reject) => {
      const read = () => document.querySelector(selector)
      if (read()) return resolve(read())
      const observer = new MutationObserver(() => {
        const match = read()
        if (match) { observer.disconnect(); clearTimeout(timer); resolve(match) }
      })
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Control did not render: ' + selector)) }, 8_000)
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true })
    })
  }
  async function waitForSafeArea() {
    const shell = await element('.app-shell')
    const topInset = () => parseFloat(getComputedStyle(shell).paddingTop)
    // WKWebView can mount the app before UIKit supplies its visible insets.
    if (topInset() > 0) return
    await new Promise((resolve, reject) => {
      let frame = 0
      const timeout = setTimeout(() => {
        cancelAnimationFrame(frame)
        const root = document.documentElement
        reject(new Error(`no status bar safe area: top=${topInset()}, app=${root.hasAttribute('data-vista-ios-app')}, viewport=${innerWidth}x${innerHeight}`))
      }, 8_000)
      function check() {
        if (topInset() > 0) { clearTimeout(timeout); resolve() }
        else frame = requestAnimationFrame(check)
      }
      frame = requestAnimationFrame(check)
    })
  }
  function waitForDownloadHit(selector) {
    return new Promise((resolve, reject) => {
      let frame = 0, previous, pending = 'link missing'
      const timeout = setTimeout(() => {
        cancelAnimationFrame(frame)
        reject(new Error(`download control not ready: ${pending}`))
      }, 8_000)
      function check() {
        const link = document.querySelector(selector)
        let sample
        if (document.visibilityState !== 'visible') pending = 'page hidden'
        else if (!link?.getAttribute('href')) pending = 'link missing'
        else {
          const { left, top, width, height } = link.getBoundingClientRect()
          const x = left + width / 2, y = top + height / 2
          if (!(width > 0 && height > 0 && x >= 0 && x < innerWidth && y >= 0 && y < innerHeight)) pending = 'link outside viewport'
          else if (document.elementFromPoint(x, y)?.closest(selector) !== link) pending = 'link is covered'
          else {
            // Two consecutive frames must hit the same link at the same geometry.
            // This is a readiness signal only; XCTest still supplies the first tap.
            const geometry = [left, top, width, height]
            if (previous?.link === link && geometry.every((value, index) => value === previous.geometry[index])) {
              clearTimeout(timeout)
              resolve()
              return
            }
            sample = { link, geometry }
            pending = 'link layout settling'
          }
        }
        previous = sample
        frame = requestAnimationFrame(check)
      }
      frame = requestAnimationFrame(check)
    })
  }
  if (download && params.has('layer')) {
    try {
      const selector = 'a[download="Vista CI original.txt"]'
      await waitForDownloadHit(selector)
      report(`INPUT dom-ready link presented=${document.documentElement.hasAttribute('data-vista-ios-presented')}`)
      let sampled = 0
      for (const type of ['pointerdown', 'touchstart', 'touchend', 'click']) {
        document.addEventListener(type, event => {
          if (!event.isTrusted) return
          const onLink = event.composedPath().some(node => node instanceof HTMLAnchorElement && node.matches(selector))
          if (sampled++ < 16) report(`INPUT dom-${type} ${onLink ? 'link' : 'other'}`)
          if (type === 'click' && onLink) report('TOUCH original-link')
        }, { capture: true, passive: true })
      }
      report('READY download')
    } catch (error) { report(`FAIL ${error.message}`) }
    return
  }
  const stream = new EventSource('/api/events')
  const state = new Promise(resolve => stream.addEventListener('state', e => resolve(JSON.parse(e.data)), { once: true }))
  try {
    await element('.welcome-intro .welcome-icon')
    await element('html[data-vista-page-ready][data-vista-ios-presented]')
    require(window._vistaIOSApp === true, 'native host marker missing')
    require(document.documentElement.dataset.vistaHost === 'ios-app', 'iOS serving host marker missing')
    require(location.origin === 'http://127.0.0.1:5186', `unexpected app origin: ${location.origin}`)
    await waitForSafeArea()
    require(!document.cookie.includes('vista_app='), 'private cookie is visible to JS')
    const denied = await fetch('/api/status', { credentials: 'omit' })
    require(denied.status === 403, 'local API accepted missing cookie')
    const checkpoint = await state
    require(checkpoint.epoch && checkpoint.revisions, 'shared state stream missing checkpoint')
    const title = 'Vista iOS CI fixture'
    let session = (await api('/sessions')).find(item => item.title === title)
    const phase = session ? 'restored' : 'created'
    if (phase === 'created') localStorage.setItem('vista-appearance', 'dark')
    else require(document.documentElement.dataset.theme === 'dark', 'theme did not survive a cold start')

    session ??= await api('/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
    })
    const status = await api('/status')
    require(status.hostOS.startsWith('iOS · '), 'incorrect host OS')
    require(status.workerMetrics.some(w => w.sessionId === session.id && w.pid === 0), 'in-process Worker not ready')
    if (download) {
      const filename = 'Vista CI original.txt'
      const ref = await api(`/sessions/${session.id}/resources?attachment=1&name=${encodeURIComponent(filename)}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'Exact original for the native picker.'
      })
      require(ref.name === filename && /^[a-f0-9]{64}$/.test(ref.hash), 'original download fixture unavailable')
      params.set('layer', `file-preview:resource/${ref.hash}`)
      // The UI test taps the production preview control in the real WebView.
      location.replace(`/sessions/${session.id}?${params}`)
      return
    }
    // Exercise the actual modal with the app's CSP, not a direct API shortcut.
    ;(await element('.mobile-sessions-trigger')).click()
    ;(await element('.sessions-panel.mobile-open .settings-trigger')).click()
    ;(await element('.settings-page .settings-nav a[href="/settings/models"]')).click()
    ;(await element('.settings-page button[aria-label="Connect provider"]:not(:disabled)')).click()
    const form = await element('.provider-connection-modal .model-form .provider-kind-select input')
    const resumed = new Promise(resolve => window.addEventListener('vista:ios-resume', resolve, { once: true }))
    window.webkit.messageHandlers.vistaReconnect.postMessage('reconnect')
    await resumed
    require(form.isConnected && (await api('/status')).instanceId === status.instanceId, 'reconnect replaced the form or the live service')
    const address = location.href
    const disconnected = new Promise(resolve => stream.addEventListener('error', () => {
      stream.close()
      resolve()
    }, { once: true }))
    const foreground = new Promise(resolve => window.addEventListener('vista:ios-resume', resolve, { once: true }))
    report(`READY ${phase}`)
    await Promise.all([foreground, disconnected])
    // A fresh authenticated HTTP response and checkpoint prove more than a
    // native lifecycle notification alone. The current editor must survive.
    require(form.isConnected && location.href === address, 'foreground recovery replaced the current page')
    require((await api('/status')).instanceId === status.instanceId, 'foreground recovery replaced the service')
    const resumedStream = new EventSource('/api/events')
    try {
      const refreshed = await new Promise((resolve, reject) => {
        resumedStream.addEventListener('state', resolve, { once: true })
        resumedStream.addEventListener('error', () => reject(new Error('foreground SSE failed')), { once: true })
      })
      require(JSON.parse(refreshed.data).epoch === checkpoint.epoch, 'foreground stream opened a different workspace')
    } finally { resumedStream.close() }
    report(`PASS ${phase}`)
  } catch (error) {
    report(`FAIL ${error.message}`)
  } finally { stream.close() }
})()
