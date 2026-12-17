import { createToaster } from '@ark-ui/vue/toast'

export const resultToaster = createToaster<string>({
  placement: 'top',
  max: 1,
  removeDelay: 0,
  // Passive receipts have no keyboard action. An empty hotkey matches every key in Zag.
  hotkey: ['VistaResultToast'],
  offsets: {
    top: 'calc(max(var(--vista-safe-top), var(--vista-desktop-caption-height, 0px)) + 12px)',
    right: 'calc(max(0px, var(--vista-safe-right) - env(safe-area-inset-right, 0px)) + 12px)',
    bottom: '12px',
    left: 'calc(max(0px, var(--vista-safe-left) - env(safe-area-inset-left, 0px)) + 12px)',
  },
})

// Only report a completed user action. Repeated changes replace the previous
// receipt so the user never sees old results queued behind a new one.
export function notifyResult(message: string, type: 'success' | 'error' | 'info' = 'success') {
  resultToaster.remove()
  resultToaster.create({ title: message, type, duration: type === 'error' ? 5000 : 4000 })
}
