import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { isStoredImage } from './imageDownload'

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true })
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const link = tokens[index]!
  const href = link.attrGet('href')
  if (href && !String(href).startsWith('#')) {
    link.attrSet('target', '_blank')
    link.attrSet('rel', 'noopener noreferrer')
  }
  return renderer.renderToken(tokens, index, options)
}

const renderImage = markdown.renderer.rules.image!
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const nextPreview = env?.imagePreview as (() => { key: string; label: string }) | undefined
  const preview = nextPreview?.()
  let linked = false
  for (let i = index - 1; i >= 0; i--) {
    const token = tokens[i]!
    if (token.type === 'link_open' || token.type === 'link_close') { linked = token.type === 'link_open'; break }
  }
  if (linked && preview) tokens[index]!.attrSet('data-image-preview', preview.key)
  const original = renderImage(tokens, index, options, env, renderer)
  const image = preview && !linked ? `<button type="button" class="inline-image-preview" data-image-preview="${markdown.utils.escapeHtml(preview.key)}" aria-label="${markdown.utils.escapeHtml(preview.label)}">${original}</button>` : original
  const src = tokens[index]!.attrGet('src')
  if (!src || !env?.imageDownload) return image
  let url: URL
  try { url = new URL(String(src), window.location.href) } catch { return image }
  if (url.origin !== window.location.origin || !isStoredImage(url.pathname)) return image
  if (linked) return image
  const href = markdown.utils.escapeHtml(url.pathname)
  const text = markdown.utils.escapeHtml(String(env.imageDownload))
  return `${image}<br><a href="${href}" download data-vista-image-download="">${text}</a>`
}

export function renderMarkdown(content: string, preview?: (index: number) => { key: string; label: string }, imageDownload?: string) {
  let index = 0
  return DOMPurify.sanitize(markdown.render(content, { imageDownload, imagePreview: preview && (() => preview(index++)) }), { ADD_ATTR: ['target', 'download'] })
}
