import { useRoute } from 'vue-router'
import { routeWorkspaceId, scopedWorkspacePath } from '../client/workspaceScope'
import { filePreviewKey } from '../ui/filePreview'
import { useRouteLayer } from './routeLayers'

export function useMessageFileRoute() {
  const route = useRoute()
  const layer = useRouteLayer('file-preview', to => to.name === 'session')
  function resolveFileHref(href: string) {
    const session = route.params.id
    if (route.name !== 'session' || typeof session !== 'string') return
    const conversation = new URL(scopedWorkspacePath(routeWorkspaceId(route.params), `/api/sessions/${encodeURIComponent(session)}/`), location.origin)
    return filePreviewKey(href, conversation, location.href)
  }
  function openFileHref(href: string) {
    const key = resolveFileHref(href)
    if (!key) return false
    void layer.open(key)
    return true
  }
  function openFile(event: MouseEvent, href: string) {
    if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !openFileHref(href)) return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  return { ...layer, openFile, openFileHref, resolveFileHref }
}
