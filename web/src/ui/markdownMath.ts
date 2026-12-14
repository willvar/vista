import { renderToString } from 'katex'
import './markdownMath.css'

export function renderMath(source: string, displayMode: boolean) {
  // Bound typesetting work, not the saved or displayed source.
  if (source.length > 8192) return
  try {
    return renderToString(source, {
      displayMode, trust: false, strict: 'ignore', maxExpand: 200, maxSize: 32,
    })
  } catch {
    // Invalid TeX must not take down the surrounding Markdown.
  }
}
