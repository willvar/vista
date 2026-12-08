// The local Android host receives composer focus, appearance and first-page readiness hints.
let release: (() => void) | undefined
window.addEventListener('message', event => {
  if (window !== window.top || (window as Window & { _vistaAndroidApp?: boolean })._vistaAndroidApp !== true
    || event.data !== 'vista:android-host-state' || event.ports.length !== 1) return
  release?.()
  const port = event.ports[0]!
  let active = true, last: boolean | undefined
  const report = () => {
    if (!active) return
    const focused = !!document.activeElement?.matches('.sender-card textarea.ui-sender-input:enabled')
    if (last !== focused) port.postMessage(focused ? 'focused' : 'blurred')
    last = focused
  }
  const blur = () => queueMicrotask(report)
  const root = document.documentElement
  let lastDark: boolean | undefined
  const reportAppearance = () => {
    const dark = root.dataset.theme === 'dark' || root.hasAttribute('data-vista-image-preview')
    if (dark !== lastDark) port.postMessage(dark ? 'dark' : 'light')
    lastDark = dark
  }
  let ready = false
  const reportPage = () => {
    reportAppearance()
    if (!ready && root.hasAttribute('data-vista-page-ready')) {
      ready = true
      port.postMessage('page-ready')
    }
  }
  const view = new MutationObserver(reportPage)
  view.observe(root, { attributeFilter: ['data-theme', 'data-vista-image-preview', 'data-vista-page-ready'] })
  document.addEventListener('focusin', report)
  document.addEventListener('focusout', blur)
  release = () => {
    active = false
    document.removeEventListener('focusin', report)
    document.removeEventListener('focusout', blur)
    view.disconnect()
    port.close()
  }
  report()
  reportPage()
})
