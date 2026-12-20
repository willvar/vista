import { agentFailureReason, isTimelineEvent } from '@vista/client'
import type { AgentTaskView, ModelResultView, StreamEvent, ToolOutputRef } from '@vista/client'
import { inRunTraceRange, type RunTraceRange } from './runTraceRange.ts'

export type TraceStatus = 'loading' | 'streaming' | 'success' | 'error' | 'abort'
export type TraceSearchOutput = { matches: { path: string; line?: number; text: string; context?: boolean }[]; paths?: string[]; count?: number; filesScanned?: number; truncated: boolean; warnings?: { path: string; error: string }[] }
type TraceMessageSearchHit = { sessionId: string; title: string; sequence: number; role: string; snippet: string }
type TraceMessageSearchOutput = { matches: TraceMessageSearchHit[]; hasMore: boolean }
export type TraceInstructionOutput = { path: string; bytes?: number }[]
export type TraceFileDiff = { path: string; created: boolean; deleted?: boolean; unified: string; omitted?: 'too_large' | 'unavailable' }
export type RunTraceNode = {
  key: string; sequence: number; lastSequence: number; kind: 'tool' | 'reasoning' | 'text' | 'source' | 'retry' | 'assignment' | 'outcome' | 'report'
  taskId: string; parentTaskId?: string; title: string; summary?: string; body: string; status?: TraceStatus
  turn?: number; modelId?: string; reasoningEffort?: string; truncated?: boolean
  callId?: string; toolName?: string; outputRef?: ToolOutputRef; artifactIds: string[]; jobIds: string[]; eventData: any
  delegatedTaskId?: string; report?: AgentTaskView['report']; reportComplete?: boolean; createdAt?: string
  rawBody?: string; markdown?: boolean
  stagedFile?: { name: string; mediaType: string; bytes?: number }
  retryReasons?: { attempt: number; reason: string }[]
  input?: { command: string; directory: string; timeoutSeconds: number }
  error?: string; resultSummaryKey?: string; resultSummaryParams?: Record<string, string | number>
  search?: TraceSearchOutput; messageSearch?: TraceMessageSearchOutput; instructions?: TraceInstructionOutput; diff?: TraceFileDiff; diffs?: TraceFileDiff[]
}
export type RunTraceTask = AgentTaskView & { sequence: number; lastSequence: number; assignmentSequence?: number; outcomeSequence?: number; outcomeAt?: string; background?: boolean; modelId?: string; modelKey?: string; modelProvider?: string; modelName?: string; providerName?: string; reasoningEffort?: string; failureReason?: string; nodes: RunTraceNode[] }
export type TraceAgentHierarchyEntry = { task: RunTraceTask; number: number; depth: number; parentId?: string }

export function buildTraceAgentHierarchy(tasks: readonly RunTraceTask[]): TraceAgentHierarchyEntry[] {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const compare = (a: RunTraceTask, b: RunTraceTask) => a.sequence - b.sequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const ordered = [...byId.values()].sort(compare)
  // Numbers follow creation order, independently of hierarchy or later activity.
  const numbers = new Map(ordered.filter(task => task.id !== 'main').map((task, index) => [task.id, index + 1]))
  const parents = new Map<string, string>()
  for (const task of ordered) {
    if (task.id !== 'main' && task.parentId && task.parentId !== task.id && byId.has(task.parentId)) {
      parents.set(task.id, task.parentId)
    }
  }
  // Invalid ancestry must not hide agents or invent a delegation relationship.
  const resolved = new Set<string>()
  for (const task of ordered) {
    const path: string[] = []
    const positions = new Map<string, number>()
    let id: string | undefined = task.id
    while (id && !resolved.has(id) && !positions.has(id)) {
      positions.set(id, path.length)
      path.push(id)
      id = parents.get(id)
    }
    if (id && positions.has(id)) for (const cyclicId of path.slice(positions.get(id)!)) parents.delete(cyclicId)
    for (const visited of path) resolved.add(visited)
  }
  const children = new Map<string, RunTraceTask[]>()
  const roots: RunTraceTask[] = []
  for (const task of ordered) {
    const parentId = parents.get(task.id)
    if (!parentId) roots.push(task)
    else {
      const siblings = children.get(parentId) || []
      siblings.push(task)
      children.set(parentId, siblings)
    }
  }
  roots.sort((a, b) => a.id === 'main' ? -1 : b.id === 'main' ? 1 : compare(a, b))
  const entries: TraceAgentHierarchyEntry[] = []
  function visit(task: RunTraceTask, depth: number) {
    entries.push({ task, number: task.id === 'main' ? 0 : numbers.get(task.id)!, depth, parentId: parents.get(task.id) })
    for (const child of children.get(task.id) || []) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, root.id === 'main' ? 0 : 1)
  return entries
}

const toolOperationLabels: Record<string, string> = {
  shell: 'traceOpShell', bash: 'traceOpShell', shell_background: 'traceOpBackground', background: 'traceOpBackground',
  read_file: 'traceOpRead', read: 'traceOpRead', write_file: 'traceOpWrite', edit_instructions: 'traceOpEditInstructions', write: 'traceOpWrite',
  apply_patch: 'traceOpPatch', find_files: 'traceOpFindFiles',
  list_files: 'traceOpList', search_files: 'traceOpSearch', search: 'traceOpSearch', grep: 'traceOpSearch',
  request_delegation: 'traceOpRequestDelegation', resolve_delegation: 'traceOpResolveDelegation',
  delegate: 'traceOpDelegate', await_agent: 'traceOpAwaitAgent', cancel_agent: 'traceOpCancelAgent',
  fetch_url: 'traceOpFetch',
  webfetch: 'traceOpFetch', websearch: 'traceOpWebSearch', start_background: 'traceOpBackground', stop_background: 'traceOpStopBackground', update_background_timeout: 'traceOpUpdateBackgroundTimeout',
  project_instructions: 'traceOpFindInstructions', read_project_instruction: 'traceOpReadInstructions',
  list_skills: 'traceOpListSkills', read_skill: 'traceOpReadSkill', history_index: 'traceOpBrowseHistory',
  read_history: 'traceOpReadHistory', search_messages: 'traceOpSearchMessages', read_model_output: 'traceOpReadAnswer', read_tool_output: 'traceOpReadToolOutput',
  list_sessions: 'manageSessions', read_session: 'traceOpBrowseHistory', close_sessions: 'closeSelected', delete_sessions: 'deleteSelected',
  list_resources: 'traceOpListResources', read_resource: 'traceOpReadResource',
  mcp_list_tools: 'traceOpListTools', mcp_call_tool: 'traceOpRemoteTool',
  memory: 'traceOpMemory',
}
export function toolOperationLabelKey(name?: string): string { return toolOperationLabels[(name || '').split('/').at(-1) || ''] || 'traceOpTool' }

export function traceStatus(status: string | undefined): TraceStatus | undefined {
  if (status === 'started' || status === 'running') return 'loading'
  if (status === 'succeeded' || status === 'completed') return 'success'
  if (status === 'failed') return 'error'
  if (status === 'canceled' || status === 'cancelled' || status === 'interrupted') return 'abort'
}
export function traceTaskId(event: StreamEvent): string {
  return event.data?.taskId || 'main'
}
export function traceEventTime(event: StreamEvent): string | undefined { return event.createdAt || event.data?.createdAt }
export function compactTraceText(text = '', limit = 110): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line
}
export function toolSummaryText(name: string | undefined, summary = ''): string {
  if (toolOperationLabelKey(name) !== 'traceOpReadSkill') return summary
  const path = summary.replaceAll('\\', '/').replace(/\/+$/, '')
  const system = path.match(/^skill:\/\/system\/([^/]+)/)?.[1]
  if (system) return system
  const parts = path.split('/')
  return (parts.at(-1)?.toLowerCase() === 'skill.md' ? parts.at(-2) : parts.at(-1)) || summary
}
export function reasoningDisplayText(content: string): string {
  // Older traces joined complete summary headings without their paragraph
  // boundaries. Repair only unambiguous heading-only text for display;
  // streamed deltas, canonical history and ordinary Markdown stay untouched.
  return /^\*\*[^*\n`\\]+(?:\*\*\*\*[^*\n`\\]+)+\*\*$/.test(content)
    ? content.replaceAll('****', '**\n**') : content
}
function searchResultPath(root: unknown, path: string): string {
  if (typeof root !== 'string' || !root || /^(?:[\\/]|[A-Za-z]:)/.test(path)) return path
  if (path === '.') return root
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return root.replace(/[\\/]+$/, '') + separator + path.replaceAll('/', separator)
}

export function projectToolOutput(raw: string, toolName?: string): Pick<RunTraceNode, 'body' | 'rawBody' | 'markdown' | 'stagedFile' | 'search' | 'messageSearch' | 'instructions' | 'diff' | 'diffs' | 'error' | 'resultSummaryKey' | 'resultSummaryParams'> {
  try {
    const value: unknown = JSON.parse(raw)
    if (Array.isArray(value) && toolOperationLabelKey(toolName) === 'traceOpFindInstructions') {
      return { body: '', rawBody: raw, instructions: value.filter(item => item && typeof item.path === 'string').map(item => ({ path: item.path, bytes: typeof item.bytes === 'number' ? item.bytes : undefined })) }
    }
    if (Array.isArray(value) && toolOperationLabelKey(toolName) === 'traceOpListSkills') {
      const skills = value.filter(item => item && typeof item.name === 'string' && typeof item.path === 'string')
      return { body: skills.map(item => [item.name, item.description, item.path].filter(Boolean).join('\n')).join('\n\n'), rawBody: raw, resultSummaryKey: skills.length ? 'traceSkillsFound' : 'traceNoSkills', resultSummaryParams: { count: skills.length } }
    }
    if (toolName && Array.isArray(value)) return value.length ? { body: JSON.stringify(value, null, 2), rawBody: raw } : { body: '', rawBody: raw, resultSummaryKey: 'traceNoResults' }
    if (toolName && typeof value === 'string') return { body: value, rawBody: raw }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { body: '', rawBody: raw }
    const fields = value as Record<string, unknown>
    if (toolName === 'stage_resource' && typeof fields.name === 'string' && typeof fields.mediaType === 'string') {
      const bytes = typeof fields.bytes === 'number' && fields.bytes >= 0 ? fields.bytes : undefined
      return { body: '', rawBody: raw, stagedFile: { name: fields.name, mediaType: fields.mediaType, bytes } }
    }
    const error = typeof fields.error === 'string' ? fields.error : fields.error && typeof fields.error === 'object' && typeof (fields.error as any).message === 'string' ? (fields.error as any).message : ''
    const operation = toolOperationLabelKey(toolName)
    const head = typeof fields.preview === 'string' ? fields.preview : ''
    const tail = fields.tail as { content?: unknown } | undefined
    const preview = operation === 'traceOpShell' && typeof tail?.content === 'string' ? `${head}\n…\n${tail.content}` : head
    if (['traceOpAwaitAgent', 'traceOpCancelAgent'].includes(operation) && fields.status === 'canceled' && typeof fields.taskId === 'string') return { body: '', rawBody: raw, resultSummaryKey: 'traceAgentCanceled' }
    if (operation === 'traceOpPatch' && Array.isArray(fields.files)) {
      const diffs = fields.files.map(file => file?.diff).filter(diff => diff && typeof diff.path === 'string' && typeof diff.created === 'boolean' && typeof diff.unified === 'string') as TraceFileDiff[]
      if (diffs.length) return { body: '', rawBody: raw, diffs, error: error || undefined }
    }
    if (error) return { body: preview, error, rawBody: raw }
    if (['traceOpWrite', 'traceOpEditInstructions'].includes(operation) && fields.diff && typeof fields.diff === 'object') {
      const diff = fields.diff as Record<string, unknown>
      if (typeof diff.path === 'string' && typeof diff.created === 'boolean' && typeof diff.unified === 'string') {
        return { body: '', rawBody: raw, diff: { path: diff.path, created: diff.created, ...(diff.deleted === true ? { deleted: true } : {}), unified: diff.unified, omitted: diff.omitted === 'too_large' || diff.omitted === 'unavailable' ? diff.omitted : undefined } }
      }
    }
    if (fields.status === 'instructions_required' && fields.executed === false && Array.isArray(fields.instructions)) {
      return { body: '', rawBody: raw, resultSummaryKey: 'traceInstructionsRequired', instructions: fields.instructions.filter(item => item && typeof item.path === 'string').map(item => ({ path: item.path, bytes: typeof item.bytes === 'number' ? item.bytes : undefined })) }
    }
    if (operation === 'traceOpMemory' && Array.isArray(fields.memories)) {
      const memories = fields.memories.filter(item => item && typeof item.text === 'string')
      return { body: memories.map(item => item.text).join('\n\n'), rawBody: raw, resultSummaryKey: memories.length ? undefined : 'memoriesEmpty' }
    }
    if (operation === 'traceOpMemory' && typeof fields.text === 'string') {
      const resultSummaryKey = ({ add: 'memoryAdded', update: 'memoryUpdated', remove: 'memoryRemoved' } as Record<string, string>)[String(fields.action)]
      return { body: fields.text, rawBody: raw, resultSummaryKey }
    }
    if (operation === 'traceOpShell' && typeof fields.signal === 'string' && fields.signal) return { body: preview, error: `terminated by signal: ${fields.signal}`, rawBody: raw }
    if (operation === 'traceOpShell' && fields.complete === true && typeof fields.exitCode === 'number' && fields.exitCode !== 0) return { body: preview, error: `exit code ${fields.exitCode}`, rawBody: raw }
    if (operation === 'traceOpBackground' && typeof fields.jobId === 'string') return { body: '', rawBody: raw, resultSummaryKey: 'traceProcessStarted' }
    if (operation === 'traceOpUpdateBackgroundTimeout' && typeof fields.expiresAt === 'string') return { body: '', rawBody: raw, resultSummaryKey: 'traceProcessDeadlineUpdated' }
    if (operation === 'traceOpStopBackground' && fields.status === 'stopping') return { body: '', rawBody: raw, resultSummaryKey: 'traceProcessStopRequested' }
    if (operation === 'traceOpDelegate' && typeof fields.taskId === 'string' && fields.status === 'running') return { body: '', rawBody: raw, resultSummaryKey: 'traceAgentStarted' }
    if (operation === 'traceOpAwaitAgent' && fields.status === 'running' && Array.isArray(fields.pendingTaskIds)) return { body: '', rawBody: raw, resultSummaryKey: 'traceAgentsRunning', resultSummaryParams: { count: fields.pendingTaskIds.length } }
    if (operation === 'traceOpSearchMessages' && Array.isArray(fields.matches)) {
      const matches = fields.matches.filter((item): item is TraceMessageSearchHit => item && typeof item.sessionId === 'string' && typeof item.title === 'string'
        && Number.isInteger(item.sequence) && item.sequence > 0 && typeof item.role === 'string' && typeof item.snippet === 'string')
      const row = (fields.nextCursor as { row?: unknown } | undefined | null)?.row
      return { body: '', rawBody: raw, messageSearch: { matches, hasMore: typeof row === 'number' && Number.isInteger(row) && row > 0 } }
    }
    const warnings = Array.isArray(fields.warnings) ? fields.warnings.filter(item => item && typeof item.path === 'string' && typeof item.error === 'string') : []
    const searchWarnings = warnings.length ? { warnings } : {}
    if (Array.isArray(fields.matches) || (operation === 'traceOpSearch' && Array.isArray(fields.files))) {
      const rows = Array.isArray(fields.matches) ? fields.matches : (fields.files as any[]).flatMap(file => file && typeof file.path === 'string' && Array.isArray(file.matches) ? file.matches.map((match: any) => ({ ...match, path: file.path })) : [])
      const matches = rows.filter(item => item && (typeof item.path === 'string' || typeof item.offset === 'number') && typeof item.text === 'string').map(item => ({ path: typeof item.path === 'string' ? searchResultPath(fields.root, item.path) : `@${item.offset} B`, line: typeof item.line === 'number' ? item.line : undefined, text: item.text, ...(item.context === true ? { context: true } : {}) }))
      return { body: '', rawBody: raw, search: { matches, ...(Array.isArray(fields.paths) ? { paths: fields.paths.filter(path => typeof path === 'string').map(path => searchResultPath(fields.root, path)) } : {}), ...(typeof fields.count === 'number' ? { count: fields.count } : {}), filesScanned: typeof fields.filesScanned === 'number' ? fields.filesScanned : undefined, truncated: fields.truncated === true, ...searchWarnings } }
    }
    if (operation === 'traceOpFindFiles' && Array.isArray(fields.paths)) return { body: '', rawBody: raw, search: { matches: [], paths: fields.paths.filter(path => typeof path === 'string').map(path => searchResultPath(fields.root, path)), truncated: fields.truncated === true, ...searchWarnings } }
    if (typeof fields.answer === 'string') return { body: fields.answer, rawBody: raw, markdown: true }
    if (operation === 'traceOpShell' && typeof fields.preview === 'string') return { body: preview, rawBody: raw }
    for (const name of ['preview', 'content', 'text', 'output']) if (typeof fields[name] === 'string') return { body: fields[name], rawBody: raw }
    // Preserve structured tool data when it has no dedicated presentation;
    // lifecycle metadata stays in the run's diagnostics.
    const metadata = new Set(['id', 'artifactId', 'jobId', 'outputPath', 'runId', 'turn', 'bytes', 'directory', 'status', 'exitCode', 'signal', 'complete', 'truncated', 'path', 'sha256', 'nextOffset'])
    if (toolName && Object.keys(fields).some(key => !metadata.has(key))) return { body: JSON.stringify(value, null, 2), rawBody: raw }
    return { body: '', rawBody: raw }
  } catch {
    // A compact overview may contain only the start of a JSON envelope. Keep its metadata in details too.
    return /^(?:\{|\[\s*(?:\{|"|\d|true|false|null|\]))/.test(raw.trimStart()) ? { body: '', rawBody: raw } : { body: raw }
  }
}

export function buildRunTrace(events: readonly StreamEvent[], options: RunTraceRange & { runId: string; active: boolean; replyTurns?: readonly number[]; modelResults?: readonly ModelResultView[] }) {
  const tasks = new Map<string, RunTraceTask>()
  const nodes = new Map<string, RunTraceNode>()
  const toolCalls = new Map<string, string>()
  const completed = new Set<string>()
  const models = new Map<string, { id?: string; reasoningEffort?: string }>()
  const outputLinks = new Map<string, { artifacts: Set<string>; jobs: Set<string> }>()
  let finished: StreamEvent | undefined
  let activeTextGroup = '', activeTextKey = ''
  for (const result of options.modelResults || []) {
    if (result.runId !== options.runId || !inRunTraceRange(result.sequence, options)) continue
    const id = result.taskId || 'main'
    const turn = `${id}/${result.turn}`
    completed.add(turn)
    models.set(turn, { id: result.id, reasoningEffort: result.reasoningEffort })
  }
  function task(id: string, event: StreamEvent): RunTraceTask {
    let value = tasks.get(id)
    if (!value) {
      value = { id, parentId: event.data?.parentTaskId, title: '', status: '', sequence: event.sequence, lastSequence: event.sequence, nodes: [] }
      tasks.set(id, value)
    }
    return value
  }
  const ordered = [...events].filter(event => event.data?.runId === options.runId && inRunTraceRange(event.sequence, options)).sort((a, b) => a.sequence - b.sequence)
  for (const event of ordered) {
    const data = event.data || {}
    if (event.kind === 'tool' && data.tool?.name?.split('/').at(-1) === 'update_checklist') continue
    const id = traceTaskId(event)
    const turn = `${id}/${data.turn}`
    if (event.kind === 'model_result') {
      completed.add(turn)
      models.set(turn, { id: data.modelResult?.id, reasoningEffort: data.modelResult?.reasoningEffort })
    }
    if ((event.kind === 'artifact' || event.kind === 'job') && data.callId && data.id) {
      const key = `${id}/${data.callId}`
      const links = outputLinks.get(key) || { artifacts: new Set<string>(), jobs: new Set<string>() }
      ;(event.kind === 'artifact' ? links.artifacts : links.jobs).add(data.id)
      outputLinks.set(key, links)
    }
  }
  for (const event of ordered) {
    const data = event.data || {}
    if (event.kind === 'tool' && data.tool?.name?.split('/').at(-1) === 'update_checklist') continue
    const id = traceTaskId(event)
    const turn = `${id}/${data.turn}`
    if (isTimelineEvent(event) && !['model_delta', 'model_reasoning_delta'].includes(event.kind)) activeTextGroup = ''
    if (event.kind === 'agent_task' && data.task?.id) {
      const current = task(data.task.id, event)
      Object.assign(current, data.task)
      if (data.task.status === 'started') current.assignmentSequence ??= event.sequence
      else if (traceStatus(data.task.status) !== 'loading' && data.task.status && current.outcomeSequence === undefined) {
        current.outcomeSequence = event.sequence
        current.outcomeAt = event.createdAt
      }
      current.lastSequence = event.sequence
    } else if (event.kind === 'runtime_event') {
      const failure = agentFailureReason(event)
      if (!failure) continue
      const current = task(failure.taskId, event)
      current.status = 'failed'
      current.failureReason = failure.reason
      current.outcomeSequence ??= event.sequence
      current.lastSequence = event.sequence
    } else if (event.kind === 'model_request' && data.purpose !== 'summary') {
      const current = task(id, event)
      current.modelId = data.id || current.modelId
      current.modelKey = data.key || current.modelKey
      current.modelProvider = data.provider || current.modelProvider
      current.modelName = data.modelName
      current.providerName = data.providerName
      current.reasoningEffort = data.reasoningEffort
      models.set(turn, { id: data.id, reasoningEffort: data.reasoningEffort })
      const retry = nodes.get(`retry/${turn}`)
      if (retry?.status === 'loading') {
        retry.resultSummaryKey = 'modelRetryRequesting'
        retry.lastSequence = event.sequence
      }
    } else if (event.kind === 'model_retry' && data.modelRetry) {
      const key = `retry/${turn}`
      const previous = nodes.get(key)
      const { attempt, maxRetries, error } = data.modelRetry
      const reason = typeof error === 'string' ? error : ''
      const retryReasons = previous?.retryReasons || []
      // A waiting record says why this retry was scheduled. A terminal failure
      // describes the final request, not a replacement for that earlier reason.
      const reasons = data.status !== 'failed' && reason && Number.isSafeInteger(attempt) && attempt > 0
        && !retryReasons.some(item => item.attempt === attempt) ? [...retryReasons, { attempt, reason }] : retryReasons
      nodes.set(key, { key, sequence: previous?.sequence ?? event.sequence, lastSequence: event.sequence, kind: 'retry',
        taskId: id, turn: data.turn, title: '', body: data.status === 'failed' ? reason : '', retryReasons: reasons,
        status: data.status === 'waiting' ? 'loading' : traceStatus(data.status),
        resultSummaryKey: data.status === 'waiting' ? 'modelRetryWaiting' : data.status === 'succeeded' ? 'modelRetryRecovered'
          : previous?.status === 'streaming' ? 'modelRetryOutputInterrupted' : 'modelRetryFailed',
        resultSummaryParams: { attempt, maxRetries },
        artifactIds: [], jobIds: [], eventData: data })
      task(id, event)
    } else if (event.kind === 'tool' && data.tool) {
      const call = `${id}/${data.tool.callId || event.sequence}`
      let key = toolCalls.get(call)
      // An explicit new start is a new attempt; preserve a previous failed attempt.
      if (!key) { key = `tool/${call}`; toolCalls.set(call, key) }
      else if (data.status === 'started' && nodes.get(key)?.status !== 'loading') { key = `tool/${call}/retry/${event.sequence}`; toolCalls.set(call, key) }
      const previous = nodes.get(key)
      const links = outputLinks.get(call)
      const rawBody = data.content ?? previous?.rawBody ?? previous?.body ?? ''
      const artifactIds = new Set([...(previous?.artifactIds || []), ...(links?.artifacts || [])])
      const jobIds = new Set([...(previous?.jobIds || []), ...(links?.jobs || [])])
      const operation = toolOperationLabelKey(data.tool.name)
      let status = traceStatus(data.status)
      let delegatedTaskId: string | undefined
      try {
        const result = JSON.parse(rawBody)
        if (typeof result?.artifactId === 'string') artifactIds.add(result.artifactId)
        if (typeof result?.jobId === 'string') jobIds.add(result.jobId)
        if (operation === 'traceOpShell' && status === 'success' && (result?.signal || result?.complete === true && typeof result?.exitCode === 'number' && result.exitCode !== 0)) status = 'error'
        if (operation === 'traceOpDelegate' && status === 'success' && typeof result?.taskId === 'string') delegatedTaskId = result.taskId
        if (['traceOpAwaitAgent', 'traceOpCancelAgent'].includes(operation) && typeof result?.taskId === 'string') {
          if (status === 'success' && ['failed', 'canceled'].includes(result.status)) status = traceStatus(result.status)
        }
      } catch {
        // A compact overview may omit the outcome. Wait for the full result
        // before presenting a successfully collected child result as successful.
        if (data.tool.truncated && status === 'success' && ['traceOpAwaitAgent', 'traceOpCancelAgent'].includes(operation)) status = undefined
      }
      const node: RunTraceNode = {
        key, sequence: previous?.sequence ?? event.sequence, lastSequence: event.sequence, kind: 'tool', taskId: id, parentTaskId: data.parentTaskId,
        title: data.tool.name, toolName: data.tool.name, summary: data.tool.summary, turn: data.turn ?? previous?.turn, ...projectToolOutput(rawBody, data.tool.name),
        callId: data.tool.callId, delegatedTaskId, input: data.tool.input ?? previous?.input, outputRef: data.tool.outputRef, truncated: data.tool.truncated,
        artifactIds: [...artifactIds], jobIds: [...jobIds],
        status, eventData: data,
      }
      nodes.set(key, node)
      task(id, event)
    } else if (['model_delta', 'model_reasoning_delta'].includes(event.kind) && !data.purpose && data.turn > 0 && typeof data.content === 'string' && data.content) {
      const retry = nodes.get(`retry/${turn}`)
      if (retry?.status === 'loading' && data.content.trim()) {
        // Output has resumed, but only the request outcome confirms success.
        retry.status = 'streaming'
        retry.resultSummaryKey = 'modelRetryOutputResumed'
        retry.lastSequence = event.sequence
      }
      const reasoning = event.kind === 'model_reasoning_delta'
      const group = `${reasoning ? 'reasoning' : 'text'}/${turn}`
      const key = activeTextGroup === group ? activeTextKey : nodes.has(group) ? `${group}/${event.sequence}` : group
      activeTextGroup = group
      activeTextKey = key
      // Main answer text stays in the conversation. Reasoning and child output
      // follow the original event order within their execution process.
      if (id === 'main' && !reasoning) continue
      const previous = nodes.get(key)
      const body = (previous?.body || '') + data.content
      const node: RunTraceNode = {
        key, sequence: previous?.sequence ?? event.sequence, lastSequence: event.sequence, kind: reasoning ? 'reasoning' : 'text', title: '',
        taskId: id, parentTaskId: data.parentTaskId, turn: data.turn, body,
        truncated: previous?.truncated, status: completed.has(turn) ? 'success' : 'loading',
        modelId: models.get(turn)?.id, reasoningEffort: models.get(turn)?.reasoningEffort,
        artifactIds: [], jobIds: [], eventData: data,
      }
      nodes.set(key, node)
      task(id, event)
    } else if (event.kind === 'source' && /^https?:\/\//.test(data.content || '')) {
      const key = `source/${event.sequence}`
      nodes.set(key, { key, sequence: event.sequence, lastSequence: event.sequence, kind: 'source', taskId: id, title: '', body: data.content, status: 'success', artifactIds: [], jobIds: [], eventData: data })
      task(id, event)
    } else if (event.kind === 'run_finished') {
      finished = event
    }
  }
  const allNodes = [...nodes.values()].sort((a, b) => a.sequence - b.sequence)
  for (const task of tasks.values()) {
    const visited = new Set<string>()
    for (let ancestor: RunTraceTask | undefined = task; ancestor && !visited.has(ancestor.id); ancestor = tasks.get(ancestor.parentId || '')) {
      visited.add(ancestor.id)
      if (ancestor.join === 'detached') { task.background = true; break }
    }
  }
  for (const node of allNodes) {
    const owner = tasks.get(node.taskId)!
    if ((node.status === 'loading' || node.status === 'streaming') && ((!owner.background && (finished || !options.active)) || ['succeeded', 'failed', 'canceled', 'interrupted'].includes(owner.status))) {
      const hadOutput = node.status === 'streaming'
      node.status = owner.status === 'canceled' || finished?.data.status === 'canceled' ? 'abort' : undefined
      if (node.kind === 'retry') {
        const stopped = node.status === 'abort' || owner.status === 'interrupted' || finished?.data.status === 'interrupted'
        node.status = stopped ? 'abort' : 'error'
        node.resultSummaryKey = stopped ? 'statusInterrupted' : hadOutput ? 'modelRetryOutputInterrupted' : 'modelRetryFailed'
      }
    }
    owner.nodes.push(node)
  }
  return {
    tasks: [...tasks.values()].sort((a, b) => a.id === 'main' ? -1 : b.id === 'main' ? 1 : a.sequence - b.sequence),
    nodes: allNodes, finished,
  }
}

export function projectTraceActivity(trace: ReturnType<typeof buildRunTrace>, runId: string): RunTraceNode[] {
  const reports = new Map<string, { turn: number; parts: string[] }>()
  for (const task of trace.tasks) {
    if (task.id !== 'main' && task.outcomeSequence && task.report?.runId === runId) reports.set(task.id, { turn: task.report.turn, parts: [] })
  }
  const assignments = new Set(trace.nodes.map(node => node.delegatedTaskId))
  const rows = trace.nodes.filter(node => {
    if (node.kind !== 'text' || node.taskId === 'main') return true
    // Only the saved report is a reply. Keep the fragments for its body,
    // without showing draft prose again as execution rows.
    const report = reports.get(node.taskId)
    if (report && report.turn === node.turn) report.parts.push(node.body)
    return false
  })
  const encoder = new TextEncoder()
  for (const task of trace.tasks) {
    if (task.id === 'main') continue
    if (task.assignmentSequence && !assignments.has(task.id)) {
      rows.push({ key: `assignment/${task.id}`, sequence: task.assignmentSequence, lastSequence: task.assignmentSequence, kind: 'assignment',
        taskId: task.parentId || 'main', delegatedTaskId: task.id, title: '', body: '', status: 'success', artifactIds: [], jobIds: [], eventData: {} })
    }
    if (task.outcomeSequence) {
      const position = { sequence: task.outcomeSequence, lastSequence: task.lastSequence, taskId: task.id }
      rows.push({ ...position, key: `outcome/${task.id}`, kind: 'outcome', title: '', body: '',
        error: task.failureReason, status: traceStatus(task.status), artifactIds: [], jobIds: [], eventData: { status: task.status } })
      const report = task.report
      if (report && report.bytes > 0) {
        const body = reports.get(task.id)?.parts.join('') || ''
        // Partial history never stands in for the complete saved report.
        rows.push({ ...position, key: `report/${task.id}`, kind: 'report', title: '', body, report, createdAt: task.outcomeAt,
          reportComplete: encoder.encode(body).length === report.bytes, artifactIds: [], jobIds: [], eventData: {} })
      }
    }
  }
  return rows.sort((a, b) => a.sequence - b.sequence)
}
