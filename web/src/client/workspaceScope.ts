import { createVistaClient, type VistaClient } from '@vista/client'

export const workspaceIdPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const workspaceIdFormat = new RegExp(`^${workspaceIdPattern}$`)
export function routeWorkspaceId({ workspacePrefix, workspaceId }: { workspacePrefix?: unknown; workspaceId?: unknown }) {
  return workspacePrefix === 'workspaces' && typeof workspaceId === 'string' && workspaceIdFormat.test(workspaceId)
    ? workspaceId : 'default'
}
export function scopedWorkspacePath(id: string, path: string) {
  return id === 'default' ? path : `/workspaces/${encodeURIComponent(id)}${path}`
}
export function workspaceHome(id: string) { return scopedWorkspacePath(id, '/') }
export function workspaceStorageKey(key: string, workspaceId = 'default') { return workspaceId === 'default' ? key : `${key}:${workspaceId}` }
const deviceEndpoints = new Set(['/workspaces', '/server-config', '/restart', '/stop', '/reset', '/model-catalog'])

// Navigation chooses the API base. Both clients use the SDK's own HTTP and
// event transport; only the device-wide endpoints use the unscoped base.
export function createWorkspaceClient(language: () => string, workspaceId: string, onMissing?: () => void): VistaClient {
  const device = createVistaClient({ language })
  if (workspaceId === 'default') return device
  const scoped = createVistaClient({ baseURL: location.origin + scopedWorkspacePath(workspaceId, ''), language })
  const forPath = (path: string) => {
    const route = path.split('?')[0] || ''
    return deviceEndpoints.has(route) || route.startsWith('/workspaces/') ? device : scoped
  }
  return {
    ...scoped,
    async openWorkspaceEvents(metrics, signal, pagedSessions) {
      const response = await scoped.openWorkspaceEvents(metrics, signal, pagedSessions)
      // Unlike a temporary disconnect, this scope cannot be reopened or saved.
      if (!signal.aborted && response.status === 410) onMissing?.()
      return response
    },
    url: path => forPath(path).url(path),
    request: <T>(path: string, options?: RequestInit) => forPath(path).request<T>(path, options),
    requestStream: <T>(path: string, options: RequestInit & { signal: AbortSignal }) => forPath(path).requestStream<T>(path, options),
    image: (path, signal) => forPath(path).image(path, signal),
  }
}
