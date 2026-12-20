import { streamSSE } from './sse.js'
import type { VistaClient } from './vista.js'
import type { AgentSettingsSnapshot, ServerStatus, SessionListSnapshot, SessionWindowInterest, SessionWindowSnapshot, ModelCatalog, ModelDiagnosticSummary, NetworkConfiguration, ModelCatalogInfo, LoginUpdate, MCPState, ResourceStorageStatus, ScheduleSnapshot, ServerConfig, WorkspaceEntry } from './types.js'

export const stateTopics = ['sessions', 'status', 'models', 'catalog', 'provider-login', 'mcp', 'storage', 'diagnostics', 'statistics', 'skills', 'connection-statistics', 'server-config', 'network', 'workspaces', 'drafts', 'schedules', 'agent-settings'] as const
export type StateTopic = typeof stateTopics[number]
export type StateConnection = { phase: 'connecting' | 'ready' | 'error' | 'stopped'; error?: string }
export type WorkspaceSnapshots = {
  activity?: boolean // Activity in any loaded workspace on this service.
  sessionWindow?: SessionWindowSnapshot
  sessions?: SessionListSnapshot; status?: ServerStatus; models?: ModelCatalog; catalog?: ModelCatalogInfo
  providerLogins?: LoginUpdate[]; mcp?: MCPState; storage?: ResourceStorageStatus
  network?: NetworkConfiguration
  serverConfig?: ServerConfig
  // Earlier streams pushed only the reply preference. Absent is not off.
  agentSettings?: Omit<AgentSettingsSnapshot, 'delegationEnabled'> & { delegationEnabled?: boolean }
  schedules?: ScheduleSnapshot
  workspaces?: WorkspaceEntry[]
  diagnostics?: { after: number; through: number; records: ModelDiagnosticSummary[] }
}
type Checkpoint = WorkspaceSnapshots & { epoch: string; revisions: Record<StateTopic, number>; subscriptionId?: string }
type Listener = {
  topics: StateTopic[]
  receive: (topics: StateTopic[], signal: AbortSignal, snapshots: Checkpoint, revisions: Checkpoint['revisions']) => Promise<void>
  active: boolean; lifetime: AbortController; seen: Partial<Record<StateTopic, number>>; epoch: string; attempt: number; pending?: Promise<void>
}
const snapshotKeys = { sessions: 'sessions', status: 'status', models: 'models', catalog: 'catalog',
  'provider-login': 'providerLogins', mcp: 'mcp', storage: 'storage', diagnostics: 'diagnostics', statistics: undefined, skills: undefined, 'connection-statistics': undefined, 'server-config': 'serverConfig', network: 'network', workspaces: 'workspaces', drafts: undefined, schedules: 'schedules', 'agent-settings': 'agentSettings' } as const
type Options = {
  client: Pick<VistaClient, 'openWorkspaceEvents' | 'request'>
  status: (status: StateConnection) => void
  metrics: (status: ServerStatus) => void
  activity?: (active: boolean) => void
  reconnectDelayMs?: number
  idleTimeoutMs?: number
  pagedSessions?: boolean
}

function validStatus(status: ServerStatus) {
  return status?.state === 'running' && !!status.sessions && Array.isArray(status.workerMetrics) && Number.isFinite(Date.parse(status.sampledAt))
}

export function createWorkspaceSync(options: Options) {
  const { client } = options
  const listeners = new Set<Listener>()
  let connection: AbortController | undefined
  let metrics = false
  let sessionWindow: SessionWindowInterest | undefined
  let stopped = true
  let attempt = 0
  let latest: { point: Checkpoint; signal: AbortSignal; attempt: number } | undefined
  let interestsChanged: (() => void) | undefined

  function deliver(listener: Listener, state: NonNullable<typeof latest>) {
    const run = async () => {
      if (!listener.active || state.signal.aborted) return
      const topics = listener.topics.filter(topic => listener.attempt !== state.attempt || listener.epoch !== state.point.epoch || listener.seen[topic] !== state.point.revisions[topic])
      if (!topics.length) return
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(new Error('State synchronization timed out')), 10_000)
      const signal = AbortSignal.any([state.signal, listener.lifetime.signal, timeout.signal])
      try {
        await listener.receive(topics, signal, state.point, state.point.revisions)
        if (signal.aborted) throw signal.reason
        listener.seen = { ...state.point.revisions }; listener.epoch = state.point.epoch; listener.attempt = state.attempt
      } catch (error) { if (listener.active) throw error }
      finally { clearTimeout(timer); timeout.abort() }
    }
    return listener.pending = (listener.pending ?? Promise.resolve()).catch(() => {}).then(run)
  }

  function subscribe(topics: StateTopic[], receive: Listener['receive']) {
    const listener: Listener = { topics, receive, active: true, lifetime: new AbortController(), seen: {}, epoch: '', attempt: -1 }
    listeners.add(listener)
    interestsChanged?.()
    // A newly opened view receives the latest valid payload, or performs one
    // initial snapshot read. It does not wait for another change/heartbeat.
    if (latest) {
      const state = latest
      void deliver(listener, state).catch(error => {
        if (listener.active && !stopped && !state.signal.aborted) { options.status({ phase: 'error', error: String(error) }); connect() }
      })
    }
    return () => { listener.active = false; listener.lifetime.abort(); listeners.delete(listener); interestsChanged?.() }
  }

  function connect() {
    connection?.abort()
    const owner = connection = new AbortController()
    const current = () => !owner.signal.aborted && connection === owner
    latest = undefined
    let subscriptionId = '', sentInterests = '', updatingInterests = false
    let workspaceInterest = 'workspaces'
    let supportsAgentSettings = false
    let subscriptionSignal: AbortSignal | undefined
    const updateInterests = async () => {
      if (!subscriptionId || !subscriptionSignal || subscriptionSignal.aborted || updatingInterests || !current()) return
      updatingInterests = true
      try {
        while (current()) {
          const topics = [...new Set([...listeners].flatMap(listener => listener.topics.map(topic => topic === 'workspaces' ? workspaceInterest : topic)))].filter(topic => topic !== 'agent-settings' || supportsAgentSettings).sort()
          const window = sessionWindow
          const key = JSON.stringify([topics, window])
          if (key === sentInterests) break
          const id = subscriptionId, signal = subscriptionSignal!
          try {
            const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
            await client.request('/events/subscriptions', { method: 'PUT', body: JSON.stringify({ id, topics, timezone, sessionWindow: window }), signal })
          } catch (error) { if (!signal.aborted) throw error }
          if (!current() || !subscriptionId || subscriptionSignal?.aborted) break
          if (id === subscriptionId) sentInterests = key
        }
      } catch (error) {
        if (current()) { options.status({ phase: 'error', error: String(error) }); connect() }
      } finally { updatingInterests = false }
    }
    // Batch component mounts/unmounts without reconnecting the shared stream.
    interestsChanged = () => { queueMicrotask(() => { void updateInterests() }) }
    options.status({ phase: 'connecting' })
    void streamSSE(signal => client.openWorkspaceEvents(metrics, signal, options.pagedSessions), {
      signal: owner.signal,
      reconnectDelayMs: options.reconnectDelayMs,
      idleTimeoutMs: options.idleTimeoutMs,
      onConnect() { attempt++; latest = undefined; subscriptionId = ''; sentInterests = ''; subscriptionSignal = undefined },
      onDisconnect() { if (current()) options.status({ phase: 'error', error: 'State connection closed' }) },
      onError(error) { if (current()) options.status({ phase: 'error', error: String(error) }) },
      async onFrame(frame, signal) {
        if (frame.event === 'metrics') {
          const status: ServerStatus = JSON.parse(frame.data)
          if (!validStatus(status)) throw new Error('Invalid metrics frame')
          if (current()) options.metrics(status)
          return
        }
        if (frame.event !== 'state') return
        const point: Checkpoint = JSON.parse(frame.data)
        // Pre-rename servers sent only this legacy revision and no list payload.
        const legacy = (point.revisions as undefined | { profiles?: number })?.profiles
        if (point.revisions && point.revisions.workspaces === undefined && typeof legacy === 'number') {
          point.revisions.workspaces = legacy
          workspaceInterest = 'profiles'
        }
        // Older servers can still serve all pre-existing topics.
        supportsAgentSettings = point.revisions?.['agent-settings'] !== undefined
        if (point.revisions && !supportsAgentSettings) point.revisions['agent-settings'] = 0
        if (!point.epoch || !point.revisions || stateTopics.some(topic => !Number.isSafeInteger(point.revisions[topic]) || point.revisions[topic]! < 0)) throw new Error('Invalid state checkpoint')
        if (point.subscriptionId && point.subscriptionId !== subscriptionId) {
          subscriptionId = point.subscriptionId; subscriptionSignal = signal; sentInterests = ''; interestsChanged?.()
        }
        if (point.sessions !== undefined && (!point.sessions || !Array.isArray(point.sessions.items) || !point.sessions.throughSequences
          || point.sessions.items.some(session => !session || typeof session.id !== 'string' || typeof session.title !== 'string'
            || !Number.isSafeInteger(point.sessions!.throughSequences[session.id]) || point.sessions!.throughSequences[session.id]! < 0))) throw new Error('Invalid session list snapshot')
        const window = point.sessionWindow
        if (window !== undefined && (window?.version !== `${point.epoch}:${point.revisions.sessions}` || window.page !== 1
          || !Number.isSafeInteger(window.pageSize) || window.pageSize < 1 || window.pageSize > 100 || window.interest?.size !== window.pageSize
          || !Number.isSafeInteger(window.total) || !Number.isSafeInteger(window.attention) || window.attention! < 0
          || !Array.isArray(window.items) || window.items.length !== Math.min(window.pageSize, window.total)
          || window.items.some(row => typeof row?.id !== 'string' || typeof row.title !== 'string'
            || !Number.isSafeInteger(window.throughSequences?.[row.id]) || window.throughSequences![row.id]! < 0))) throw new Error('Invalid session window snapshot')
        if (point.schedules !== undefined && (!point.schedules || point.schedules.version !== `${point.epoch}:${point.revisions.schedules}`
          || !Array.isArray(point.schedules.items) || point.schedules.items.some(item => !item?.id || typeof item.name !== 'string'
            || !item.rule || typeof item.rule.timezone !== 'string' || !Number.isSafeInteger(item.revision)
            || !Number.isSafeInteger(item.nextAt)))) throw new Error('Invalid schedule snapshot')
        if (point.status !== undefined && !validStatus(point.status)) throw new Error('Invalid status snapshot')
        if (point.models !== undefined && (!point.models || typeof point.models.default !== 'string' || !Array.isArray(point.models.models))) throw new Error('Invalid models snapshot')
        if (point.catalog !== undefined && (!point.catalog || typeof point.catalog.revision !== 'string')) throw new Error('Invalid catalog snapshot')
        if (point.providerLogins !== undefined && (!Array.isArray(point.providerLogins) || point.providerLogins.some(login => !login?.id || typeof login.status !== 'string'))) throw new Error('Invalid login snapshot')
        if (point.mcp !== undefined && (!point.mcp || !Array.isArray(point.mcp.servers) || !Array.isArray(point.mcp.logins))) throw new Error('Invalid MCP snapshot')
        if (point.storage !== undefined && (!point.storage || typeof point.storage.phase !== 'string')) throw new Error('Invalid storage snapshot')
        if (point.serverConfig !== undefined && (!point.serverConfig || typeof point.serverConfig.revision !== 'string'
          || typeof point.serverConfig.version !== 'string' || !point.serverConfig.schema || !point.serverConfig.config
          || !Number.isSafeInteger(point.serverConfig.config.port) || point.serverConfig.config.port < 1 || point.serverConfig.config.port > 65535
          || !Number.isSafeInteger(point.serverConfig.runningPort) || !['file', 'default'].includes(point.serverConfig.source))) throw new Error('Invalid server configuration snapshot')
        if (point.agentSettings !== undefined && (!supportsAgentSettings || typeof point.agentSettings?.htmlReplies !== 'boolean'
          || point.agentSettings.delegationEnabled !== undefined && typeof point.agentSettings.delegationEnabled !== 'boolean'
          || point.agentSettings.version !== `${point.epoch}:${point.revisions['agent-settings']}`)) throw new Error('Invalid agent settings snapshot')
        if (point.network !== undefined && (!point.network || typeof point.network.revision !== 'string' || typeof point.network.version !== 'string' || !point.network.config || !Array.isArray(point.network.config.profiles))) throw new Error('Invalid network configuration snapshot')
        if (point.workspaces !== undefined && (!Array.isArray(point.workspaces) || point.workspaces[0]?.id !== 'default'
          || point.workspaces.some(space => !space || typeof space.id !== 'string' || typeof space.name !== 'string'
            || space.icon !== undefined && typeof space.icon !== 'string'))) throw new Error('Invalid workspace list snapshot')
        if (point.diagnostics !== undefined && (!point.diagnostics || !Array.isArray(point.diagnostics.records)
          || !Number.isSafeInteger(point.diagnostics.after) || point.diagnostics.after < 0
          || point.diagnostics.through !== point.revisions.diagnostics || point.diagnostics.after > point.diagnostics.through
          || point.diagnostics.records.length !== point.diagnostics.through - point.diagnostics.after)) throw new Error('Invalid diagnostic update')
        // An unchanged revision can reuse its bounded payload when a view is
        // opened later. Never reuse a payload across a missed change/epoch.
        if (latest?.point.epoch === point.epoch) {
          stateTopics.forEach(topic => {
            const key = snapshotKeys[topic]
            if (key && point[key] === undefined && latest!.point.revisions[topic] === point.revisions[topic]) Object.assign(point, { [key]: latest!.point[key] })
          })
        }
        if (typeof point.activity === 'boolean') options.activity?.(point.activity)
        latest = { point, signal, attempt }
        await Promise.all([...listeners].map(listener => deliver(listener, latest!)))
        if (current()) options.status({ phase: 'ready' })
      },
    })
  }

  return {
    subscribe,
    snapshot: (): Readonly<WorkspaceSnapshots> | undefined => latest && !latest.signal.aborted ? latest.point : undefined,
    start(value = false) { metrics = value; stopped = false; connect() },
    setMetrics(value: boolean) { if (metrics === value) return false; metrics = value; if (!stopped) { connect(); return true }; return false },
    setSessionWindow(value: SessionWindowInterest | undefined) {
      if (JSON.stringify(sessionWindow) === JSON.stringify(value)) return
      sessionWindow = value
      interestsChanged?.()
    },
    reconnect() { if (!stopped) connect() },
    stop() { stopped = true; connection?.abort(); interestsChanged = undefined; latest = undefined; options.status({ phase: 'stopped' }) },
  }
}
