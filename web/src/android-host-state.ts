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
    const dark = root.dataset.theme === 'dark' || root.hasAttribute('data-vista-image-preview')
    if (dark !== lastDark) port.postMessage(dark ? 'dark' : 'light')
    lastDark = dark
  }
  const theme = new MutationObserver(reportAppearance)
  theme.observe(root, { attributeFilter: ['data-theme', 'data-vista-image-preview'] })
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
