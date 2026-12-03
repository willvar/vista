// The local Android host receives only composer focus and system bar icon hints.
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
    const dark = root.dataset.theme === 'dark' || !!root.querySelector('.message-image-viewer[open]')
    if (dark !== lastDark) port.postMessage(dark ? 'dark' : 'light')
    lastDark = dark
  }
  const theme = new MutationObserver(reportAppearance)
  theme.observe(root, { attributes: true, subtree: true, attributeFilter: ['data-theme', 'open'] })
  document.addEventListener('focusin', report)
  document.addEventListener('focusout', blur)
  release = () => {
    active = false
    document.removeEventListener('focusin', report)
    document.removeEventListener('focusout', blur)
    theme.disconnect()
    port.close()
  }
  report()
  reportAppearance()
})
