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
  const image = renderImage(tokens, index, options, env, renderer)
  const src = tokens[index]!.attrGet('src')
  if (!src || !env?.imageDownload) return image
  let url: URL
  try { url = new URL(String(src), window.location.href) } catch { return image }
  if (url.origin !== window.location.origin || !isStoredImage(url.pathname)) return image
  // Keep authored links intact and avoid nesting anchors.
  for (let i = index - 1; i >= 0; i--) {
    if (tokens[i]!.type === 'link_open') return image
    if (tokens[i]!.type === 'link_close') break
  }
  const href = markdown.utils.escapeHtml(url.pathname)
  const text = markdown.utils.escapeHtml(String(env.imageDownload))
  return `${image}<br><a href="${href}" download data-vista-image-download="">${text}</a>`
}

export function renderMarkdown(content: string, imageDownload?: string) {
  return DOMPurify.sanitize(markdown.render(content, { imageDownload }), { ADD_ATTR: ['target', 'download'] })
}
