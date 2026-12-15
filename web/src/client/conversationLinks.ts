import type { Router } from 'vue-router'
import { workspaceIdPattern } from './workspaceScope.ts'

const conversationPath = new RegExp(`^(?:/workspaces/${workspaceIdPattern})?/sessions/${workspaceIdPattern}$`)

export function sameOriginConversationPath(href: string, origin: string) {
  let url: URL
  try { url = new URL(href, origin) } catch { return }
  if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || !conversationPath.test(url.pathname)) return
  return url.pathname + url.search + url.hash
}

// Markdown links normally open outside the document. Only plain activation
// of a Vista conversation may use the existing SPA and its leave guards.
export function installConversationLinks(router: Router, root: HTMLElement) {
  function click(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
    if (!link || !root.contains(link) || (!link.closest('.markdown') && !link.classList.contains('trace-source-link'))
      || link.hasAttribute('download') || link.relList.contains('external')
      || (link.target && !['_blank', '_self'].includes(link.target.toLowerCase()))) return
    const path = sameOriginConversationPath(link.href, location.origin)
    if (!path || router.resolve(path).name !== 'session') return
    event.preventDefault()
    // The existing router error handler reports failed navigations.
    void router.push(path).catch(() => {})
  }
  root.addEventListener('click', click)
  return () => root.removeEventListener('click', click)
}
