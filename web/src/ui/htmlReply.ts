import frameScript from './htmlReplyFrame.js?raw'
import interactiveScript from './htmlInteractiveFrame.js?raw'
import selectionScript from './htmlReplySelection.js?raw'
import { conversationResourceLink } from './messageFile.ts'
import { hostCapabilities } from '../state/hostCapabilities.ts'
import { readClientRuntime } from '../state/clientRuntime.ts'

const marker = '<!--vista:html-->'
const interactiveMarker = '<!--vista:html-interactive-->'
export const maxHTMLReplyHeight = 32_768
const withSelection = (shell: string) => `${selectionScript}\n;\n${shell}`.replace(/\r\n?/g, '\n')
export const frameScriptHash = 'sha256-9USPAcLibPpxwsOk6tPkB+JNVcGUdfujOM7c1p/Xco4='

export function parseHTMLReply(content: string) {
  const start = content.trimStart()
  if (start.startsWith(interactiveMarker)) return { body: start.slice(interactiveMarker.length), interactive: true }
  if (start.startsWith(marker)) return { body: start.slice(marker.length), interactive: false }
}

export function htmlReplyBody(content: string) { return parseHTMLReply(content)?.body }

// Restrictive native navigation delegates may reject about:srcdoc. Keep the
// same text fallback there, without loosening native navigation permissions.
export function supportsHTMLReplyFrame() {
  return !hostCapabilities.iosApp && !hostCapabilities.androidApp && readClientRuntime()?.kind !== 'desktop' &&
    typeof MessageChannel !== 'undefined' && 'srcdoc' in HTMLIFrameElement.prototype
}

function inertTemplate(body: string) {
  const template = document.createElement('template')
  template.innerHTML = body
  return template
}

const textBlocks = /^(article|aside|blockquote|div|dl|dt|dd|figure|figcaption|footer|h[1-6]|header|main|p|section)$/
const nonProse = 'script,style,noscript,template,iframe,object,embed,meta,link,[hidden],[aria-hidden="true"]'

function transcript(fragment: Node, captioned = false) {
  // Build prose from the inert tree, not from SVG labels, source indentation
  // or a frame that may have been unmounted by history virtualization.
  const pieces: string[] = []
  const separators = ['', ' ', '\n', '\n\n']
  let pending = 0
  const gap = (size: number) => { pending = Math.max(pending, size) }
  const append = (text: string) => {
    if (!text) return
    if (pieces.length && pending) pieces.push(separators[pending]!)
    pieces.push(text)
    pending = 0
  }
  function inline(text: string) {
    const collapsed = text.replace(/\s+/gu, ' ')
    if (collapsed.startsWith(' ')) gap(1)
    append(collapsed.trim())
    if (collapsed.endsWith(' ')) gap(1)
  }
  function visit(node: Node, hasCaption: boolean) {
    if (node.nodeType === Node.TEXT_NODE) { inline(node.textContent || ''); return }
    if (!(node instanceof Element) || node.matches(nonProse)) return
    const tag = node.localName
    if (tag === 'br') { gap(2); return }
    if (tag === 'svg' || tag === 'img') {
      if (!hasCaption) inline(tag === 'img' ? node.getAttribute('alt') || ''
        : node.getAttribute('aria-label') || node.querySelector('title,desc')?.textContent || '')
      return
    }
    if (tag === 'pre') { gap(3); append(node.textContent || ''); gap(3); return }
    if (tag === 'table' && node instanceof HTMLTableElement) {
      gap(3)
      const caption = node.caption && transcript(node.caption)
      if (caption) { append(caption); gap(2) }
      for (const row of node.rows) {
        append(Array.from(row.cells, cell => transcript(cell).replace(/\s+/gu, ' ')).join('\t'))
        gap(2)
      }
      gap(3)
      return
    }
    if (tag === 'ol' || tag === 'ul') {
      gap(2)
      const children = Array.from(node.children).filter(item => item.localName === 'li' && !item.matches(nonProse))
      const reversed = node.hasAttribute('reversed')
      let ordinal = node.hasAttribute('start') ? Number(node.getAttribute('start')) : reversed ? children.length : 1
      if (!Number.isSafeInteger(ordinal)) ordinal = 1
      for (const item of children) {
        if (item.hasAttribute('value') && Number.isSafeInteger(Number(item.getAttribute('value')))) ordinal = Number(item.getAttribute('value'))
        const text = transcript(item, hasCaption)
        if (text) { append(`${tag === 'ol' ? ordinal + '.' : '•'} ${text}`); gap(2) }
        ordinal += reversed ? -1 : 1
      }
      return
    }
    const block = textBlocks.test(tag)
    const caption = tag === 'figure' && node.querySelector(':scope > figcaption:not([hidden])')?.textContent?.trim()
    if (block) gap(3)
    for (const child of node.childNodes) visit(child, hasCaption || !!caption)
    if (block) gap(3)
  }
  for (const child of fragment.childNodes) visit(child, captioned)
  return pieces.join('')
}

export function htmlReplyText(content: string) {
  const body = htmlReplyBody(content)
  return body === undefined ? content : transcript(inertTemplate(body).content)
}

function resourceImages(fragment: DocumentFragment, resources: URL, base: string, rewrite: boolean) {
  const images = new Set<string>()
  for (const image of fragment.querySelectorAll('img[src]')) {
    const resource = conversationResourceLink(image.getAttribute('src')!, resources, base)
    if (!resource) continue
    images.add(resource.pathname.slice(resources.pathname.length))
    if (rewrite) image.setAttribute('src', resource.href)
  }
  return images
}

export function htmlReplyResourceImages(body: string, resources: URL, base: string) {
  return resourceImages(inertTemplate(body).content, resources, base, false)
}

export type HTMLReplyLink = { href: string; label: string; resource: boolean }

export function prepareHTMLReply(body: string, resources: URL, base: string) {
  const template = inertTemplate(body)
  const nodes = template.content
  for (const node of nodes.querySelectorAll('[data-vista-reply-link]')) node.removeAttribute('data-vista-reply-link')
  resourceImages(nodes, resources, base, true)
  const links = new Map<string, HTMLReplyLink & { index: number }>()
  for (const anchor of nodes.querySelectorAll('a,area')) {
    const raw = anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href')
    for (const name of ['href', 'xlink:href', 'target', 'download', 'ping']) anchor.removeAttribute(name)
    if (!raw || anchor.localName !== 'a') continue
    try {
      const resource = conversationResourceLink(raw, resources, base)
      const url = resource || new URL(raw)
      if (!resource && (!['http:', 'https:'].includes(url.protocol) || url.origin === resources.origin || url.username || url.password)) continue
      const link = links.get(url.href) || { href: url.href, label: anchor.getAttribute('aria-label')?.trim() || anchor.textContent?.trim() || url.href, resource: !!resource, index: links.size }
      links.set(url.href, link)
      anchor.setAttribute('data-vista-reply-link', String(link.index))
      anchor.setAttribute('role', 'link')
      anchor.setAttribute('tabindex', '0')
    } catch { /* A link that Vista cannot open is inert text. */ }
  }
  return { html: template.innerHTML, links: [...links.values()], get text() { return transcript(nodes) } }
}

const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

function replyDocument(resources: URL, scripts: string, body: string, linkProof = '') {
  const policy = `default-src 'none'; ${scripts}; connect-src 'none'; frame-src 'none'; style-src 'unsafe-inline'; img-src data: ${resources.origin}${resources.pathname}; form-action 'none'; base-uri 'none'`
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(policy)}">
<meta name="vista-reply-parent" content="${escapeAttribute(resources.origin)}">
${linkProof ? `<meta name="vista-reply-link-proof" content="${escapeAttribute(linkProof)}">` : ''}
<meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:where(:root){font:16px/1.55 system-ui,sans-serif;color:CanvasText;overflow-wrap:anywhere;scrollbar-width:none}
/* Do not let a transient scrollbar change layout width during auto-height
   measurement. At the height cap an internally scrollable reply needs it. */
@media (min-height:${maxHTMLReplyHeight}px){:where(:root){scrollbar-width:auto}}
:root[data-appearance=light]{color-scheme:light}:root[data-appearance=dark]{color-scheme:dark}
:where(body){margin:0}
:where(#vista-reply-content){display:flow-root;box-sizing:border-box;padding:2px;max-inline-size:100%}
:where(#vista-reply-content> :first-child){margin-block-start:0}:where(#vista-reply-content> :last-child){margin-block-end:0}
:where(img,svg){max-inline-size:100%;block-size:auto}
:where(table,pre){max-inline-size:100%;overflow-x:auto}
:where(table){display:block;inline-size:fit-content;border-collapse:collapse}
:where(th,td){padding:.3em .55em;border:1px solid GrayText}
:where(figure){margin-inline:0}:where(figcaption){margin-block-start:.35em}
:where(a[data-vista-reply-link]){cursor:pointer;color:LinkText;text-decoration:underline}
</style></head><body>${body}</body></html>`
}

export function htmlReplyDocument(resources: URL) {
  // Only this fixed script is permitted. The browser receives the trusted
  // shell first; model content arrives later on its private MessagePort.
  return replyDocument(resources, `script-src '${frameScriptHash}'; script-src-attr 'none'`,
    `<main id="vista-reply-content"></main><script>${withSelection(frameScript)}</script>`)
}

export function htmlInteractiveReplyDocument(html: string, resources: URL, linkProof: string) {
  const template = inertTemplate(html)
  // Keep inline link markers but no native navigation in the authored preview.
  for (const node of template.content.querySelectorAll('base,meta,link,frame,iframe,object,embed,portal,fencedframe')) node.remove()
  // The template stays inert until the prelude binds its links. This document
  // never connects to the static viewer's trusted bridge.
  return replyDocument(resources, "script-src 'unsafe-inline'",
    `<main id="vista-reply-content"></main><template id="vista-reply-markup">${template.innerHTML}</template><script>${withSelection(interactiveScript)}</script>`, linkProof)
}
