import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'
import syntax from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import cpp from 'highlight.js/lib/languages/cpp'
import css from 'highlight.js/lib/languages/css'
import go from 'highlight.js/lib/languages/go'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import markdown from 'highlight.js/lib/languages/markdown'
import python from 'highlight.js/lib/languages/python'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import { isMarkdownFile } from './filePreview.ts'

for (const [language, grammar] of Object.entries({ bash, cpp, css, go, javascript, json, markdown, python, sql, typescript, xml, yaml })) {
  syntax.registerLanguage(language, grammar)
}

function highlight(text: string, language: string) {
  if (!language || !syntax.getLanguage(language)) return ''
  try {
    const html = syntax.highlight(text, { language, ignoreIllegals: true }).value
    // Keep dense token streams from mounting an excessive number of nodes.
    return html.length <= 4 * 1024 * 1024 ? html : ''
  } catch { return '' }
}

const documentMarkdown = new MarkdownIt({ html: false, breaks: true, highlight })
// Document previews must not navigate away or load embedded URLs. Keep the
// readable label/alt text, including in Markdown delivered by a model.
documentMarkdown.renderer.rules.link_open = () => ''
documentMarkdown.renderer.rules.link_close = () => ''
documentMarkdown.renderer.rules.image = (tokens, index) => documentMarkdown.utils.escapeHtml(tokens[index]!.content)

const typeLanguage = new Map([
  ['application/json', 'json'], ['application/xml', 'xml'], ['text/xml', 'xml'],
])

export function fileTextLanguage(name: string, mediaType: string) {
  if (isMarkdownFile(name, mediaType)) return 'markdown'
  const type = mediaType.split(';', 1)[0]!.trim().toLowerCase()
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() || ''
  if (ext === 'mjs' || ext === 'cjs') return 'javascript'
  return typeLanguage.get(type) || (syntax.getLanguage(ext) ? ext : '')
}

export function renderFileMarkdown(text: string) {
  return DOMPurify.sanitize(documentMarkdown.render(text))
}

export function highlightFileText(text: string, language: string) {
  const html = highlight(text, language)
  return html ? DOMPurify.sanitize(html, { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'] }) : undefined
}
