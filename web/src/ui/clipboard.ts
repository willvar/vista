export async function writeClipboardText(text: string, failureMessage: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const previous = document.activeElement as HTMLElement | null
  const input = document.createElement('textarea')
  input.value = text
  input.style.cssText = 'position:fixed;inset:0 auto auto -9999px;opacity:0'
  // Dialog focus traps must also contain the temporary copy selection.
  const openDialogs = document.querySelectorAll?.('dialog[open],[role="dialog"]:not([hidden]):not([data-state="closed"]),[role="alertdialog"]:not([hidden]):not([data-state="closed"])')
  const root = previous?.closest?.('dialog,[role="dialog"],[role="alertdialog"]')
    || (openDialogs?.length ? openDialogs[openDialogs.length - 1] : null)
    || document.body
  root.append(input)
  try {
    input.focus?.({ preventScroll: true })
    input.select()
    if (typeof document.execCommand !== 'function' || !document.execCommand('copy')) throw new Error(failureMessage)
  } finally {
    input.remove()
    previous?.focus?.({ preventScroll: true })
  }
}
