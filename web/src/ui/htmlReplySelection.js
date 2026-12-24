(() => {
  const content = document.getElementById('vista-reply-content')
  const app = document.querySelector('meta[name="vista-reply-parent"]')?.content || location.origin
  const send = parent.postMessage.bind(parent)
  const reportSelection = (text, rect, extent) => send({ kind: 'vista-html-reply-selection', text, rect, extent }, app)
  document.addEventListener('selectionchange', () => {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1
        || !content.contains(selection.anchorNode) || !content.contains(selection.focusNode)) return reportSelection('')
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
    if (source === parent && origin === app && data?.kind === 'vista-html-reply-clear-selection') {
      window.getSelection()?.removeAllRanges()
    }
  })
})()
