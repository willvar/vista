import { ref } from 'vue'

// AndroidShare.java: Binder-sized text can expand to six JSON characters per code unit.
const maxTextUnits = 1 << 20
const maxShareJSON = maxTextUnits * 6 + 128
const maxUnknownBytes = 50 * 1024 * 1024

export type AndroidShare = { id: string; text: string; files: number }
export const androidShare = ref<AndroidShare>()
let sharePort: MessagePort | undefined

export function finishAndroidShare(share: AndroidShare) {
  if (androidShare.value !== share) return
  sharePort?.postMessage(`share-done:${share.id}`)
  androidShare.value = undefined
}

export async function readAndroidShareFiles(share: AndroidShare, signal: AbortSignal) {
  const files: File[] = []
  for (let i = 0; i < share.files; i++) {
    const response = await fetch(`/__vista_android_share/${share.id}/${i}`, { signal, mode: 'same-origin', redirect: 'error' })
    const name = response.headers.get('X-Vista-Filename')
    const type = response.headers.get('X-Vista-Media-Type') || 'application/octet-stream'
    const declared = response.headers.get('X-Vista-File-Size') ?? '-1'
    const size = Number(declared)
    if (response.status !== 200 || !response.body || !name || !Number.isSafeInteger(size) || size < -1 || String(size) !== declared) {
      await response.body?.cancel()
      throw new Error('Shared attachment unavailable')
    }
    // Enforce the boundary before handing chunks to the browser's Blob storage.
    let remaining = size < 0 ? maxUnknownBytes : size
    const checked = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (chunk.byteLength > remaining) throw new Error('Shared attachment exceeds its size')
        remaining -= chunk.byteLength
        controller.enqueue(chunk)
      },
    }))
    const blob = await new Response(checked).blob()
    if (size >= 0 && size !== blob.size) throw new Error('Shared attachment is incomplete')
    files.push(new File([blob], decodeURIComponent(name), { type }))
  }
  return files
}

// Only the authenticated Android page receives this port.
let release: (() => void) | undefined
window.addEventListener('message', event => {
  // WebView's native postWebMessage has no source window or sender origin.
  const native = event.source === null && (event.origin === '' || event.origin === 'null')
  if (window !== window.top || (window as Window & { _vistaAndroidApp?: boolean })._vistaAndroidApp !== true
    || (!native && event.origin !== location.origin)
    || event.data !== 'vista:android-host-state' || event.ports.length !== 1) return
  release?.()
  const port = sharePort = event.ports[0]!
  port.onmessage = ({ data }) => {
    if (typeof data !== 'string' || data.length > maxShareJSON) return
    try {
      const item = JSON.parse(data)
      if (item?.type !== 'share' || typeof item.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(item.id)
        || typeof item.text !== 'string' || item.text.length > maxTextUnits || item.text.includes('\0') || !Number.isInteger(item.files)
        || item.files < 0 || item.files > 32 || (!item.text && !item.files) || androidShare.value?.id === item.id) return
      androidShare.value = { id: item.id, text: item.text, files: item.files }
    } catch { /* Ignore invalid host messages. */ }
  }
  port.postMessage('share-ready')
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
    sharePort = undefined
    port.close()
  }
  report()
  reportPage()
})
