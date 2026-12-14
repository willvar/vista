import { tex, type MarkdownItTexOptions } from '@mdit/plugin-tex'
import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import { shallowRef } from 'vue'
import { conversationResourceLink, filePresentation, playableVideo } from './messageFile.ts'

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true })
const mathRenderer = shallowRef<typeof import('./markdownMath.ts').renderMath>()
let mathRequested = false
markdown.use(tex, {
  delimiters: 'all',
  render(source, displayMode) {
    const render = mathRenderer.value
    // Only views with a math token depend on the lazy renderer. Keep source
    // readable while it loads and if the bundled asset is unavailable.
    if (!render && !mathRequested) {
      mathRequested = true
      void import('./markdownMath.ts').then(({ renderMath }) => {
        mathRenderer.value = renderMath
      }).catch(() => {})
    }
    const html = render?.(source, displayMode) ?? markdown.utils.escapeHtml(source.trim())
    return displayMode ? `<div class="math-block">${html}</div>\n` : html
  },
} satisfies MarkdownItTexOptions)

markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const link = tokens[index]!
  const href = link.attrGet('href')
  const files = env?.files, base = env?.base
  const file = typeof href === 'string' && files instanceof URL && typeof base === 'string'
    ? conversationResourceLink(href, files, base) : undefined
  // Leave normal links, image links and rich labels to the normal renderer.
  const text = tokens[index + 1], end = tokens[index + 2]
  if (file && text?.type === 'text' && text.content.trim() && end?.type === 'link_close') {
    const name = text.content.trim(), { kind, detail } = filePresentation(name)
    const play = playableVideo(name)
    link.attrSet('href', file.href)
    link.attrJoin('class', 'message-file')
    link.attrSet('data-file-kind', kind)
    link.attrSet('data-file-action', play ? 'play' : 'preview')
    link.attrSet('title', name)
    if (play || !detail) {
      link.attrSet('target', '_blank')
      link.attrSet('rel', 'noopener noreferrer')
    } else link.attrSet('download', '')
    end.meta = { fileDetail: detail }
    return renderer.renderToken(tokens, index, options) + '<span class="message-file-icon" aria-hidden="true"></span><span class="message-file-content"><span class="message-file-name">'
  }
  if (href && !String(href).startsWith('#')) {
    link.attrSet('target', '_blank')
    link.attrSet('rel', 'noopener noreferrer')
  }
  return renderer.renderToken(tokens, index, options)
}

markdown.renderer.rules.link_close = (tokens, index, options, _env, renderer) => {
  const detail = tokens[index]!.meta?.fileDetail
  const close = renderer.renderToken(tokens, index, options)
  if (typeof detail !== 'string') return close
  return '</span>' + (detail ? `<small class="message-file-detail">${markdown.utils.escapeHtml(detail)}</small>` : '') + '</span>' + close
}

type ImagePreview = { key: string; label: string; name: string }
const renderImage = markdown.renderer.rules.image!
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const nextPreview = env?.imagePreview as (() => ImagePreview) | undefined
  const preview = nextPreview?.()
  if (!preview) return renderImage(tokens, index, options, env, renderer)
  let linked = false
  for (let i = index - 1; i >= 0; i--) {
    const token = tokens[i]!
    if (token.type === 'link_open' || token.type === 'link_close') { linked = token.type === 'link_open'; break }
  }
  const token = tokens[index]!
  const src = token.attrGet('src'), files = env?.files, base = env?.base
  const resource = typeof src === 'string' && files instanceof URL && typeof base === 'string'
    ? conversationResourceLink(src, files, base) : undefined
  const hash = resource && files instanceof URL ? resource.pathname.slice(files.pathname.length) : undefined
  if (resource) token.attrSet('src', resource.pathname + resource.search + resource.hash)
  token.attrJoin('class', 'message-file-thumbnail')
  token.attrSet('loading', 'lazy')
  token.attrSet('decoding', 'async')
  const image = renderImage(tokens, index, options, env, renderer)
  const escape = markdown.utils.escapeHtml
  const name = escape((hash ? '' : String(token.attrGet('alt') || '').trim()) || preview.name)
  const stored = hash ? ` data-image-resource="${hash}"` : ''
  const attrs = `class="message-file" data-file-kind="image" data-file-action="preview" title="${name}" data-image-preview="${escape(preview.key)}"${stored}`
  const content = `<span class="message-file-thumb">${image}</span><span class="message-file-name">${name}</span>`
  return linked ? `<span ${attrs}>${content}</span>` :
    `<button type="button" ${attrs} aria-label="${escape(preview.label)}">${content}</button>`
}

// Match only images that Markdown actually renders, and only in this
// conversation's original-resource URL scope. Links and code do not count.
export function markdownResourceImages(content: string, resources: URL, base: string): string[] {
  if (!content.includes('![')) return []
  const images: string[] = []
  for (const block of markdown.parse(content, {})) for (const token of block.children || []) {
    if (token.type !== 'image') continue
    const src = token.attrGet('src')
    if (typeof src !== 'string' || !src) continue
    const url = conversationResourceLink(src, resources, base)
    if (url) images.push(url.pathname.slice(resources.pathname.length))
  }
  return images
}

export function renderMarkdown(content: string, preview?: (index: number) => ImagePreview, files?: URL) {
  let index = 0
  return DOMPurify.sanitize(markdown.render(content, { imagePreview: preview && (() => preview(index++)), files, base: files && location.href }), { ADD_ATTR: ['target', 'download'] })
}
