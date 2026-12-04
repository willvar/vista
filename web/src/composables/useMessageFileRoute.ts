import { useRoute } from 'vue-router'
import { routeWorkspaceId, scopedWorkspacePath } from '../client/workspaceScope'
import { filePreviewKey } from '../ui/filePreview'
import { useRouteLayer } from './routeLayers'

export function useMessageFileRoute() {
  const route = useRoute()
  const layer = useRouteLayer('file-preview', to => to.name === 'session')
  function openFile(event: MouseEvent, href: string) {
    const session = route.params.id
    if (route.name !== 'session' || typeof session !== 'string' || event.defaultPrevented || event.button ||
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false
    const conversation = new URL(scopedWorkspacePath(routeWorkspaceId(route.params), `/api/sessions/${encodeURIComponent(session)}/`), location.origin)
    const key = filePreviewKey(href, conversation, location.href)
    if (!key) return false
    event.preventDefault()
    event.stopPropagation()
    void layer.open(key)
    return true
  }
  return { ...layer, openFile }
}
