import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'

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
  const preview = env?.imagePreview as (() => { key: string; label: string }) | undefined
  if (!preview) return renderImage(tokens, index, options, env, renderer)
  const item = preview()
  const key = markdown.utils.escapeHtml(item.key)
  const label = markdown.utils.escapeHtml(item.label)
  let enclosing
  for (let i = index - 1; i >= 0; i--) {
    const token = tokens[i]!
    if (token.type === 'link_open' || token.type === 'link_close') { enclosing = token; break }
  }
  if (enclosing?.type === 'link_open') {
    // Keep the authored link and its keyboard/modifier behavior. A plain tap on its image previews the image.
    tokens[index]!.attrSet('data-image-preview', item.key)
    return renderImage(tokens, index, options, env, renderer)
  }
  return `<button type="button" class="inline-image-preview" data-image-preview="${key}" aria-label="${label}">${renderImage(tokens, index, options, env, renderer)}</button>`
}

export function renderMarkdown(content: string, imagePreview?: (index: number) => { key: string; label: string }) {
  let index = 0
  return DOMPurify.sanitize(markdown.render(content, { imagePreview: imagePreview && (() => imagePreview(index++)) }), { ADD_ATTR: ['target'] })
}
