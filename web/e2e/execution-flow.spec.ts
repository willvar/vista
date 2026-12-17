import { settleLayout } from './layout-ready'
import { installMockStateStream } from './state-stream-fixture'
import { closeSettings, openAboutAdvanced, saveAboutAdvanced, openSettingsSection } from './settings-navigation'
import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Artifact, ImageRef, Job, Message, ModelResultView, RunOverview, Session, StreamEvent } from '@vista/client'
import { coreSnapshot } from './conversation-fixture'
import { scrollConversationTo, scrollToConversationEntry, scrollToMessage } from './conversation-scroll'
import { buildRunTrace, projectTraceActivity } from '../src/state/runTrace'
import { controlAssets, startFrontend, startSourceFrontend } from './frontend-server'
const replaySources = new WeakMap<Page, StreamEvent[]>()

// Chromium's Unix socket needs a short profile path, including in nested worktrees.
const browserRuntime = process.env.VISTA_BROWSER_TMPDIR || resolve(import.meta.dirname, '../../.vista/b')
mkdirSync(browserRuntime, { recursive: true })
process.env.TMPDIR = browserRuntime
const streamHandlers = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>()

async function executionFrontend(use: (origin: string) => Promise<void>, source = false) {
  let origin = ''
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const handler = streamHandlers.get(origin)
    if (!handler || !/^\/api\/sessions\/[^/]+\/events\?/.test(request.url || '')) return false
    handler(request, response)
    return true
  }
  const server = source ? await startSourceFrontend(handle) : await startFrontend({ handle })
  origin = server.origin
  try { await use(origin) } finally { streamHandlers.delete(origin); await server.close() }
}
const test = base.extend<{}, { mockOrigin: string }>({
  mockOrigin: [async ({}, use) => executionFrontend(use), { scope: 'worker' }],
})
const sourceTest = test.extend<{}, { mockOrigin: string }>({
  mockOrigin: [async ({}, use) => executionFrontend(use, true), { scope: 'worker' }],
})
const scrollTest = base.extend<{}, { mockOrigin: string }>({
  mockOrigin: [async ({}, use) => {
    const server = await startFrontend({ directory: controlAssets })
    try { await use(server.origin) } finally { await server.close() }
  }, { scope: 'worker' }],
})

type ChecklistItem = { text: string; status: 'pending'|'in_progress'|'done'|'blocked' }
const initialChecklist: ChecklistItem[] = [
  { text: 'Check message composer', status: 'done' },
  { text: 'Analyze duplicate images', status: 'in_progress' },
  { text: 'Check mobile navigation', status: 'in_progress' },
]

function deterministicEvents(longMain = false): StreamEvent[] {
  const events: StreamEvent[] = []
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId: 'run-replay', ...data } })
  }
  add('message', { id: 'replay-user', role: 'user', sequence: 1, content: 'Review the message composer, duplicate image rendering, and mobile navigation.', createdAt: '2026-01-01T12:00:00Z' })
  const titles = ['Check message composer', 'Analyze duplicate images', 'Check mobile navigation', 'Verify findings', 'Check message composer']
  for (let i = 1; i <= 5; i++) add('agent_task', { taskId: `task-${i}`, parentTaskId: i === 3 ? 'task-2' : 'main', task: { id: `task-${i}`, parentId: i === 3 ? 'task-2' : 'main', title: titles[i - 1], status: 'started' } })
  for (let turn = 1; turn <= 197; turn++) {
    const taskId = turn < 80 ? 'task-1' : turn < 150 ? 'task-2' : turn < 165 ? 'task-4' : turn < 180 ? 'task-5' : 'main'
    add('model_request', { turn, taskId, depth: taskId === 'main' ? 0 : 1, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra', reasoningEffort: 'high' })
    add('model_delta', { turn, taskId, depth: taskId === 'main' ? 0 : 1, content: 'Findings from source inspection. ' })
    if (turn < 197) add('model_result', { turn, taskId, depth: taskId === 'main' ? 0 : 1, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls', reasoningEffort: 'high' } })
  }
  const failedTools: object[] = []
  let artifactNumber = 0
  for (let call = 1; call <= 410; call++) {
    const taskId = call === 20 || call === 21 ? 'main' : call === 49 ? 'task-2' : call < 80 ? 'task-1' : call < 160 ? 'task-2' : call < (longMain ? 200 : 240) ? 'task-4' : call < (longMain ? 210 : 320) ? 'task-5' : 'main'
    const failed = call === 20 || call === 21 || call === 49
    const outputRef = longMain && call === 310 ? { artifactId: 'middle-output', bytes: 12000 } : artifactNumber < 297 && !failed ? { artifactId: `output-${++artifactNumber}`, bytes: 12000 } : undefined
    const tool = { callId: `call-${call}`, name: failed ? 'delegate' : 'shell', summary: 'Inspect source implementation', ...(outputRef ? { outputRef } : {}) }
    add('tool', { status: 'started', taskId, parentTaskId: taskId === 'main' ? '' : 'main', tool, content: '' })
    if (failed) {
      failedTools.push({ status: 'failed', taskId, parentTaskId: taskId === 'main' ? '' : 'main', tool, content: JSON.stringify({ error: 'Subtask report delivery failed' }) })
      continue
    }
    if (outputRef) {
      add('artifact', { id: outputRef.artifactId, status: 'started', bytes: 0, complete: false })
      add('artifact', { id: outputRef.artifactId, status: 'succeeded', bytes: 12000, complete: true })
    }
    add('tool', { status: 'succeeded', taskId, parentTaskId: taskId === 'main' ? '' : 'main', tool, content: JSON.stringify({ preview: 'Source inspection output' }) })
  }
  for (let i = 1; i <= 5; i++) add('agent_task', { taskId: `task-${i}`, parentTaskId: i === 3 ? 'task-2' : 'main', task: { id: `task-${i}`, parentId: i === 3 ? 'task-2' : 'main', title: titles[i - 1], status: i <= 3 ? 'failed' : 'succeeded', ...(i >= 4 ? { report: { runId: 'run-replay', turn: 1000 + i, bytes: 12000 } } : {}) } })
  add('checklist', { items: initialChecklist })
  failedTools.forEach(tool => add('tool', tool))
  add('model_delta', { turn: 197, taskId: 'main', depth: 0, content: 'Findings from source inspection. ' })
  return events
}

function replayEvents(): StreamEvent[] {
  const path = process.env.VISTA_REPLAY_FILE
  if (path && !path.startsWith('/')) throw new Error('VISTA_REPLAY_FILE must be an absolute path')
  return path ? JSON.parse(readFileSync(path, 'utf8')) : deterministicEvents()
}

function hydrationEvents(): StreamEvent[] {
  const events: StreamEvent[] = []
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId: 'run-hydration', taskId: 'main', ...data } })
  }
  add('message', { id: 'hydration-user', role: 'user', sequence: 1, content: 'Read the synthetic source file and search its title function.', createdAt: '2026-01-01T12:00:00Z' })
  add('model_request', { turn: 1, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
  const file = Array.from({ length: 45 }, (_, index) => `Line ${index + 1}: synthetic source inspection content.`).join('\n') + '\nHydrated file ending.'
  const read = { callId: 'read-source', name: 'read_file', summary: 'src/title.ts' }
  add('tool', { turn: 1, status: 'started', tool: read, content: '' })
  add('tool', { turn: 1, status: 'succeeded', tool: read, content: JSON.stringify({ content: file }) })
  const search = { callId: 'search-title', name: 'search_files', summary: 'title in synthetic source' }
  add('tool', { turn: 1, status: 'started', tool: search, content: '' })
  add('tool', { turn: 1, status: 'succeeded', tool: search, content: JSON.stringify({ matches: [
    { path: 'src/title.ts', line: 12, text: 'export function makeTitle() { return "Synthetic title" }' + ' '.repeat(550) },
    { path: 'src/title.test.ts', line: 24, text: 'expect(makeTitle()).toBe("Synthetic title")' },
  ], filesScanned: 7, truncated: false }) })
  add('model_result', { turn: 1, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls', durationMs: 1000, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, reasoningTokens: 3 } } })
  add('model_request', { turn: 2, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
  add('model_reasoning_delta', { turn: 2, content: 'The source and search matches support the same finding.' })
  add('model_result', { turn: 2, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls', durationMs: 1000, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, reasoningTokens: 3 } } })
  add('model_request', { turn: 3, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
  // The first bounded event page excludes both tool results. Their overview bodies
  // are truncated, so expanding them must read the original event by sequence.
  for (let index = 0; index < 140; index++) add('model_delta', { turn: 3, content: `Synthetic finding ${index + 1}.\n\n` })
  return events
}

function agentIdentityEvents(): StreamEvent[] {
  const events: StreamEvent[] = []
  const runId = 'run-agent-identities'
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId, ...data } })
  }
  add('message', { id: 'identities-user', role: 'user', sequence: 1, content: 'Inspect the source with delegated agents.', createdAt: '2026-01-01T12:00:00Z' })
  add('agent_task', { taskId: 'main', task: { id: 'main', title: 'Main task', status: 'started' } })
  const instructions = [
    'Inspect the shared source folder and confirm the behavior of the session history controls.',
    'Read the synthetic source carefully, compare the rendered session identities, and explain the relevant finding with its supporting evidence.',
    'Keep the child session assignment complete, including this third line and every detail after the old 300-byte boundary.',
    'Report the result independently so that the parent and sibling sessions retain their own findings and expansion state.',
    '完整委派说明结束。',
  ].join('\n')
  for (const [id, parentId] of [['child-a', 'main'], ['child-b', 'main'], ['grandchild-a', 'child-a']]) {
    add('agent_task', { taskId: id, parentTaskId: parentId, task: { id, parentId, title: instructions, status: 'started' } })
  }
  for (const [index, taskId] of ['main', 'child-a', 'child-b', 'grandchild-a'].entries()) {
    const parentTaskId = taskId === 'main' ? undefined : taskId === 'grandchild-a' ? 'child-a' : 'main'
    const turn = index + 1
    const depth = taskId === 'main' ? 0 : taskId === 'grandchild-a' ? 2 : 1
    add('model_request', { turn, taskId, depth, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
    const tool = { callId: `read-${taskId}`, name: 'read_file', summary: `src/${taskId}.ts` }
    add('tool', { turn, taskId, parentTaskId, status: 'started', tool, content: '' })
    add('tool', { turn, taskId, parentTaskId, status: taskId === 'grandchild-a' ? 'failed' : 'succeeded', tool, content: JSON.stringify(taskId === 'grandchild-a' ? { error: `Independent result from ${taskId}.` } : { content: `Independent result from ${taskId}.` }) })
    add('model_result', { turn, taskId, depth, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls' } })
  }
  return events
}

function independentWindowEvents(): StreamEvent[] {
  const events: StreamEvent[] = []
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId: 'run-independent-windows', ...data } })
  }
  add('message', { id: 'independent-windows-user', role: 'user', sequence: 1, content: 'Inspect synthetic source with independent delegated agents.', createdAt: '2026-01-01T12:00:00Z' })
  for (const taskId of ['main', 'child-a', 'child-b', 'grandchild-a']) {
    const parentId = taskId === 'main' ? undefined : taskId === 'grandchild-a' ? 'child-a' : 'main'
    add('agent_task', { taskId, parentTaskId: parentId, task: { id: taskId, parentId, title: `Inspect the ${taskId} source area.`, status: 'started' } })
  }
  for (const [index, taskId] of ['main', 'child-a', 'child-b', 'grandchild-a'].entries()) {
    const turn = index + 1
    const parentTaskId = taskId === 'main' ? undefined : taskId === 'grandchild-a' ? 'child-a' : 'main'
    const depth = taskId === 'main' ? 0 : taskId === 'grandchild-a' ? 2 : 1
    add('model_request', { taskId, parentTaskId, depth, turn, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
    for (let step = 1; step <= 6; step++) {
      const tool = { callId: `${taskId}-${step}`, name: 'read_file', summary: `src/${taskId}/step-${step}.ts` }
      add('tool', { taskId, parentTaskId, depth, turn, status: 'started', tool, content: '' })
      add('tool', { taskId, parentTaskId, depth, turn, status: 'succeeded', tool, content: JSON.stringify({ content: `Body from ${taskId} step ${step}.` }) })
    }
    add('model_result', { taskId, parentTaskId, depth, turn, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls' } })
  }
  return events
}

function cleanToolOutputEvents() {
  const events: StreamEvent[] = []
  const runId = 'run-clean-tool-output'
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId, taskId: 'main', ...data } })
  }
  add('message', { id: 'clean-output-user', role: 'user', sequence: 1, content: 'Inspect synthetic source and report the results.', createdAt: '2026-01-01T12:00:00Z' })
  add('model_request', { turn: 1, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
  const full = fullOutputText('Successful shell')
  const error = 'shell stopped: context deadline exceeded; partial output at synthetic-output.log (11 bytes)'
  const searchFull = JSON.stringify({ matches: [{ path: 'src/example.ts', line: 2, text: 'export const synthetic = true;\n' + 'Search output preserved.\n'.repeat(100) }], filesScanned: 3, truncated: false })
  for (const [callId, artifactId, content, status] of [
    ['shell-full', 'artifact-full', JSON.stringify({ preview: full.slice(0, 1024) }), 'succeeded'],
    ['shell-error', 'artifact-error', JSON.stringify({ error }), 'failed'],
  ]) {
    const tool = { callId, name: 'shell', summary: '/synthetic/source', input: { command: callId === 'shell-full' ? 'cat src/example.ts' : 'inspect synthetic-source', directory: '/synthetic/source', timeoutSeconds: 30 }, outputRef: { artifactId, bytes: callId === 'shell-full' ? Buffer.byteLength(full) : 11 } }
    add('tool', { turn: 1, status: 'started', tool, content: '' })
    add('artifact', { id: artifactId, callId, status, bytes: tool.outputRef.bytes, complete: status === 'succeeded', ...(status === 'failed' ? { error } : {}) })
    add('tool', { turn: 1, status, tool, content })
  }
  const results = [
    ['source-read', 'read_file', 'src/example.ts', { content: 'Source read once.\nexport const synthetic = true;' }],
    ['source-search', 'search_files', 'synthetic', { preview: 'Structured search preview replaced by its full result.' }],
    ['empty-skills', 'list_skills', '/synthetic/source', []],
    ['checklist-updated', 'update_checklist', 'Update findings', { items: [{ text: 'Inspect source', status: 'done' }] }],
    ['delegate-started', 'delegate', 'Check the synthetic source', { taskId: 'synthetic-child', status: 'running' }],
  ] as const
  for (const [callId, name, summary, result] of results) {
    const tool = { callId, name, summary, ...(callId === 'source-search' ? { outputRef: { artifactId: 'artifact-search', bytes: Buffer.byteLength(searchFull) } } : {}) }
    add('tool', { turn: 1, status: 'started', tool, content: '' })
    if (callId === 'source-search') add('artifact', { id: 'artifact-search', callId, status: 'succeeded', bytes: Buffer.byteLength(searchFull), complete: true })
    add('tool', { turn: 1, status: 'succeeded', tool, content: JSON.stringify(result) })
  }
  add('model_result', { turn: 1, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls' } })
  return { events, full, error, searchFull }
}

function compactToolEvent(event: StreamEvent): StreamEvent {
  if (event.kind !== 'tool') return event
  const bytes = Buffer.from(event.data.content || '')
  return bytes.length > 512 ? {
    ...event, data: { ...event.data, content: bytes.subarray(0, 512).toString('utf8'), tool: { ...event.data.tool, truncated: true } },
  } : event
}

function overviewOf(events: StreamEvent[]): RunOverview {
  const tools = new Map<string, StreamEvent>()
  const retained: StreamEvent[] = []
  const reasoning = new Set<string>()
  let checklist: StreamEvent | undefined
  for (const event of events) {
    if (event.kind === 'tool') {
      tools.set(event.data.tool.callId || String(event.sequence), compactToolEvent(event))
    }
    else if (event.kind === 'model_reasoning_delta' && !event.data.purpose && event.data.turn > 0 && event.data.content) {
      const key = `${event.data.taskId || 'main'}/${event.data.turn}`
      if (!reasoning.has(key)) retained.push(event)
      reasoning.add(key)
    }
    else if (event.kind === 'checklist') checklist = event
    else if (event.kind === 'run_finished') retained.push({ ...event, data: { runId: event.data.runId, status: event.data.status,
      ...(event.data.emptyReply === true ? { emptyReply: true } : {}) } })
    else if (['agent_task', 'model_request', 'model_retry', 'source', 'context_notice'].includes(event.kind)
      || event.kind === 'runtime_event' && event.data.kind === 'agent' && event.data.status === 'failed' && !event.data.modelOnly) retained.push(event)
  }
  const finish = [...events].reverse().find(event => event.kind === 'run_finished')
  return {
    modelCalls: events.filter(event => event.kind === 'model_request' && event.data.purpose !== 'summary').length,
    firstSequence: events[0]?.sequence ?? 0,
    throughSequence: events.at(-1)?.sequence ?? 0,
    startedAt: events[0]?.createdAt ?? '',
    ...(finish ? { finishedAt: finish.createdAt } : {}),
    lastActivityAt: events.at(-1)?.createdAt,
    events: [...retained, ...tools.values(), ...(checklist ? [checklist] : [])].sort((a, b) => a.sequence - b.sequence),
  }
}

function fullOutputText(label: string) {
  const paragraph = 'Synthetic full output preserves 中文、café、🙂 and each markdown section in its original order.\n\n'
  const text = `# ${label}\n\n## Opening section\n\nOpening marker — 中文 🙂.\n\n${paragraph.repeat(60)}## Middle section\n\nMiddle marker — café.\n\n${paragraph.repeat(60)}## Final section\n\n${label} ending — 完整输出 ✅.\n`
  expect(Buffer.byteLength(text)).toBeGreaterThan(12 * 1024)
  return text
}

type MockOptions = { compactSnapshot?: boolean; openingRuns?: { runId: string; events: StreamEvent[] }[]; imageContents?: Record<string, Buffer>; attachmentRefs?: Record<string, ImageRef[]>; messages?: Message[]; jobs?: Job[]; outputContents?: Record<string, string>; outputFailures?: Record<string, number>; outputDelayMs?: number; outputGates?: Record<string, Promise<void>>; historyDelayMs?: number; indexDelayMs?: number; holdDetails?: Promise<void>; holdEarlierPages?: Promise<void> }
async function mockExecution(page: Page, origin: string, source = replayEvents(), options: MockOptions = {}) {
  const events = source
  replaySources.set(page, events)
  const runId = events[0].data.runId as string
  const session: Session = { id: 'execution-session', title: 'Source inspection replay', modelKey: 'replay-model', manualModelKey: 'replay-model', manualReasoningEffort: 'high', open: true, running: true, executing: true, inputQueuePaused: false, createdAt: events[0].createdAt! }
  if (events.some(event => event.kind === 'run_finished')) session.executing = false
  const messages: Message[] = options.messages || [events.find(event => event.kind === 'message')!.data]
  const artifactMap = new Map<string, Artifact>()
  events.filter(event => event.kind === 'artifact').forEach(event => artifactMap.set(event.data.id, event.data))
  const artifacts = [...artifactMap.values()]
  const jobs: Job[] = options.jobs || []
  const outputContents = new Map(Object.entries(options.outputContents || {}))
  const outputFailures = new Map(Object.entries(options.outputFailures || {}))
  const outputGates = new Map(Object.entries(options.outputGates || {}))
  function holdOutput(path: string) {
    let release!: () => void
    outputGates.set(path, new Promise<void>(resolve => { release = resolve }))
    return () => { outputGates.delete(path); release() }
  }
  const historyPages: string[] = []
  const outputReads: string[] = []
  const mainOutputReads: string[] = []
  const nodeReads: number[] = []
  const turnReads: string[] = []
  const overviewReads: string[] = []
  const imageReads: string[] = []
  const unexpected: string[] = []
  let sseRequests = 0
  const deliveries = new Set<(checkpoint?: boolean) => void>()
  const checkpoint = () => {
    const { session: current, throughSequence } = coreSnapshot(session, messages, events)
    const latestRun = [...messages].reverse().find(message => message.role === 'user' && !message.contextSummary)?.runId
    const finished = [...events].reverse().find(event => event.kind === 'run_finished' && event.data.runId === latestRun)
    current.latestRunStatus = current.executing ? 'running' : finished?.data.status || ''
    return { session: current, throughSequence }
  }
  const displayMessages = () => [...messages].sort((a,b)=>a.sequence-b.sequence)
  // Keep the mock transport open, just like the runtime. A finite fulfilled
  // response would continually exercise recovery during unrelated layout tests.
  streamHandlers.set(origin, (request, response) => {
    let after = Number(new URL(request.url!, origin).searchParams.get('after'))
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    const deliver = (sync = false) => {
      for (const event of events) if (event.sequence > after) {
        response.write(`id: ${event.sequence}\nevent: record\ndata: ${JSON.stringify({ ...event, afterSequence: after })}\n\n`)
        after = event.sequence
      }
      if (sync) response.write(`event: sync\ndata: ${JSON.stringify(checkpoint())}\n\n`)
    }
    deliveries.add(deliver)
    const timer = setInterval(() => deliver(true), 15_000)
    response.on('close', () => { clearInterval(timer); deliveries.delete(deliver) })
    deliver(true)
  })
  const append = (kind: string, data: object) => {
    const event: StreamEvent = { sequence: events.at(-1)!.sequence + 1, kind, createdAt: new Date().toISOString(), data: { runId, ...data } }
    events.push(event)
    if (kind === 'job' || kind === 'artifact') {
      const target = kind === 'job' ? jobs : artifacts
      const item = event.data as Job | Artifact
      const index = target.findIndex(value => value.id === item.id)
      if (index < 0) target.push(item as Job & Artifact)
      else target[index] = item as Job & Artifact
    }
    if (kind === 'job_output') {
      const growth = event.data as { id: string; bytes: number }
      const job = jobs.find(item => item.id === growth.id)
      if (job) job.bytes = Math.max(job.bytes, growth.bytes)
    }
    for (const deliver of deliveries) deliver(kind === 'run_finished')
    return event
  }
  await installMockStateStream(page)
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.slice(4)
    const reply = (json: unknown) => route.fulfill({ json })
    if (request.method() === 'POST' && path === '/activity') return route.fulfill({ status: 204 })
    if (request.method() === 'POST' && path === `/sessions/${session.id}/read`) {
      session.readSequence = Math.max(session.readSequence || 0, request.postDataJSON().sequence)
      return reply({ readSequence: session.readSequence })
    }
    if (request.method() === 'POST' && path.match(/\/jobs\/[^/]+\/stop$/)) {
      const job = jobs.find(item => path.includes(`/jobs/${item.id}/`))
      if (!job) return route.fulfill({ status: 404 })
      append('job', { ...job, status: 'interrupted', complete: false, terminationReason: 'stopped', signal: 'SIGKILL', finishedAt: new Date().toISOString() })
      return route.fulfill({ status: 202 })
    }
    if (request.method() !== 'GET') {
      unexpected.push(`${request.method()} ${path}`)
      return route.fulfill({ status: 500, body: 'Replay fixture forbids mutations and model requests' })
    }
    if (path === '/workspaces/default') return reply({ id: 'default', name: '' })
    if (options.attachmentRefs?.[path]) return reply(options.attachmentRefs[path])
    if (options.imageContents?.[path]) { imageReads.push(path); return route.fulfill({ contentType: 'image/png', body: options.imageContents[path] }) }
    if (path === `/sessions/${session.id}/checkpoint`) return reply(checkpoint())
    if (path === `/sessions/${session.id}/branches`) return reply([{ id: session.id, rootId: session.id, createdAt: session.createdAt, open: session.open }])
    if (path === `/drafts/${session.id}`) return reply({ revision: 0, text: '', images: [] })
    if (path === '/preferences') return reply({ userId: 'replay-user', manualModelKey: 'replay-model', reasoningByModelId: { 'gpt-6-astra': 'high' } })
    if (path === '/agent-settings') return reply({ instructions: '', instructionsPath: '/home/test/.config/vista/AGENTS.md', instructionsSha256: 'missing', automaticTitles: true, delegationDepth: 1, maxDelegationDepth: 8 })
    if (path === '/server-config') return reply({
      version: 'replay:1', revision: 'a'.repeat(64), config: { port: 5186 }, runningPort: 5186, source: 'default',
      schema: { type: 'object', additionalProperties: false, required: ['port'], properties: { port: { type: 'integer', minimum: 1, maximum: 65535 } } },
    })
    if (path === '/model-catalog') return reply({ revision: 'a'.repeat(40), modelCount: 1, providerCount: 1 })
    if (path === '/user-agent') return reply({ preset: 'vista', custom: '', value: 'Vista/test', presets: [{ id: 'vista', name: 'Vista', value: 'Vista/test' }], maxLength: 512 })
    if (path === '/models') return reply({ default: 'replay-model', models: [{ key: 'replay-model', name: 'Replay', provider: 'openai-chat', id: 'gpt-6-astra', recognized: true, tools: true, reasoningOptions: ['high'] }] })
    if (path === '/status') return reply({ state: 'running', capacity: { config: { budgetMiB: 2048, workerMiB: 1024, concurrentRuns: 4, backgroundJobsPerSession: 4 }, residentBytes: 4000000 }, sessions: { total: 1, open: 1, closed: 0, running: session.executing ? 1 : 0, workers: 1 }, workerMetrics: [{ sessionId: session.id, pid: 1, memory: { heapBytes: 1000000, rssBytes: 4000000, sampledAt: session.createdAt } }] })
    if (path === '/sessions') {
      if (!url.searchParams.has('page')) return reply([session])
      const items = url.searchParams.get('open') === 'false' ? [] : [session]
      return reply({ items, page: 1, pageSize: Number(url.searchParams.get('pageSize') || 10), total: items.length, version: 'replay' })
    }
    if (path.endsWith('/snapshot')) {
      historyPages.push('') // The initial recent page is now loaded with the core snapshot.
      const recent = events.slice(-100)
      const root = [...events].reverse().find(event => !event.data.depth && ['model_request', 'model_delta', 'model_reasoning_delta', 'model_result', 'tool', 'run_finished'].includes(event.kind))
      if (root && root.sequence < (recent[0]?.sequence || Infinity)) recent.unshift(root)
      const latestRun = [...messages].reverse().find(message => message.role === 'user' && !message.contextSummary)?.runId
      const checklist = [...events].reverse().find(event => event.kind === 'checklist' && event.data.runId === latestRun && !event.data.depth && (!event.data.taskId || event.data.taskId === 'main'))
      if (checklist && !recent.some(event => event.sequence === checklist.sequence)) recent.push(checklist)
      recent.sort((a, b) => a.sequence - b.sequence)
      const runtimeStart = [...events].reverse().find(event => event.kind === 'run_started')
      return reply({ ...checkpoint(), ...(url.searchParams.get('opening') === '1' ? { openingRuns: options.openingRuns } : {}), ...(runtimeStart ? { currentRun: { id: runtimeStart.data.runId, startedAt: runtimeStart.createdAt } } : {}), messages: displayMessages(), events: options.compactSnapshot ? recent.map(compactToolEvent) : recent, queuedInputs: [], hasOlder: false, hasOlderEvents: events.length >= 100 })
    }
    if (path.endsWith('/messages')) return reply(displayMessages())
    if (path.endsWith('/artifacts')) return reply(artifacts.slice(-200))
    if (path.endsWith('/jobs')) return reply(jobs)
    if (path.match(/\/jobs\/[^/]+$/)) {
      const job = jobs.find(item => path.endsWith(`/jobs/${item.id}`))
      return job ? reply(job) : route.fulfill({ status: 404 })
    }
    if (path.endsWith('/inputs')) return reply([])
    if (path.endsWith('/context')) return reply(null)
    if (path.endsWith('/context-usage')) return reply({ tokens: 1200, sequence: 0 })
    if (path.endsWith('/overview')) {
      if (options.historyDelayMs) await new Promise(done => setTimeout(done, options.historyDelayMs))
      overviewReads.push(path)
      if (options.holdDetails) await options.holdDetails
      const requestedRun = path.split('/runs/')[1]?.split('/')[0]
      const after = Number(url.searchParams.get('after'))
      const through = Number(url.searchParams.get('through'))
      return reply(overviewOf(events.filter(event => event.data.runId === requestedRun && event.sequence > after && (!through || event.sequence <= through))))
    }
    if (path.endsWith('/main-outputs')) {
      if (options.holdDetails) await options.holdDetails
      if (options.indexDelayMs) await new Promise(done => setTimeout(done, options.indexDelayMs))
      const requestedRun = path.split('/runs/')[1]?.split('/')[0]
      const outputs = new Map<string, { runId: string; taskId: string; turn: number; sequence: number; lastSequence: number; createdAt: string; bytes: number; complete: boolean }>()
      for (const event of events) {
        if (event.data.runId !== requestedRun || event.kind !== 'model_delta' || event.data.depth || event.data.taskId && event.data.taskId !== 'main' || !event.data.content) continue
        const key = String(event.data.turn)
        const output = outputs.get(key) || { runId, taskId: 'main', turn: event.data.turn, sequence: event.sequence, lastSequence: event.sequence, createdAt: event.createdAt || '', bytes: 0,
          complete: events.some(item => item.kind === 'run_finished' || item.kind === 'model_result' && !item.data.depth && item.data.turn === event.data.turn) }
        output.bytes += Buffer.byteLength(event.data.content)
        output.lastSequence = event.sequence
        outputs.set(key, output)
      }
      const before = Number(url.searchParams.get('before'))
      return reply([...outputs.values()].filter(output => !before || output.sequence < before).slice(-100))
    }
    if (path.endsWith('/event-page')) {
      if (!url.searchParams.has('after')) {
        historyPages.push(url.search)
        if (historyPages.length > 2 && options.holdEarlierPages) await options.holdEarlierPages
      }
      const before = Number(url.searchParams.get('before'))
      const after = Number(url.searchParams.get('after'))
      const through = Number(url.searchParams.get('through'))
      const page = before ? events.filter(event => event.sequence < before).slice(-100) : url.searchParams.has('after') ? events.filter(event => event.sequence > after && (!through || event.sequence <= through)).slice(0, 100) : events.slice(-100)
      return reply(url.searchParams.get('compact') === '1' ? page.map(compactToolEvent) : page)
    }
    const exactEvent = path.match(/\/runs\/[^/]+\/events\/(\d+)$/)
    if (exactEvent) {
      const sequence = Number(exactEvent[1])
      nodeReads.push(sequence)
      const event = events.find(item => item.sequence === sequence && item.data.runId === runId)
      return event ? reply(event) : route.fulfill({ status: 404, body: 'Missing replay event' })
    }
    const turnEvents = path.match(/\/runs\/[^/]+\/turns\/(\d+)\/events$/)
    if (turnEvents) {
      turnReads.push(path + url.search)
      const turn = Number(turnEvents[1])
      const before = Number(url.searchParams.get('before'))
      const page = events.filter(event => event.data.runId === runId && event.data.turn === turn && (!before || event.sequence < before)).slice(-100)
      return reply(url.searchParams.get('compact') === '1' ? page.map(compactToolEvent) : page)
    }
    if (path.endsWith('/events')) {
      sseRequests++
      return route.continue()
    }
    if (path.endsWith('/output') || path.endsWith('/model-output')) {
      const mainDeltas = events.filter(event => event.kind === 'model_delta' && !event.data.depth && (!event.data.taskId || event.data.taskId === 'main') && event.data.turn === Number(url.searchParams.get('turn')))
      const progressRead = mainDeltas.length > 0 && !messages.some(message => message.role === 'assistant' && message.outputTurn === Number(url.searchParams.get('turn')))
      ;(progressRead ? mainOutputReads : outputReads).push(path + url.search)
      const artifactPage = path.includes('/artifacts/')
      const ranged = artifactPage || path.includes('/jobs/') && url.searchParams.has('limit')
      if (artifactPage && (url.searchParams.has('full') || !url.searchParams.has('offset') || url.searchParams.get('limit') !== '65536')) {
        unexpected.push(`Unbounded artifact read ${path}${url.search}`)
        return route.fulfill({ status: 400, body: 'Expected one bounded artifact page' })
      }
      if (!ranged && (url.searchParams.get('full') !== '1' || url.searchParams.has('offset'))) {
        unexpected.push(`Paged output ${path}${url.search}`)
        return route.fulfill({ status: 400, body: 'Full output snapshots require full=1 and no offset' })
      }
      const turn = Number(url.searchParams.get('turn'))
      const artifact = artifacts.find(item => path.includes(`/artifacts/${item.id}/`))
      const job = jobs.find(item => path.includes(`/jobs/${item.id}/`))
      const key = path + (turn ? `?turn=${turn}` : '')
      const remainingFailures = outputFailures.get(key) || 0
      await outputGates.get(key)
      if (options.outputDelayMs) await new Promise(done => setTimeout(done, options.outputDelayMs))
      if (remainingFailures) {
        outputFailures.set(key, remainingFailures - 1)
        return route.fulfill({ status: 503, body: 'Synthetic output unavailable' })
      }
      const content = outputContents.get(key) || (mainDeltas.length ? mainDeltas.map(event => event.data.content).join('') : fullOutputText(turn ? `Child report ${turn}` : `Tool output ${artifact?.id || job?.id}`))
      const total = Buffer.byteLength(content)
      if (ranged) {
        const offset = Number(url.searchParams.get('offset'))
        const limit = Number(url.searchParams.get('limit'))
        const data = Buffer.from(content)
        let start = Math.min(offset, total), end = Math.min(offset + limit, total)
        while (start < total && (data[start] & 0xc0) === 0x80) start++
        while (end < total && (data[end] & 0xc0) === 0x80) end++
        return reply({ content: data.subarray(start, end).toString(), offset: start, nextOffset: end, availableBytes: total, complete: artifact?.complete ?? !['starting', 'running'].includes(job?.status || '') })
      }
      return reply({ content, offset: 0, nextOffset: total, availableBytes: total, lastSequence: mainDeltas.at(-1)?.sequence || events.at(-1)!.sequence, complete: job?.complete ?? true })
    }
    unexpected.push(`${request.method()} ${path}`)
    return route.fulfill({ status: 404, body: 'Unknown replay API' })
  })
  await page.goto(`${origin}/sessions/${session.id}`)
  await expect(page.locator('.sender-card textarea')).toBeVisible()
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  return { events, runId, session, messages, artifacts, jobs, outputContents, outputFailures, holdOutput, historyPages, outputReads, mainOutputReads, nodeReads, turnReads, overviewReads, imageReads, unexpected, append, get sseRequests() { return sseRequests } }
}

function stepNode(title: Locator) { return title.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," ui-thought-chain-node ")][1]') }

test('runtime continuation keeps full streamed text through model completion and reload @responsive', async ({ page, mockOrigin }) => {
  const runId = 'runtime-no-user'
  const source: StreamEvent[] = [{ sequence: 1, kind: 'run_started', createdAt: '2026-01-01T12:00:00Z', data: { runId, runtime: true } }]
  source.push({ sequence: 2, kind: 'model_request', createdAt: source[0].createdAt, data: { runId, turn: 1, provider: 'openai-chat', id: 'gpt-6-astra' } })
  for (let index = 0; index < 130; index++) source.push({ sequence: index + 3, kind: 'model_delta', createdAt: source[0].createdAt, data: { runId, turn: 1, content: `Finding-${index}. ` } })
  const fixture = await mockExecution(page, mockOrigin, source, { messages: [] })
  await expect(page.locator('.messages')).toContainText('Finding-0.')
  await expect(page.locator('.messages')).toContainText('Finding-129.')
  fixture.append('model_result', { turn: 1, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'stop' } })
  await expect(page.locator('.messages')).toContainText('Finding-0.')
  await expect(page.locator('.message-row.user')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.messages')).toContainText('Finding-0.')
  await expect(page.locator('.messages')).toContainText('Finding-129.')
  await expect(page.locator('.message-row.user')).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

for (const answered of [false, true]) test(`runtime continuation shows live execution ${answered ? 'after' : 'before'} its first reply @responsive`, async ({ page, context, mockOrigin }) => {
  const runId = 'runtime-live-trace', createdAt = '2026-01-01T12:00:00Z'
  const modelResult = (inputTokens: number, outputTokens: number) => ({ provider: 'openai-chat', id: 'gpt-6-astra',
    finishReason: 'stop', usage: { inputTokens, outputTokens, cacheReadTokens: 0, reasoningTokens: 0 } })
  const events: StreamEvent[] = [{ sequence: 1, kind: 'run_started', createdAt, data: { runId, runtime: true } }]
  const messages: Message[] = []
  if (answered) {
    events.push({ sequence: 2, kind: 'model_reasoning_delta', createdAt, data: { runId, turn: 1, content: 'First phase completed.' } })
    const result = modelResult(30, 10)
    events.push({ sequence: 3, kind: 'model_result', createdAt, data: { runId, turn: 1, modelResult: result } })
    const first: Message = { id: 'first-reply', runId, role: 'assistant', sequence: 4, content: 'First reply.', createdAt,
      modelResults: [{ sequence: 3, runId, turn: 1, depth: 0, ...result }] }
    events.push({ sequence: first.sequence, kind: 'message', createdAt, data: first })
    messages.push(first)
  }
  const turn = answered ? 2 : 1
  const fixture = await mockExecution(page, mockOrigin, events, { messages })
  await expect.poll(() => fixture.sseRequests).toBe(1)

  fixture.append('model_request', { turn, provider: 'openai-chat', id: 'gpt-6-astra' })
  fixture.append('model_reasoning_delta', { turn, content: 'Checking the remaining work.' })
  const reasoning = page.locator('.trace-reasoning').filter({ hasText: 'Checking the remaining work.' })
  await expect(reasoning).toBeVisible()
  const first = page.locator('.message-row.assistant').filter({ hasText: 'First reply.' })
  if (answered) {
    await expect(first).toHaveCount(1)
    await expect(first.locator('.reply-footer')).toHaveCount(0)
  }
  // Live progress is readable before the viewport requests compact detail pages.
  await expect.poll(() => fixture.overviewReads.length).toBe(answered ? 2 : 1)
  const overviews = [...fixture.overviewReads]
  const call = { callId: 'continue-read', name: 'read_file', summary: '/fixture/check.txt' }
  fixture.append('tool', { turn, status: 'started', tool: call })
  fixture.append('tool', { turn, status: 'succeeded', tool: call, content: JSON.stringify({ content: 'Checked data.' }) })
  const tool = page.locator('.trace-input-preview').filter({ hasText: '/fixture/check.txt' })
  await expect(tool).toBeVisible()
  await expect(page.locator('.message-row.user')).toHaveCount(0)
  // Each demanded range in this small fixture fits in one compact page. The
  // model deltas must not trigger a new snapshot or duplicate older reads.
  const pages = fixture.historyPages
  expect(pages.filter(query => !query)).toEqual([''])
  expect(pages.length).toBeLessThanOrEqual(answered ? 3 : 2)
  expect(new Set(pages).size).toBe(pages.length)
  expect(pages.slice(1).every(query => new URLSearchParams(query).get('compact') === '1')).toBe(true)
  expect(fixture.overviewReads).toEqual(overviews)

  // An active snapshot must present the same range before any further SSE output.
  await page.reload()
  await expect(reasoning).toBeVisible()
  await expect(tool).toBeVisible()
  await expect.poll(() => fixture.sseRequests).toBe(2)
  if (answered) await expect(first.locator('.reply-footer')).toHaveCount(0)
  const traceId = await reasoning.getAttribute('id')
  const result = modelResult(60, 20)
  const resultEvent = fixture.append('model_result', { turn, modelResult: result })
  const reply: Message = { id: 'end-reply', runId, role: 'assistant', sequence: fixture.events.at(-1)!.sequence + 1,
    content: 'Continuation finished.', createdAt, resultsAfter: answered ? messages[0].sequence : 0 }
  const durationMs = 125_542
  fixture.session.executing = false
  fixture.messages.push({ ...reply, runDurationMs: durationMs,
    modelResults: [{ sequence: resultEvent.sequence, runId, turn, depth: 0, ...result }] })
  fixture.append('run_finished', { status: 'succeeded', message: reply, replyTiming: { sequence: reply.sequence, durationMs } })
  const final = page.locator('.message-row.assistant').filter({ hasText: reply.content })
  await expect(final).toHaveCount(1)
  await expect(reasoning).toHaveCount(1)
  await expect(reasoning).toHaveAttribute('id', traceId!)
  await expect(tool).toHaveCount(1)
  expect(await reasoning.evaluate(element => element.getBoundingClientRect().top)).toBeLessThan(await final.evaluate(element => element.getBoundingClientRect().top))
  await expect(page.locator('.message-row.user')).toHaveCount(0)
  const footers = page.locator('.message-row.assistant .reply-footer')
  const calls = final.locator('.model-call-count')
  const duration = final.locator('.model-duration')
  await expect(footers).toHaveCount(1)
  await expect(duration).toHaveText('· Run time 2m 5s')
  await expect(calls).toHaveText(answered ? '· 2 model calls' : '· 1 model call')
  await page.reload()
  await expect(calls).toHaveText(answered ? '· 2 model calls' : '· 1 model call')
  await expect(footers).toHaveCount(1)
  await expect(duration).toHaveText('· Run time 2m 5s')
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await final.getByRole('button', { name: 'Copy reply', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
    answered ? `First reply.\n\n${reply.content}` : reply.content)
  expect(fixture.unexpected).toEqual([])
})

for (const followup of [false, true]) test(`empty continuation ${followup ? 'still reports an unanswered new input' : 'does not mark a saved reply empty'} @responsive`, async ({ page, mockOrigin }) => {
  const runId = 'empty-continuation', createdAt = '2026-01-01T12:00:00Z'
  const user: Message = { id: 'initial-input', runId, role: 'user', sequence: 1, content: 'Check the sources.', createdAt }
  const answer: Message = { id: 'saved-answer', runId, role: 'assistant', sequence: 2, content: 'Here are the findings.', createdAt }
  const events: StreamEvent[] = [
    { sequence: user.sequence, kind: 'message', data: user, createdAt },
    { sequence: answer.sequence, kind: 'message', data: answer, createdAt },
  ]
  const fixture = await mockExecution(page, mockOrigin, events, { messages: [user, answer] })
  await expect.poll(() => fixture.sseRequests).toBe(1)
  if (followup) {
    const input: Message = { id: 'new-input', runId, role: 'user', sequence: 3, content: 'What about another source?', createdAt }
    fixture.messages.push(input)
    fixture.append('message', input)
  }
  const model = { provider: 'openai-chat', id: 'gpt-6-astra' }
  fixture.append('model_request', { turn: 2, ...model })
  fixture.append('model_reasoning_delta', { turn: 2, content: 'Reviewing the remaining result.' })
  const reasoning = page.locator('.trace-reasoning').filter({ hasText: 'Reviewing the remaining result.' })
  await expect(reasoning).toBeVisible()
  fixture.append('model_result', { turn: 2, modelResult: { ...model, finishReason: 'stop' } })
  fixture.session.executing = false
  fixture.append('run_finished', { status: 'succeeded', emptyReply: true, message: null })

  const trace = page.locator(`.run-trace[data-after-sequence="${followup ? answer.sequence : 0}"]:not([data-through-sequence])`)
  const status = page.locator('.trace-empty-reply')
  const assertOutcome = async () => {
    await scrollConversationTo(page, 1)
    await expect(trace).toHaveAttribute('data-run-status', 'succeeded')
    await settleLayout(page)
    await expect(status).toHaveCount(followup ? 1 : 0)
    if (followup) await expect(status).toHaveText('Execution finished; model returned no text')
    // A short viewport need not mount the completion and the earlier reply together.
    await expect(await scrollToMessage(page, answer.sequence)).toContainText(answer.content)
  }
  await assertOutcome()
  await page.reload()
  await assertOutcome()
  expect(fixture.unexpected).toEqual([])
})

test('the first live turn extends the published empty history', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'first-live-turn', createdAt = '2026-01-01T12:00:00Z'
  const fixture = await mockExecution(page, mockOrigin, [{
    sequence: 1, kind: 'run_started', createdAt, data: { runId, runtime: true },
  }], { messages: [] })
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect.poll(() => fixture.sseRequests).toBe(1)
  for (const [index, role] of ['user', 'assistant'].entries()) {
    const message: Message = { id: `first-turn-${role}`, runId, role, sequence: index + 2, createdAt, content: `First ${role} row.` }
    fixture.messages.push(message)
    fixture.append('message', message)
    await expect(list.locator(`[data-display-key="${message.id}"]`)).toBeVisible()
    await settleLayout(page)
  }
  await expect(list.locator('.message-row')).toHaveCount(2)
})

for (const withImage of [false, true]) test(`recent sent appears above a visible first-message footer${withImage ? ' with an attachment' : ''}`, { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'first-sent', createdAt = '2026-01-01T12:00:00Z'
  const sent: Message = { id: 'first-sent-user', sequence: 2, runId, role: 'user', content: 'Check this first request.', createdAt, ...(withImage ? { imageCount: 1 } : {}) }
  const attachmentPath = `/sessions/execution-session/messages/${sent.id}`
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lN8AAAAASUVORK5CYII=', 'base64')
  const fixture = await mockExecution(page, mockOrigin, [{ sequence: 1, kind: 'run_started', createdAt, data: { runId, runtime: true } }], { messages: [], ...(withImage ? {
    imageContents: { [`${attachmentPath}/images/0`]: image },
    attachmentRefs: { [`${attachmentPath}/attachments`]: [{ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'fixture.png', bytes: image.length }] },
  } : {}) })
  const list = page.locator('.messages'), sentRow = list.locator('.message-row.user'), recent = page.locator('.conversation-recent-message')
  const lastContent = sentRow.locator(withImage ? '.message-file' : '.markdown')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect.poll(() => fixture.sseRequests).toBe(1)
  fixture.messages.push(sent)
  fixture.append('message', sent)
  await expect(lastContent).toBeInViewport()
  await expect(recent).toHaveCount(0)

  const reply: Message = { id: 'first-sent-reply', sequence: 3, runId, role: 'assistant', content: 'A paragraph of reply text.\n\n'.repeat(40), createdAt }
  fixture.messages.push(reply)
  fixture.session.executing = false
  fixture.append('run_finished', { status: 'succeeded', message: reply })
  await expect(list.locator('.message-row.assistant .markdown')).toContainText('A paragraph of reply text.')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(recent).toBeVisible()
  await scrollConversationTo(page, 0)
  await expect(sentRow.locator('.markdown')).toBeInViewport()
  await expect(recent).toHaveCount(0)

  async function scrollPast(content: Locator) {
    const fraction = await content.evaluate(element => {
      const view = element.closest('.messages')!
      const end = view.scrollTop + element.getBoundingClientRect().bottom - view.getBoundingClientRect().top
      return (end + 8) / (view.scrollHeight - view.clientHeight)
    })
    await scrollConversationTo(page, fraction)
    await settleLayout(page)
  }
  if (withImage) {
    const text = sentRow.locator('.markdown')
    await scrollPast(text)
    await expect(text).not.toBeInViewport()
    await expect(lastContent).toBeInViewport()
    await expect(recent).toHaveCount(0)
  }
  // Keep the row's end in the viewport, just after its last readable content.
  await scrollPast(lastContent)
  await expect(lastContent).not.toBeInViewport()
  await expect(sentRow).toBeInViewport()
  await expect(recent).toBeVisible()
  const top = await list.evaluate(element => element.scrollTop)
  await recent.getByRole('button', { name: 'View sent message', exact: true }).click()
  await expect(page.locator('.recent-sent-original .markdown')).toHaveText(sent.content)
  expect(await list.evaluate(element => element.scrollTop)).toBe(top)
  await page.keyboard.press('Escape')
  await scrollConversationTo(page, 0)
  await expect(recent).toHaveCount(0)
  await expect(sentRow.locator('.markdown')).toBeInViewport()
  expect(fixture.unexpected).toEqual([])
})

test('runtime-only completion stays below an older reply @responsive', async ({ page, mockOrigin }) => {
  const runId = 'without-reply', createdAt = '2026-01-01T12:00:00Z'
  const oldReply: Message = { id: 'older-reply', sequence: 4, runId: 'older-run', role: 'assistant', content: 'Older reply.', createdAt }
  const fixture = await mockExecution(page, mockOrigin,
    [{ sequence: 5, kind: 'run_started', createdAt, data: { runId, runtime: true } }], { messages: [oldReply] })
  await expect.poll(() => fixture.sseRequests).toBe(1)
  fixture.append('model_reasoning_delta', { turn: 1, content: 'Work without a text reply.' })
  await expect(page.locator('.trace-reasoning')).toContainText('Work without a text reply.')
  fixture.session.executing = false
  fixture.append('run_finished', { status: 'succeeded', emptyReply: true, message: null })
  const status = page.locator('.trace-empty-reply'), previous = page.locator('.message-row.assistant')
  const assertOrder = async () => {
    await expect(status).toBeVisible()
    await scrollToMessage(page, oldReply.sequence)
    await expect(previous).toHaveText(/Older reply\./)
    expect(await status.evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThan(await previous.evaluate(element => element.getBoundingClientRect().top))
  }
  await assertOrder()
  await page.reload()
  await assertOrder()
  expect(fixture.unexpected).toEqual([])
})

test('patch diffs and path/content searches expand inline @responsive', async ({ page, mockOrigin }) => {
  const runId='file-capabilities'
  const source: StreamEvent[]=[]
  const add=(kind:string,data:object)=>source.push({sequence:source.length+1,kind,createdAt:'2026-01-01T12:00:00Z',data:{runId,taskId:'main',...data}})
  add('message',{id:'files-user',sequence:1,role:'user',content:'Update the matching files.',createdAt:'2026-01-01T12:00:00Z'})
  const outputs=[
    ['patch','apply_patch',{files:[{diff:{path:'/project/new.txt',created:true,unified:'--- /dev/null\n+++ new.txt\n@@ -0,0 +1 @@\n+Added <safe>\n'}},{diff:{path:'/project/old.txt',created:false,deleted:true,unified:'--- old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-Removed\n'}}]}],
    ['find','find_files',{paths:['/project/new.txt'],truncated:false}],
    ['search','search',{matches:[{path:'/project/new.txt',line:1,text:'Before',context:true},{path:'/project/new.txt',line:2,text:'Found'}],count:1,filesScanned:2,truncated:false}],
  ] as const
  for(const [id,name,body] of outputs) {
    const tool={callId:id,name,summary:'/project'}
    add('tool',{turn:1,status:'started',tool})
    add('tool',{turn:1,status:'succeeded',tool,content:JSON.stringify(body)})
  }
  const fixture=await mockExecution(page,mockOrigin,source)
  const trace=page.locator(`.run-trace[data-run-id="${runId}"]`)
  for(const [id] of outputs) await readFull(nodeTitle(trace,runId,`tool/main/${id}`))
  await expect(trace.locator('.file-diff')).toHaveCount(2)
  await expect(trace.locator('.file-diff').first()).toContainText('Added <safe>')
  await expect(trace.locator('.file-diff').last()).toContainText('File deleted')
  await expect(trace.locator('.trace-search-results')).toHaveCount(2)
  await expect(trace.locator('.trace-search-path').last()).toHaveText('/project/new.txt')
  await expect(trace.locator('.trace-search-context')).toHaveText('1Before')
  await assertNoHorizontalOverflow(page)
  expect(fixture.unexpected).toEqual([])
})
test('consecutive lookups stay separate and an old failed step opens its original error @responsive', async ({ page, mockOrigin, hasTouch }) => {
  const runId = 'standalone-lookups', createdAt = '2026-01-01T12:00:00Z'
  const source: StreamEvent[] = []
  const add = (kind: string, data: object) => source.push({ sequence: source.length + 1, kind, createdAt, data: { runId, taskId: 'main', ...data } })
  const user: Message = { id: 'lookup-user', runId, sequence: 1, role: 'user', content: 'Read the document and the reference page.', createdAt }
  add('message', user)
  add('tool', { status: 'succeeded', tool: { callId: 'read', name: 'read_file', summary: '/fixture/notes.txt' }, content: '{"content":"File result."}' })
  const body = 'Partial page bytes.'
  const reason = 'Fallback reader returned HTTP 403.'
  const cause = `Reading attempts failed: ${'First reader context. '.repeat(30)}${reason}`
  const outputRef = { artifactId: 'page-output', bytes: Buffer.byteLength(body) }
  add('artifact', { id: outputRef.artifactId, callId: 'fetch', status: 'failed', complete: false, bytes: outputRef.bytes, error: cause.slice(0, 509) + '…' })
  add('tool', { status: 'failed', tool: { callId: 'fetch', name: 'webfetch', summary: 'https://reference.test/example', outputRef },
    content: JSON.stringify({ artifactId: outputRef.artifactId, bytes: outputRef.bytes, complete: false, content: body, error: `Tool output incomplete: ${cause}` }) })
  const failedSequence = source.at(-1)!.sequence
  // Force the failing step out of the full recent event window.
  for (let i = 0; i < 105; i++) add('internal', {})
  const reply: Message = { id: 'lookup-reply', runId, sequence: source.length + 1, role: 'assistant', content: 'I read the file.', createdAt }
  add('run_finished', { status: 'succeeded', message: reply })
  const path = '/sessions/execution-session/artifacts/page-output/output'
  const fixture = await mockExecution(page, mockOrigin, source, { messages: [user, reply], outputContents: { [path]: body } })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    const reads = reload ? 1 : 0
    // Trace rows can mount before the opening history index settles the
    // measured viewport. Do not click a row while that layout is pending.
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    await scrollToTraceStep(page, trace, runId, 'tool/main/read')
    const rows = trace.locator('.trace-step-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toHaveAttribute('data-step-key', 'tool/main/read')
    const read = nodeTitle(trace, runId, 'tool/main/read')
    const fetch = nodeTitle(trace, runId, 'tool/main/fetch')
    await expect(stepNode(read).locator('button')).toHaveAttribute('aria-expanded', 'false')
    await expect(stepNode(fetch)).toHaveClass(/ui-thought-chain-node-error/)
    expect(fixture.nodeReads).toHaveLength(reads)
    expect(fixture.outputReads).toHaveLength(reads)
    const disclosure = stepNode(fetch).locator('button.ui-thought-chain-node-header')
    await settleLayout(page)
    await disclosure.scrollIntoViewIfNeeded()
    await expect(disclosure).toBeInViewport()
    if (hasTouch) await disclosure.tap()
    else await disclosure.click()
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true')
    await expect(stepNode(fetch).locator('.trace-result-card')).toContainText(body)
    await expect(stepNode(fetch).locator('.tool-output-error').filter({ hasText: reason })).toBeVisible()
    await expect(stepNode(read).locator('button')).toHaveAttribute('aria-expanded', 'false')
    await assertNoHorizontalOverflow(page)
  }
  expect(fixture.nodeReads).toEqual([failedSequence, failedSequence])
  expect(fixture.outputReads).toEqual([`${path}?offset=0&limit=65536`, `${path}?offset=0&limit=65536`])
  expect(fixture.unexpected).toEqual([])
})

test('child failures and each retry reason remain readable without debug mode after refresh @responsive', async ({ page, mockOrigin }) => {
  const runId = 'saved-error-reasons', createdAt = '2026-01-01T12:00:00Z'
  const user: Message = { id: 'error-reasons-user', runId, sequence: 1, role: 'user', content: 'Check the secondary source.', createdAt }
  const children = { id: 'child', parentId: 'main', title: 'Read the secondary source.' }
  const source: StreamEvent[] = [
    { sequence: 1, kind: 'message', createdAt, data: user },
    { sequence: 2, kind: 'agent_task', createdAt, data: { runId, taskId: 'child', task: { ...children, status: 'started' } } },
  ]
  const messages = [user]
  const fixture = await mockExecution(page, mockOrigin, source, { messages })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  await expect(trace.locator('[data-delegated-task-id="child"] .ui-thought-chain-node-header')).toContainText(children.title)
  const reason = 'Model HTTP 401: synthetic child request rejected.'
  fixture.append('agent_task', { taskId: 'child', task: { ...children, status: 'failed' } })
  fixture.append('runtime_event', { kind: 'agent', status: 'failed', sourceId: 'child', recipient: 'main', content: reason })
  const child = trace.locator('[data-task-id="child"]')
  await expect(child.locator('.ui-thought-chain-node-title')).toHaveText('Execution error')
  await expect(child.locator('.trace-agent-error')).toHaveText(reason)
  const first = 'Model HTTP 502: the first upstream failure.'
  const second = 'Model HTTP 503: a different upstream failure.'
  const retry = (attempt: number, status: string, error: string) => fixture.append('model_retry', { turn: 1, status, modelRetry: { attempt, maxRetries: 3, error } })
  retry(1, 'waiting', first)
  fixture.append('model_request', { turn: 1, provider: 'openai-chat', id: 'gpt-6-astra' })
  retry(2, 'waiting', second)
  fixture.append('model_request', { turn: 1, provider: 'openai-chat', id: 'gpt-6-astra' })
  retry(2, 'succeeded', second)
  fixture.session.executing = false
  const reply: Message = { id: 'error-reasons-reply', runId, sequence: source.length + 1, role: 'assistant', content: 'I used the primary source.', createdAt }
  messages.push(reply)
  fixture.append('run_finished', { status: 'succeeded', message: reply })
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    await scrollToConversationEntry(page, '[data-task-id="child"] .trace-agent-error')
    await expect(child.locator('.trace-agent-error')).toHaveText(reason)
    const recovery = trace.locator('[data-step-key="retry/main/1"]')
    await expect(recovery).toContainText('Request recovered after retry 2/3.')
    await expect(recovery.locator('li pre')).toHaveText([first, second])
    await expect(trace.locator('.trace-debug-trigger')).toHaveCount(0)
    await assertNoHorizontalOverflow(page)
  }
  expect(fixture.unexpected).toEqual([])
})

async function readFull(title: Locator) { await stepNode(title).locator('button.ui-thought-chain-node-header').click() }
async function scrollPosition(page: Page) { return page.locator('.messages').evaluate(element => element.scrollTop) }
async function distanceToLatest(page: Page) { return page.locator('.messages').evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight) }
function nodeTitle(trace: Locator, runId: string, key: string) { return trace.locator(`[id="trace-${runId}-0-${encodeURIComponent(key)}"]`) }
// Output can arrive before its opening motion finishes. Geometry assertions
// must inspect the settled row, while the motion tests inspect intermediate frames.
async function settledHeight(node: Locator) {
  return node.evaluate(element => element.getAnimations({ subtree: true }).some(animation =>
    animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity,
  ) ? 0 : element.getBoundingClientRect().height)
}
// Seek through the same continuous scrollbar a user can drag. Event sequence
// identifies the target; no product-only jump/debug API is introduced for tests.
async function scrollToTraceStep(page: Page, task: Locator, runId: string, key: string, from: 'start' | 'end' = 'start') {
  const target = projectTraceActivity(buildRunTrace(replaySources.get(page) || [], { runId, active: true }), runId).find(node => node.key === key)
  expect(target, `Fixture contains step ${key}`).toBeTruthy()
  const title = nodeTitle(task, runId, key)
  await scrollToConversationEntry(page, `[id="trace-${runId}-0-${encodeURIComponent(key)}"]`, target!.sequence, from)
  return title
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.locator('.run-trace').first().evaluate(element => {
    const box = element.getBoundingClientRect()
    return { left: box.left, right: box.right, viewport: innerWidth, internal: element.scrollWidth - element.clientWidth,
      overflowing: [...element.querySelectorAll('*')].filter(child => child.clientWidth > 0 && child.scrollWidth > child.clientWidth + 2)
        .slice(0, 10).map(child => ({ class: child.getAttribute('class'), width: child.clientWidth, scrollWidth: child.scrollWidth })),
    }
  })
  expect(overflow.left).toBeGreaterThanOrEqual(-1)
  expect(overflow.right).toBeLessThanOrEqual(overflow.viewport + 1)
  expect(overflow.internal, JSON.stringify(overflow.overflowing)).toBeLessThanOrEqual(2)
}

for (const theme of ['light', 'dark']) test(`execution messages appear without opening a panel (${theme})`, async ({ page, mockOrigin }, testInfo) => {
  await page.addInitScript(theme => localStorage.setItem('vista-appearance', theme), theme)
  const fixture = await mockExecution(page, mockOrigin, independentWindowEvents())
  fixture.append('model_request', { taskId: 'main', turn: 5, provider: 'openai-chat', id: 'gpt-6-astra' })
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  await expect(trace.locator('.trace-steps')).toHaveAttribute('data-step-count', '27')
  await expect(trace.locator('.ui-think, [data-part="trigger"]')).toHaveCount(0)
  await expect(trace.locator('pre.trace-output')).toHaveCount(0)
  await expect.poll(() => trace.locator('button.ui-thought-chain-node-header[aria-expanded="false"]').count()).toBeGreaterThan(0)
  expect(await trace.locator('.trace-step-row').count()).toBeLessThan(24)
  await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/main-1')
  await expect(page.locator('.conversation-execution')).toBeVisible()
  await expect(page.locator('.conversation-execution-elapsed')).not.toBeEmpty()
  await assertNoHorizontalOverflow(page)
  expect(fixture.outputReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath(`inline-execution-${theme}.png`), animations: 'disabled' })
})

// Playwright hides scrollbars by default. Give only this regression a browser
// with native scrollbars; worker launch options cannot be changed by describe.use.
const nativeScrollbarTest = test.extend({ launchOptions: {
  executablePath: process.env.VISTA_CHROME,
  ignoreDefaultArgs: ['--hide-scrollbars'],
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
} })
function visibleDestination(list: Locator, selector: string) {
  return list.evaluate((el, selector) => {
    const view = el.getBoundingClientRect()
    return [...el.querySelectorAll(selector)].some(node => {
      const rect = node.getBoundingClientRect()
      return rect.top < view.bottom && rect.bottom > view.top && /Target row [67]\d/.test(node.textContent || '')
    })
  }, selector)
}

nativeScrollbarTest.describe('native conversation scrollbar', () => {
  nativeScrollbarTest('a fast thumb drag has a prepainted fallback and shows the destination preview', { tag: '@desktop-only' }, async ({ page, mockOrigin }) => {
    test.setTimeout(60_000)
    const runId = 'fast-thumb', createdAt = '2026-01-01T12:00:00Z'
    const messages: Message[] = Array.from({ length: 84 }, (_, index) => ({ id: `thumb-fast-${index}`, sequence: index + 1,
      runId, role: index ? 'assistant' : 'user', createdAt, content: `Target row ${index + 1}.\n\n` + 'Some saved text to read.\n\n'.repeat(1 + index % 4) }))
    const events: StreamEvent[] = messages.map(data => ({ sequence: data.sequence, kind: 'message', createdAt, data }))
    events.push({ sequence: 85, kind: 'run_finished', createdAt, data: { runId, status: 'succeeded' } })
    const fixture = await mockExecution(page, mockOrigin, events, { messages })
    await scrollToConversationEntry(page, '.message-row[data-timeline-sequence="1"]', 1)
    const list = page.locator('.messages')
    await scrollConversationTo(page, .16)
    await expect.poll(() => scrollPosition(page)).toBeGreaterThan(1000)
    // Do not let the virtualizer's scroll-idle read from the previous move
    // deliver the next offset while this test is deliberately holding it.
    await expect(list.locator('.timeline-seek-preview')).toHaveCount(0)
    await settleLayout(page)
    const before = await list.evaluate(el => {
      const rect = el.getBoundingClientRect(), gutter = (el as HTMLElement).offsetWidth - el.clientWidth
      const track = el.clientHeight - 2 * gutter, span = el.scrollHeight - el.clientHeight
      const thumb = Math.max(gutter, track * el.clientHeight / el.scrollHeight)
      return { offset: el.scrollTop, span, gutter, x: rect.right - gutter / 2,
        start: rect.top + gutter + thumb / 2 + (track - thumb) * el.scrollTop / span,
        end: rect.top + gutter + thumb / 2 + (track - thumb) * .85 }
    })
    expect(before.gutter).toBeGreaterThan(0)
    const reads = fixture.historyPages.length
    await page.mouse.move(before.x, before.start)
    await page.mouse.down()
    try {
      // Hold notification, not the actual browser input. The backdrop must
      // already be paintable when the thumb moves past every mounted row.
      await list.evaluate(el => {
        const hold = (event: Event) => { if (event.target === el) event.stopImmediatePropagation() }
        window.addEventListener('scroll', hold, true)
        Object.assign(el, { releaseScroll: () => {
          window.removeEventListener('scroll', hold, true)
          delete (el as unknown as { releaseScroll?: () => void }).releaseScroll
          el.dispatchEvent(new Event('scroll'))
        } })
      })
      await page.mouse.move(before.x, before.end)
      await expect.poll(() => scrollPosition(page)).toBeGreaterThan(before.offset + before.span / 2)
      const gap = await list.evaluate(el => {
        const box = el.getBoundingClientRect()
        const visible = [...el.querySelectorAll('.timeline-row')].some(row => {
          const rect = row.getBoundingClientRect(); return rect.bottom > box.top && rect.top < box.bottom
        })
        const backdrop = el.parentElement?.querySelector('.history-seek-backdrop')
        return { visible, backdrop: backdrop && getComputedStyle(backdrop).backgroundImage }
      })
      expect(gap.visible).toBe(false)
      expect(gap.backdrop).toContain('repeating-linear-gradient')
      await settleLayout(page)
      expect(await list.evaluate(el => {
        const bounds = el.getBoundingClientRect()
        return [...el.querySelectorAll('.timeline-row')].some(row => {
          const rect = row.getBoundingClientRect(); return rect.bottom > bounds.top && rect.top < bounds.bottom
        })
      }), 'The screenshot must still be in the induced coverage gap').toBe(false)
      // Check pixels from the compositor, not just CSS. Exclude the rail,
      // edges and the floating latest button from the sample.
      const box = (await list.boundingBox())!
      const png = await page.screenshot({ clip: { x: box.x + box.width * .35, y: box.y + 8, width: box.width * .3, height: box.height * .6 }, scale: 'css' })
      expect(await page.evaluate(async encoded => {
        const bytes = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0))
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
        const canvas = new OffscreenCanvas(image.width, image.height)
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(image, 0, 0)
        const x = Math.floor(image.width / 2), { data } = ctx.getImageData(x, 0, 1, image.height)
        return new Set(Array.from({ length: image.height }, (_, row) => data[row * 4])).size
      }, png.toString('base64')), 'The actual message area must not be a flat blank frame').toBeGreaterThan(1)
      await list.evaluate(el => (el as unknown as { releaseScroll: () => void }).releaseScroll())
      // Overscan is mounted but deliberately not on screen. Check the visible
      // content rather than the first matching node in that wider DOM window.
      await expect.poll(() => visibleDestination(list, '.timeline-seek-preview')).toBe(true)
      await expect(list.locator('article')).toHaveCount(0)
      expect(Math.abs((await scrollPosition(page)) / before.span - .85)).toBeLessThan(.06)
    } finally {
      await list.evaluate(el => (el as unknown as { releaseScroll?: () => void }).releaseScroll?.())
      await page.mouse.up()
    }
    await expect(list.locator('.timeline-seek-preview')).toHaveCount(0)
    await expect.poll(() => visibleDestination(list, 'article.assistant')).toBe(true)
    expect(fixture.historyPages).toHaveLength(reads)
    expect(fixture.outputReads).toEqual([])
    expect(fixture.unexpected).toEqual([])
  })

  for (const delayed of [false, true]) nativeScrollbarTest(`keeps the native scrollbar usable while a cold row loads (${delayed ? 'delayed scroll event' : 'native scroll events'})`, { tag: '@desktop-only' }, async ({ page, mockOrigin }, testInfo) => {
    const runId = 'thumb-cold-history', createdAt = '2026-01-01T12:00:00Z'
    const full = fullOutputText('Earlier reply')
    const outputContents: Record<string, string> = {}
    const messages: Message[] = Array.from({ length: 32 }, (_, index) => {
      const turn = index + 1
      // Cold rows are in the loaded page but outside the newest viewport’s prefetch.
      const cold = index >= 12 && index < 17
      if (cold) outputContents[`/sessions/execution-session/runs/${runId}/model-output?turn=${turn}`] = full
      return { id: `thumb-${turn}`, runId, role: index ? 'assistant' : 'user', sequence: turn, createdAt,
        content: `Retained message ${turn}.\n\n` + 'A retained paragraph.\n\n'.repeat(3),
        ...(cold ? { outputTurn: turn, outputBytes: Buffer.byteLength(full) } : {}) }
    })
    const events: StreamEvent[] = messages.map(data => ({ sequence: data.sequence, kind: 'message', createdAt, data }))
    events.push({ sequence: 33, kind: 'run_finished', createdAt, data: { runId, status: 'succeeded' } })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const outputGates = Object.fromEntries(Object.keys(outputContents).map(path => [path, held]))
    const fixture = await mockExecution(page, mockOrigin, events, { messages, outputContents, outputGates })
    const scroller = page.locator('.messages')
    await expect(scroller).toHaveAttribute('aria-busy', 'false')
    await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
    expect(fixture.outputReads, 'Opening does not read the earlier body').toEqual([])
    // The first window no longer mounts cold historical rows. Reveal one
    // through the native history edges, then exercise a real drag while it loads.
    await scrollToConversationEntry(page, '[data-display-key="output/thumb-cold-history/main/17"] .message-output-loading', 17)
    await expect.poll(() => fixture.outputReads.length).toBeGreaterThan(0)
    await expect(scroller.locator('[data-timeline-sequence="17"] .message-output-loading')).toBeInViewport()
    await expect(scroller, 'A pending body read must not hide the native scrollbar').toHaveCSS('overflow-y', 'auto')
    const bounds = await scroller.evaluate(element => {
      const box = element.getBoundingClientRect(), gutter = (element as HTMLElement).offsetWidth - element.clientWidth
      return { top: box.top, bottom: box.bottom, right: box.right, gutter, viewport: element.clientHeight, height: element.scrollHeight, width: element.clientWidth, offset: element.scrollTop }
    })
    expect(bounds.gutter).toBeGreaterThan(0)
    const track = bounds.viewport - 2 * bounds.gutter
    const thumb = Math.max(bounds.gutter, track * bounds.viewport / bounds.height)
    const x = bounds.right - bounds.gutter / 2
    const grabY = bounds.top + bounds.gutter + thumb / 2 + (track - thumb) * bounds.offset / (bounds.height - bounds.viewport)
    try {
      // The host's native scrollbar can place its buttons and thumb slightly
      // differently. Re-grab only if the previous press did not move it at all.
      const grabOffsets = [0, -bounds.gutter / 2, bounds.gutter / 2, -bounds.gutter, bounds.gutter]
      let distance = 0
      for (const offset of grabOffsets) {
        await page.mouse.move(x, grabY + offset)
        await page.mouse.down()
        try {
          // Keep browser motion real, but delay its notification until release.
          if (delayed) await scroller.evaluate(element => {
            const hold = (event: Event) => event.stopImmediatePropagation()
            element.addEventListener('scroll', hold, true)
            document.addEventListener('pointerup', () => setTimeout(() => {
              element.removeEventListener('scroll', hold, true)
              if (element.scrollHeight - element.scrollTop - element.clientHeight > 3) element.dispatchEvent(new Event('scroll'))
            }, 0), { capture: true, once: true })
          })
          await page.mouse.move(x, bounds.bottom - 2, { steps: 4 })
          // Give the compositor a chance to deliver the real scroll offset.
          await scroller.evaluate(element => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
          distance = await scrollPosition(page) - bounds.offset
        } finally { await page.mouse.up() }
        if (distance > 3) break
      }
      expect(distance, 'The real thumb moves even while an earlier body is pending').toBeGreaterThan(bounds.viewport / 2)
      await expect(page.locator('.history-loading')).toHaveCount(0)
      await scroller.hover()
      const offset = await scrollPosition(page)
      await page.mouse.wheel(0, -bounds.viewport)
      await expect.poll(() => scrollPosition(page), { message: 'Actual wheel movement while the response is held' }).toBeLessThan(offset - 20)
      await expect(scroller).toHaveCSS('overflow-y', 'auto')
    } finally { release() }
    await expect(scroller).toHaveAttribute('data-history-loading', 'false')
    expect(await scroller.evaluate(element => element.clientWidth)).toBe(bounds.width)
    const reply: Message = { id: 'native-new-reply', sequence: fixture.events.at(-1)!.sequence + 1, runId: fixture.runId, role: 'assistant', createdAt: '2026-01-01T13:00:00Z', content: 'New reply after loading the native-thumb destination.' }
    fixture.messages.push(reply)
    fixture.append('message', reply)
    await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
    await expect(page.getByText(reply.content, { exact: true })).toBeVisible()
    await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
    await expect(scroller.locator('.message-row').first()).toHaveCSS('position', 'static')
    expect(await scroller.locator('.message-row').count()).toBeGreaterThanOrEqual(20)
    expect(fixture.unexpected).toEqual([])
  })
  for (const longMessages of [false, true]) nativeScrollbarTest(`dragging the native thumb keeps expanded child history stable and reaches both ends${longMessages ? ' with earlier messages' : ''}`, { tag: '@desktop-only' }, async ({ page, mockOrigin }, testInfo) => {
    test.setTimeout(longMessages ? 150_000 : 90_000)
    const events = deterministicEvents(true)
    const messages: Message[] | undefined = longMessages ? [events[0].data, ...Array.from({ length: 110 }, (_, index): Message => ({
      id: `scrollbar-later-${index}`, runId: `scrollbar-later-run-${index}`, role: 'assistant', sequence: 10000 + index,
      content: `Later conversation reply ${index + 1}.`, modelId: 'gpt-6-astra', modelKey: 'replay-model', createdAt: '2026-01-01T14:00:00Z',
    }))] : undefined
    const fixture = await mockExecution(page, mockOrigin, events, { messages })
    const scroller = page.locator('.messages')
    const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
    await expect(scroller).toHaveAttribute('aria-busy', 'false')
    if (longMessages) await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/call-410')
    // Prepare at the top first: the opening window can still refit as the
    // execution outline settles. Each actual drag below uses only the mouse.
    await scrollConversationTo(page, 0)
    await page.waitForTimeout(220) // allow the input-idle boundary to publish the earlier page
    await settleLayout(page)
    if (!longMessages) {
      const geometry = () => scroller.evaluate(el => ({
        span: el.scrollHeight - el.clientHeight, start: Number(el.getAttribute('data-render-start')),
      }))
      for (let attempt = 0; attempt < 8; attempt++) {
        const previous = await geometry()
        if (previous.span > 250) break
        await scrollConversationTo(page, 0)
        await expect.poll(async () => {
          const next = await geometry()
          return next.span > 250 || next.start < previous.start
        }).toBe(true)
        await settleLayout(page)
      }
      expect((await geometry()).span).toBeGreaterThan(250)
    }
    const measure = () => scroller.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      const remaining = element.scrollHeight - element.clientHeight
      return {
        top: bounds.top, bottom: bounds.bottom, left: bounds.left, right: bounds.right,
        gutter: (element as HTMLElement).offsetWidth - element.clientWidth,
        scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, viewport: element.clientHeight,
        distanceToBottom: remaining - element.scrollTop, progress: element.scrollTop / remaining,
      }
    })
    const records: object[] = []
    async function dragTo(progress: number, label: string) {
      const samples = []
      let reachedTop = false
      // A cold destination can alter the track geometry. After it is
      // ready, retry against the measured track just as a user can re-grab it.
      for (let attempt = 0; attempt < 8; attempt++) {
        await expect(scroller).toHaveAttribute('aria-busy', 'false')
        const before = await measure()
        expect(before.gutter, 'The browser must expose a real native scrollbar').toBeGreaterThan(0)
        expect(before.scrollHeight, 'The loaded history must have a draggable range').toBeGreaterThan(before.viewport)
        const trackHeight = before.viewport - 2 * before.gutter
        const thumbHeight = Math.max(before.gutter, trackHeight * before.viewport / before.scrollHeight)
        const x = before.right - before.gutter / 2
        const startY = before.top + before.gutter + thumbHeight / 2 + (trackHeight - thumbHeight) * before.progress
        const endY = progress === 1 ? before.bottom + before.gutter : progress === 0 ? before.top - before.gutter
          : before.top + before.gutter + thumbHeight / 2 + (trackHeight - thumbHeight) * progress
        await page.mouse.move(x, startY)
        await page.mouse.down()
        try {
          await page.mouse.move(x, endY)
          if (progress === 0) {
            await scroller.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
            reachedTop ||= (await measure()).scrollTop <= 3
          }
        } finally { await page.mouse.up() }
        await expect(scroller).toHaveAttribute('aria-busy', 'false')
        await page.waitForTimeout(220)
        const released = await measure()
        samples.push({ before, released })
        expect(released.scrollHeight).toBeGreaterThan(released.viewport)
        if (progress === 1 ? released.distanceToBottom <= 3 : progress === 0 ? reachedTop || released.scrollTop <= 3 : Math.abs(released.progress - progress) <= .03) break
      }
      const final = await measure()
      records.push({ label, samples, final })
      writeFileSync(testInfo.outputPath('native-scrollbar-positions.json'), JSON.stringify(records, null, 2))
      await page.screenshot({ path: testInfo.outputPath(`${label}-released.png`) })
      if (progress === 1) expect(final.distanceToBottom).toBeLessThanOrEqual(3)
      else if (progress === 0) {
        // A page may prepend after release while preserving the anchor. The
        // drag must have reached the real top of the range it started in.
        expect(reachedTop || final.scrollTop <= 3).toBe(true)
      }
      else expect(Math.abs(final.progress - progress)).toBeLessThanOrEqual(.03)
    }
    await dragTo(1, 'bottom')
    await expect(trace, 'Execution data remains cached while its rows are offscreen').toHaveCount(1)
    if (!longMessages) {
      // Reaching the current bottom can resume staged execution rows. Step
      // away from the tail before measuring the next native thumb drag.
      const bottom = await measure()
      await page.mouse.move((bottom.left + bottom.right) / 2, (bottom.top + bottom.bottom) / 2)
      await page.mouse.wheel(0, -Math.min(500, (bottom.scrollHeight - bottom.viewport) * .75))
      await expect.poll(() => distanceToLatest(page)).toBeGreaterThan(60)
      await page.waitForTimeout(220) // release input ownership before grabbing the thumb
      await settleLayout(page)
    }
    await dragTo(.5, 'middle')
    await dragTo(0, 'top')
    const beforeWheel = await measure()
    await page.mouse.move((beforeWheel.left + beforeWheel.right) / 2, (beforeWheel.top + beforeWheel.bottom) / 2)
    await page.mouse.wheel(0, 700)
    await expect.poll(() => scrollPosition(page), 'Wheel scrolling continues after releasing the thumb').toBeGreaterThan(beforeWheel.scrollTop + 100)
    if (longMessages) {
      await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
      await expect(page.getByText('Later conversation reply 110.', { exact: true })).toBeVisible()
    }
    expect(fixture.unexpected).toEqual([])
    await testInfo.attach('native-scrollbar-positions', { body: JSON.stringify(records, null, 2), contentType: 'application/json' })
  })
})

test('interleaved main and child activity stays ordered and does not disturb earlier reading', async ({ page, mockOrigin }, testInfo) => {
  const fixture = await mockExecution(page, mockOrigin, independentWindowEvents())
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  await expect(trace.locator('.trace-steps')).toHaveAttribute('data-step-count', '27')
  const first = await scrollToTraceStep(page, trace, fixture.runId, 'tool/child-a/child-a-1')
  await trace.dispatchEvent('click')
  const top = (await first.boundingBox())!.y
  const reads = fixture.historyPages.length
  for (const [index, taskId] of ['main', 'child-a', 'main', 'child-b'].entries()) {
    fixture.append('tool', { taskId, status: 'succeeded', tool: { callId: `interleaved-${index}`, name: 'read_file', summary: `src/${index}.ts` }, content: JSON.stringify({ content: `Live content ${index}` }) })
  }
  await expect(trace.locator('.trace-steps')).toHaveAttribute('data-step-count', '31')
  expect(await trace.locator('.trace-step-row').count()).toBeLessThanOrEqual(31)
  await expect(trace.locator('pre.trace-output')).toHaveCount(0)
  fixture.append('model_request', { taskId: 'main', turn: 5, provider: 'openai-chat', id: 'gpt-6-astra' })
  await expect(page.locator('.conversation-execution time')).toHaveAttribute('datetime', fixture.events.at(-1)!.createdAt!)
  expect(Math.abs((await first.boundingBox())!.y - top)).toBeLessThanOrEqual(3)
  expect(fixture.historyPages.length).toBe(reads)
  expect(fixture.outputReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('interleaved-execution.png'), animations: 'disabled' })
})

test('complete saved replies open before held execution details @responsive', async ({ page, context, mockOrigin }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const runId = 'display-first', createdAt = '2026-01-01T12:00:00Z'
  const user: Message = { id: 'display-first-user', runId, sequence: 1, role: 'user', content: 'What changed?', createdAt }
  const reply: Message = { id: 'display-first-reply', runId, sequence: 3, role: 'assistant', content: 'The reply is already complete.', createdAt }
  let release!: () => void
  const holdDetails = new Promise<void>(resolve => { release = resolve })
  try {
    const fixture = await mockExecution(page, mockOrigin, [
      { sequence: 1, kind: 'message', data: user, createdAt },
      { sequence: 2, kind: 'tool', data: { runId, status: 'succeeded', tool: { callId: 'read', name: 'shell', summary: 'Check the source' }, content: '{}' }, createdAt },
      { sequence: 3, kind: 'run_finished', data: { runId, status: 'succeeded', message: reply }, createdAt },
    ], { messages: [user, reply], holdDetails })
    const answer = page.locator('article.assistant:not(.main-output)')
    await expect.poll(() => fixture.overviewReads.length).toBe(1)
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    await expect(answer.locator('.markdown')).toHaveText(reply.content)
    await expect(answer).toBeInViewport()
    expect(fixture.outputReads).toEqual([])
    release()
    await expect(answer.locator('.markdown')).toBeVisible()
    await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
    await scrollToTraceStep(page, page.locator('.run-trace'), runId, 'tool/main/read')
    const step = page.locator('.trace-step-row')
    await expect(step).toBeVisible()
    await expect(answer.locator('.markdown')).toHaveText(reply.content)
    expect((await step.boundingBox())!.y).toBeLessThan((await answer.boundingBox())!.y)
    await answer.getByRole('button', { name: 'Copy reply', exact: true }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(reply.content)
  } finally { release() }
})

test('a complete opening seed lays out saved text and tool rows without per-run reads', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'seed-tail', createdAt = '2026-01-01T12:00:00Z'
  const user: Message = { id: 'seed-user', runId, sequence: 1, role: 'user', content: 'Review this.', createdAt }
  const reply: Message = { id: 'seed-reply', runId, sequence: 6, role: 'assistant', content: 'Review complete.', createdAt }
  const source: StreamEvent[] = [{ sequence: 1, kind: 'message', data: user, createdAt }]
  for (let seq = 2; seq < 6; seq++) source.push({ sequence: seq, kind: 'tool', data: { runId, status: 'succeeded', tool: { callId: `seed-${seq}`, name: 'read_file', summary: 'Read source' }, content: '{}' }, createdAt })
  source.push({ sequence: 6, kind: 'run_finished', data: { runId, status: 'succeeded', message: reply }, createdAt })
  const reads: string[] = []
  page.on('request', request => {
    if (/\/runs\/[^/]+\/(main-outputs|overview)(?:\?|$)/.test(request.url())) reads.push(request.url())
  })
  await page.addInitScript(() => {
    function first() {
      const list = document.querySelector<HTMLElement>('.messages:not([inert])')
      if (!list) { requestAnimationFrame(first); return }
      const reply = list.querySelector<HTMLElement>('.message-row.assistant')
      const row = list.querySelector('.trace-step-row')
      const pad = getComputedStyle(list.querySelector('.message-space')!)
      document.documentElement.dataset.seedFirst = String(!!reply && (row !== null || reply.offsetHeight >= list.clientHeight - parseFloat(pad.paddingTop) - parseFloat(pad.paddingBottom) - 1))
    }
    requestAnimationFrame(first)
  })
  const fixture = await mockExecution(page, mockOrigin, source, { messages: [user, reply], openingRuns: [{ runId, events: source }] })
  await expect(page.locator('html')).toHaveAttribute('data-seed-first', 'true')
  const answer = page.locator('article.assistant:not(.main-output)')
  await expect(answer.locator('.markdown')).toHaveText(reply.content)
  // The native bottom can show the reply's footer while its opening line is
  // clipped by the shortest landscape viewport. Measure the row and anchor.
  await expect(answer).toBeInViewport()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  expect(fixture.historyPages).toEqual([''])
  expect(reads).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('a short opening seed fills a tall viewport from saved history without scrolling', { tag: '@desktop-only' }, async ({ page, mockOrigin }) => {
  await page.setViewportSize({ width: 2560, height: 1440 })
  const runId = 'short-seed', createdAt = '2026-01-01T12:00:00Z'
  const earlier: Message[] = Array.from({ length: 10 }, (_, index) => ({ id: `earlier-${index}`, runId: 'earlier-run',
    sequence: index + 1, role: 'assistant', createdAt, content: `Saved reply ${index + 1}.\n\nFirst paragraph.\n\nSecond paragraph.` }))
  const user: Message = { id: 'short-seed-user', runId, sequence: 11, role: 'user', content: 'Review this.', createdAt }
  const reply: Message = { id: 'short-seed-reply', runId, sequence: 21, role: 'assistant', content: 'Review complete.', createdAt }
  const seed: StreamEvent[] = [{ sequence: user.sequence, kind: 'message', data: user, createdAt }]
  for (let sequence = 12; sequence < reply.sequence; sequence++) {
    seed.push({ sequence, kind: 'tool', data: { runId, status: 'succeeded',
      tool: { callId: `short-seed-${sequence}`, name: 'read_file', summary: 'Read source' }, content: '{}' }, createdAt })
  }
  seed.push({ sequence: reply.sequence, kind: 'run_finished', data: { runId, status: 'succeeded', message: reply }, createdAt })
  const source: StreamEvent[] = [...earlier.map(data => ({ sequence: data.sequence, kind: 'message', data, createdAt })), ...seed]
  const fixture = await mockExecution(page, mockOrigin, source, { messages: [...earlier, user, reply], openingRuns: [{ runId, events: seed }] })
  const list = page.locator('.messages')
  const answer = list.locator(`[data-reply-sequence="${reply.sequence}"]`)
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(answer).toBeInViewport()
  await expect.poll(() => list.evaluate((element, sequence) => {
    const space = element.querySelector('.message-space')!
    const last = space.querySelector(`.message-row[data-timeline-sequence="${sequence}"]`)
    if (!last) return Infinity
    // scrollHeight is floored to clientHeight even if content falls short.
    // Measure the position of the actual last row, less the fixed bottom inset.
    return Math.abs(element.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom
      - parseFloat(getComputedStyle(space).paddingBottom))
  }, reply.sequence), { message: 'The latest reply should reach its normal bottom inset without user input' }).toBeLessThanOrEqual(3)
  await expect(list.getByText('Saved reply 10.', { exact: true })).toBeInViewport()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  expect(fixture.historyPages).toEqual([''])
  expect(fixture.overviewReads.filter(path => path.includes(`/runs/${runId}/`))).toEqual([])
  expect(fixture.outputReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('opening shows an unread reply before a long execution tail and acknowledges it', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'unread-with-tail', createdAt = '2026-01-01T12:00:00Z'
  const reply: Message = { id: 'first-reply', runId, role: 'assistant', sequence: 2, content: 'Saved reply before more steps.', createdAt }
  const source: StreamEvent[] = [
    { sequence: 1, kind: 'run_started', data: { runId, runtime: true }, createdAt },
    { sequence: 2, kind: 'message', data: reply, createdAt },
  ]
  for (let i = 3; i <= 42; i++) source.push({ sequence: i, kind: 'tool', createdAt,
    data: { runId, status: 'succeeded', tool: { callId: `step-${i}`, name: 'read_file', summary: `Step ${i}` }, content: '{}' } })
  const fixture = await mockExecution(page, mockOrigin, source, { messages: [reply] })
  await expect(page.locator('[data-reply-sequence="2"] .markdown')).toBeInViewport()
  await expect.poll(() => fixture.session.readSequence).toBe(reply.sequence)
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Read file: Step 42', exact: true })).toBeInViewport()
  expect(fixture.unexpected).toEqual([])
})

test('long chronological execution uses native rows and loads full outputs only on request', async ({ page, mockOrigin }, testInfo) => {
  // Includes travelling from the tail to the beginning of a 500-step run.
  test.setTimeout(180_000)
  let release!: () => void
  const holdEarlierPages = new Promise<void>(resolve => { release = resolve })
  const fixture = await mockExecution(page, mockOrigin, deterministicEvents(true), { holdEarlierPages })
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  try {
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    await expect(trace.locator('.trace-step-row').last()).toBeInViewport()
    expect(fixture.historyPages).toHaveLength(2) // Core snapshot plus one recent page.
    await scrollConversationTo(page, 0)
    await expect.poll(() => fixture.historyPages.length).toBe(3)
  } finally { release() }
  await expect.poll(() => fixture.historyPages.length).toBe(1 + Math.ceil(fixture.events.length / 100))
  await expect(trace.locator('.trace-loading')).toHaveCount(0)
  const steps = trace.locator('.trace-steps')
  const loadedSteps = Number(await steps.getAttribute('data-step-count'))
  expect(loadedSteps).toBeGreaterThan(500)
  expect(await steps.locator('.trace-step-row').count()).toBeLessThan(loadedSteps)
  expect(fixture.outputReads).toEqual([])
  await settleLayout(page)
  await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/call-20')
  const title = await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/call-310')
  const node = stepNode(title)
  await readFull(title)
  const expected = fullOutputText('Tool output middle-output')
  await expect(node.locator('.tool-output-entry pre')).toHaveText(expected)
  expect(fixture.outputReads.filter(path => path.includes('middle-output'))).toHaveLength(1)
  await readFull(title)
  await expect(node.locator('.trace-step-details')).toHaveCount(0)
  await readFull(title)
  await expect(node.locator('.tool-output-entry pre')).toHaveText(expected)
  await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/call-410', 'end')
  await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/call-310')
  await expect(node.locator('.tool-output-entry pre')).toHaveText(expected)
  expect(fixture.outputReads.filter(path => path.includes('middle-output'))).toHaveLength(1)
  expect(fixture.nodeReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
  await assertNoHorizontalOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('long-chronological-execution.png'), animations: 'disabled' })
})

test('new execution steps preserve the reading position and expanded outputs remain cached @responsive', async ({ page, mockOrigin }) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const firstOutput = fullOutputText('First paged step')
  for (let step = 1; step <= 100; step++) events.push({ sequence: events.at(-1)!.sequence + 1, kind: 'tool', createdAt: '2026-01-01T12:00:03Z',
    data: { runId, taskId: 'main', turn: 1, status: 'succeeded', tool: { callId: `paged-${step}`, name: 'read_file', summary: `src/paged-${step}.ts` }, content: JSON.stringify({ content: step === 1 ? firstOutput : `Step ${step}.` }) } })
  events.push({ sequence: events.at(-1)!.sequence + 1, kind: 'model_request', data: { runId, taskId: 'main', turn: 2 } })
  const fixture = await mockExecution(page, mockOrigin, events)
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  const steps = trace.locator('.trace-steps')
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  const first = await scrollToTraceStep(page, trace, runId, 'tool/main/paged-1')
  await readFull(first)
  await expect(stepNode(first).locator('pre.trace-output')).toHaveText(firstOutput)
  const anchor = await scrollToTraceStep(page, trace, runId, 'tool/main/paged-70', 'end')
  const before = { top: (await anchor.boundingBox())!.y, scrollTop: await scrollPosition(page), height: await page.locator('.messages').evaluate(element => element.scrollHeight) }
  fixture.append('tool', { taskId: 'main', turn: 1, status: 'succeeded', tool: { callId: 'paged-101', name: 'read_file', summary: 'src/paged-101.ts' }, content: 'Step 101.' })
  await expect(steps).toHaveAttribute('data-step-count', '101')
  expect(Math.abs((await anchor.boundingBox())!.y - before.top)).toBeLessThanOrEqual(3)
  expect(Math.abs(await scrollPosition(page) - before.scrollTop)).toBeLessThanOrEqual(3)
  expect(await page.locator('.messages').evaluate(element => element.scrollHeight)).toBeGreaterThanOrEqual(before.height)
  await scrollToTraceStep(page, trace, runId, 'tool/main/paged-1')
  await expect(stepNode(first).locator('pre.trace-output')).toHaveText(firstOutput)
  expect(fixture.nodeReads).toEqual([3])
  expect(fixture.unexpected).toEqual([])
})

test('expanded execution history remounts with the original output and no additional reads @responsive', async ({ page, mockOrigin }) => {
  test.setTimeout(60_000)
  const events = deterministicEvents(true)
  const runId = events[0].data.runId as string
  events.push({ sequence: events.at(-1)!.sequence + 1, kind: 'run_finished', createdAt: '2026-01-01T13:00:00Z', data: { runId, status: 'succeeded' } })
  const messages: Message[] = [events[0].data, ...Array.from({ length: 60 }, (_, index): Message => ({
    id: `later-message-${index}`, runId: `later-run-${index}`, role: 'assistant', sequence: 10000 + index,
    content: `Independent later conversation reply ${index + 1}.`, createdAt: '2026-01-01T14:00:00Z',
  }))]
  const fixture = await mockExecution(page, mockOrigin, events, { messages })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  async function earlierPage() {
    await scrollToTraceStep(page, trace, runId, 'tool/main/call-310')
  }
  await expect(page.getByText('Independent later conversation reply 60.', { exact: true })).toBeVisible()
  await earlierPage()
  const title = await scrollToTraceStep(page, trace, runId, 'tool/main/call-310')
  await readFull(title)
  const expected = fullOutputText('Tool output middle-output')
  await expect(stepNode(title).locator('.tool-output-entry pre')).toHaveText(expected)
  const reads = { history: fixture.historyPages.length, output: fixture.outputReads.length, overview: fixture.overviewReads.filter(path => path.includes(`/runs/${runId}/`)).length }
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await expect(page.locator('.message-space-windowed')).toHaveCount(1)
  await expect(title).toHaveCount(0)
  await expect(title).not.toBeInViewport()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  // In a short landscape viewport, the row’s action footer can be visible
  // at the actual bottom while its first text line is above the viewport.
  const latestReply = page.getByText('Independent later conversation reply 60.', { exact: true })
  await latestReply.scrollIntoViewIfNeeded()
  await expect(latestReply).toBeInViewport()
  await earlierPage()
  await scrollToTraceStep(page, trace, runId, 'tool/main/call-310')
  await expect(stepNode(title).locator('.tool-output-entry pre')).toHaveText(expected)
  expect({ history: fixture.historyPages.length, output: fixture.outputReads.length, overview: fixture.overviewReads.filter(path => path.includes(`/runs/${runId}/`)).length }).toEqual(reads)
  expect(await trace.locator('.trace-step-row').count()).toBeLessThan(Number(await trace.locator('.trace-steps').getAttribute('data-step-count')))
  expect(fixture.unexpected).toEqual([])
})

test('continuous native history fits two collapsed screens and loads earlier pages on demand', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const messages: Message[] = [], events: StreamEvent[] = []
  for (let index = 0; index < 40; index++) {
    const runId = `history-${index}`, sequence = index * 4 + 1, createdAt = '2026-01-01T12:00:00Z'
    const user: Message = { id: `user-${index}`, sequence, runId, role: 'user', content: `Task ${index + 1}`, createdAt }
    const reply: Message = { id: `reply-${index}`, sequence: sequence + 3, runId, role: 'assistant', content: `Completed task ${index + 1}.`, createdAt }
    messages.push(user, reply)
    events.push({ sequence, kind: 'message', createdAt, data: user },
      { sequence: sequence + 1, kind: 'tool', createdAt, data: { runId, status: 'succeeded', taskId: 'main', tool: { callId: `read-${index}`, name: 'read_file', summary: 'Read source' }, content: 'Source preview' } },
      { sequence: sequence + 3, kind: 'run_finished', createdAt, data: { runId, status: 'succeeded', message: reply } })
    if (!index) events.splice(events.length - 1, 0, {
      sequence: sequence + 2, kind: 'tool', createdAt,
      data: { runId, status: 'succeeded', taskId: 'main', tool: { name: 'generate_video', callId: 'history-video', sourceSequence: sequence,
        generated: { hash: 'a'.repeat(64), name: 'History clip.mp4', mediaType: 'video/mp4', bytes: 100 } } },
    })
  }
  const fixture = await mockExecution(page, mockOrigin, events, { messages })
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByText('Completed task 40.', { exact: true })).toBeVisible()
  const fits = () => list.evaluate(el => {
    const space = el.querySelector('.message-space')!
    const rows = space.querySelectorAll('.timeline-row')
    // A single completely rendered row may exceed two very short screens.
    return space.getBoundingClientRect().height <= el.clientHeight * 2 + 2 || rows.length === 1
  })
  // First paint can precede the late trace/index measurement. The settled
  // viewport still has the same two-screen budget as after a resize.
  await expect.poll(fits, { message: 'Initial rows fit the collapsed two-screen viewport' }).toBe(true)
  const opening = Number(await list.getAttribute('data-render-start'))
  const viewport = page.viewportSize()!
  await page.setViewportSize({ ...viewport, height: viewport.height + 180 })
  await expect.poll(async () => Number(await list.getAttribute('data-render-start'))).toBeLessThan(opening)
  await expect.poll(fits).toBe(true)
  await page.setViewportSize(viewport)
  await expect.poll(fits).toBe(true)
  expect(new Set(fixture.overviewReads).size, 'Opening a history page must not read every offscreen execution').toBeLessThan(40)
  await scrollToConversationEntry(page, '[data-display-key="user-0"]', 1)
  await expect(page.getByText('Task 1', { exact: true })).toBeVisible()
  expect(Number(await list.getAttribute('data-render-start'))).toBe(1)
  await expect(list.locator('.message-space-windowed')).toHaveCount(1)
  const card = await scrollToConversationEntry(page, '.generation-row[data-generation-source="1"]', 3)
  await expect(card.locator('.generation-card')).toHaveAttribute('data-generation-status', 'succeeded')
  await expect(card).toContainText('History clip.mp4')
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(card).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test('opening a short conversation keeps following when content grows before a queued scroll event', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'short-history-follow', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 8 }, (_, index) => ({
    id: `short-follow-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `Retained message ${index + 1}.\n\n` + 'Retained conversation paragraph.\n\n'.repeat(5), createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })), { messages })
  const scroller = page.locator('.messages')
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByText('Retained message 8.')).toBeVisible()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  for (let stage = 0; stage < 3; stage++) {
    await scroller.evaluate(element => {
      // A previous scroll-to-bottom can dispatch its scroll event after a
      // delayed execution body has grown, but before ResizeObserver runs.
      element.scrollTo({ top: element.scrollHeight })
      const late = document.createElement('div')
      late.style.height = '350px'
      late.textContent = 'Delayed execution content.'
      element.querySelector('.message-row:last-child .markdown')!.append(late)
      element.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  }
  for (let pageIndex = 0; pageIndex < 2; pageIndex++) {
    const first = Number(await scroller.getAttribute('data-render-start'))
    if (first === 1) break
    await scrollConversationTo(page, 0)
    await expect.poll(async () => Number(await scroller.getAttribute('data-render-start'))).toBeLessThan(first)
    await settleLayout(page)
  }
  await expect(scroller).toHaveAttribute('data-render-start', '1')
  await scrollConversationTo(page, 0)
  await expect.poll(() => scrollPosition(page)).toBeLessThanOrEqual(3)
  await expect(page.getByText('Retained message 1.', { exact: true })).toBeInViewport()
  await scroller.evaluate(element => {
    const late = document.createElement('div')
    late.style.height = '350px'
    element.querySelector('.message-row:last-child .markdown')!.append(late)
    element.dispatchEvent(new Event('scroll'))
  })
  await page.waitForTimeout(200)
  expect(await scrollPosition(page)).toBeLessThanOrEqual(3)
  expect(fixture.unexpected).toEqual([])
})

test('keeps following when a reasoning row follows a shrinking streamed reply', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'interleaved-follow', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 18 }, (_, index) => ({
    id: `message-${index}`, sequence: index + 1, runId: index === 17 ? runId : `earlier-${index}`, role: index % 2 && index !== 17 ? 'assistant' : 'user',
    content: `Prior message ${index + 1}.\n\n` + 'Previous conversation paragraph.\n\n'.repeat(index % 4), createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin,
    [{ sequence: messages.length + 1, kind: 'run_started', createdAt, data: { runId } }], { messages })
  const scroller = page.locator('.messages')
  await expect.poll(() => fixture.sseRequests).toBe(1)
  await expect(scroller).toHaveAttribute('aria-busy', 'false')

  const main = { turn: 1, taskId: 'main' }
  fixture.append('model_request', { ...main, provider: 'openai-chat', id: 'gpt-6-astra' })
  fixture.append('model_reasoning_delta', { ...main, content: 'Initial reasoning before the reply.' })
  await expect(scroller).toContainText('Initial reasoning before the reply.')
  fixture.append('model_delta', { ...main,
    content: 'Streamed paragraph before the next block.\n\n'.repeat(25) + 'End of the first streamed block.' })
  await expect(scroller.locator('.live-response')).toContainText('End of the first streamed block.')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  // Let the previous programmatic scroll settle, including the
  // scroll-idle debounce. This is a live update while already resting at the end.
  await page.waitForTimeout(250)

  fixture.append('model_reasoning_delta', { turn: 1, taskId: 'child-follow', depth: 1, content: 'Later reasoning from a child task.' })
  await expect(scroller.getByText('Later reasoning from a child task.', { exact: true })).toBeAttached()
  await expect.poll(() => distanceToLatest(page), { message: 'The new reasoning row remains at the bottom' }).toBeLessThanOrEqual(3)

  fixture.append('model_delta', { ...main,
    content: 'New paragraph after the transition.\n\n'.repeat(12) + 'End of the continued reply.' })
  await expect(scroller).toContainText('End of the continued reply.')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)

  const reply: Message = {
    id: 'saved-reply', runId, role: 'assistant', outputTurn: 1, createdAt,
    sequence: fixture.events.at(-1)!.sequence + 1,
    content: fixture.events.filter(event => event.kind === 'model_delta').map(event => event.data.content).join(''),
  }
  fixture.messages.push(reply)
  fixture.session.executing = false
  fixture.append('run_finished', { status: 'succeeded', message: reply })
  await expect(scroller.locator(`[data-reply-sequence="${reply.sequence}"]`)).toBeInViewport()
  await expect.poll(() => fixture.session.readSequence, { message: 'The streamed reply is marked read after it is saved' }).toBe(reply.sequence)
  expect(fixture.unexpected).toEqual([])
})

test('jump to latest appears after native focus scrolling', async ({ page, mockOrigin }) => {
  const runId = 'native-focus-scroll', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 20 }, (_, index) => ({
    id: `focus-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `History message ${index + 1}.\n\n` + 'A retained paragraph for reading and keyboard focus.\n\n'.repeat(4), createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })), { messages })
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(jump).toHaveCount(0)
  await page.locator('.sender-card textarea').focus()
  // Let Chromium scroll focused message actions into view, without a wheel
  // event or a navigation key that explicitly takes scrolling ownership.
  for (let attempt = 0; attempt < 35 && await distanceToLatest(page) <= 60; attempt++) {
    await page.keyboard.press('Shift+Tab')
    await page.waitForTimeout(70)
  }
  expect(await distanceToLatest(page)).toBeGreaterThan(60)
  await expect(jump).toBeVisible()
  await jump.click()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(jump).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test('jump to latest appears after native text selection autoscroll', async ({ page, mockOrigin }) => {
  const runId = 'native-selection-scroll', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 20 }, (_, index) => ({
    id: `selection-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `History message ${index + 1}.\n\n` + 'A retained paragraph for reading and selecting.\n\n'.repeat(5), createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })), { messages })
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  const box = (await page.locator('.messages').boundingBox())!
  const text = (await page.locator('.message-row.assistant .markdown p').last().boundingBox())!
  await page.mouse.move(text.x + 160, text.y + text.height / 2)
  await page.mouse.down()
  await page.mouse.move(text.x + 50, box.y + 5, { steps: 12 })
  await page.mouse.move(text.x + 50, box.y - 12)
  await page.waitForTimeout(1000)
  await page.mouse.up()
  expect(await page.evaluate(() => window.getSelection()?.toString().length || 0)).toBeGreaterThan(0)
  await expect.poll(() => distanceToLatest(page)).toBeGreaterThan(60)
  await expect(jump).toBeVisible()
  await jump.click()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(jump).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test('jump to latest prepares pending output and reaches its actual bottom', { tag: '@responsive' }, async ({ page, mockOrigin }, testInfo) => {
  const runId = 'jump-latest', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 60 }, (_, index) => ({
    id: `jump-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `History message ${index + 1}.\n\n` + 'Previously retained history.\n\n'.repeat(index % 7 + 1), createdAt,
  }))
  const content = fullOutputText('Latest reply')
  const path = `/sessions/execution-session/runs/${runId}/model-output?turn=61`
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })),
    { messages, outputContents: { [path]: content } })
  const release = fixture.holdOutput(path)
  const scroller = page.locator('.messages')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await scrollConversationTo(page, 0)
  const reply: Message = { id: 'latest-jump-reply', sequence: 61, runId, role: 'assistant', outputTurn: 61,
    outputBytes: Buffer.byteLength(content), content: 'Latest reply preview.', createdAt }
  fixture.messages.push(reply)
  fixture.append('message', reply)
  await expect(scroller).toHaveAttribute('data-history-end', '61')
  await expect(scroller.locator('.message-row[data-timeline-sequence="61"]')).toHaveCount(0)
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  const anchor = await scroller.evaluate(element => {
    const top = element.getBoundingClientRect().top
    const first = [...element.querySelectorAll<HTMLElement>('[data-timeline-key]')].find(row => row.getBoundingClientRect().bottom > top)!
    return { key: first.dataset.timelineKey!, y: first.getBoundingClientRect().top - top }
  })
  await expect(jump).toBeVisible()
  await jump.click()
  await expect.poll(() => fixture.outputReads.some(read => read.startsWith(path))).toBe(true)
  await expect(scroller).toHaveAttribute('aria-busy', 'true')
  await expect.poll(() => scroller.evaluate((element, anchor) => {
    const original = [...element.querySelectorAll<HTMLElement>('[data-timeline-key]')].find(row => row.dataset.timelineKey === anchor.key)
    return original ? Math.abs(original.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.y) : Infinity
  }, anchor)).toBeLessThanOrEqual(3)
  release()
  const ending = page.getByText('Latest reply ending — 完整输出 ✅.', { exact: true })
  await expect(ending).toBeVisible()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  // Stay at the actual bottom after all nested/outer measurements settle.
  await page.waitForTimeout(200)
  expect(await distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(jump).toHaveCount(0)
  await scrollConversationTo(page, 0)
  const viewport = page.viewportSize()!
  await page.setViewportSize({ ...viewport, width: Math.max(320, viewport.width - 160) })
  await expect(jump).toBeVisible()
  await jump.click()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await page.waitForTimeout(200)
  expect(await distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(ending).toBeVisible()
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('jump-latest-hydrated.png'), animations: 'disabled' })
})

scrollTest('jump to latest retains its end target when a row is measured after the scroll write', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  await page.goto(`${mockOrigin}/?conversation-scroll`)
  const viewport = page.locator('.scroll-contract-viewport')
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await page.getByRole('button', { name: 'Read earlier', exact: true }).click()
  await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBeLessThanOrEqual(3)
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  const size = page.viewportSize()!
  await page.setViewportSize({ ...size, width: Math.max(320, size.width - 160) })
  await page.getByRole('button', { name: 'Jump with late measurement', exact: true }).click()
  await expect(page.getByTestId('late-growth')).toHaveText('199')
  await expect.poll(() => viewport.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThanOrEqual(3)
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByTestId('following')).toHaveText('true')
  await expect(page.getByTestId('jump-visible')).toHaveText('false')
})

scrollTest('jump completion follows actual arrival rather than following intent', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(`${mockOrigin}/?conversation-scroll&delayed-arrival`)
  const viewport = page.locator('.scroll-contract-viewport')
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await page.getByRole('button', { name: 'Read earlier', exact: true }).click()
  await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBeLessThanOrEqual(3)
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await page.getByRole('button', { name: 'Jump with delayed arrival', exact: true }).click()
  await expect.poll(async () => Number(await page.getByTestId('arrival-distance').textContent())).toBeGreaterThan(3)
  await expect(page.getByTestId('arrival-jump-visible')).toHaveText('false')
  await expect.poll(() => viewport.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThanOrEqual(3)
  await expect(page.getByTestId('jump-visible')).toHaveText('false')
})

scrollTest('a jump cannot finish at an unprepared bottom target', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  await page.goto(`${mockOrigin}/?conversation-scroll&pending-target`)
  const viewport = page.locator('.scroll-contract-viewport')
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await expect.poll(() => viewport.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThanOrEqual(3)
  await page.getByRole('button', { name: 'Jump with pending target', exact: true }).click()
  await expect(viewport).toHaveAttribute('aria-busy', 'true')
  await page.getByRole('button', { name: 'Finish target preparation', exact: true }).click()
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await expect.poll(() => viewport.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThanOrEqual(3)
  await expect(page.getByTestId('jump-visible')).toHaveText('false')
})

for (const interrupted of [false, true]) scrollTest(`windowed latest jump ${interrupted ? 'stops retrying when the reader takes over' : 'recovers from an ignored native end write'}`, { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  await page.goto(`${mockOrigin}/?conversation-scroll&windowed-end-retry${interrupted ? '&interrupt-retry' : ''}`)
  const viewport = page.locator('.scroll-contract-viewport')
  const gap = () => viewport.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await page.getByRole('button', { name: 'Read earlier', exact: true }).click()
  await expect(viewport.locator('.message-space-windowed')).toHaveCount(1)
  await expect(viewport.getByText('Row 1', { exact: true })).toBeInViewport()
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  await expect.poll(gap).toBeGreaterThan(100)
  await page.getByRole('button', { name: 'Jump with an ignored end write', exact: true }).click()
  const attempts = page.getByTestId('end-attempts')
  await expect.poll(async () => Number(await attempts.textContent())).toBeGreaterThan(0)
  await expect(viewport).toHaveAttribute('aria-busy', 'false')
  if (interrupted) {
    await expect(page.getByTestId('following')).toHaveText('false')
    await expect(page.getByTestId('jump-visible')).toHaveText('true')
    await expect(attempts).toHaveText('1')
    await expect(viewport.getByText('Row 1', { exact: true })).toBeInViewport()
  } else {
    await expect.poll(gap).toBeLessThanOrEqual(3)
    await expect.poll(async () => Number(await attempts.textContent())).toBeGreaterThan(1)
    await expect(page.getByTestId('following')).toHaveText('true')
    await expect(page.getByTestId('jump-visible')).toHaveText('false')
  }
})

test('layout notifications between input and scrolling cannot restore bottom following', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'deferred-input', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 20 }, (_, index) => ({
    id: `deferred-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `Retained paragraph ${index + 1}.\n\n` + 'Read without being pulled to the bottom.\n\n'.repeat(4), createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })), { messages })
  const scroller = page.locator('.messages')
  await expect(page.getByText('Retained paragraph 20.', { exact: true })).toBeVisible()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  // A wheel handler can run before Chromium applies the
  // movement. Let those Vue/layout notifications run at the old bottom.
  await scroller.evaluate(async element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -300 }))
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    element.scrollTop = (element.scrollHeight - element.clientHeight) * .6
  })
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(jump).toBeVisible()
  await page.waitForTimeout(250)
  const before = await scrollPosition(page)
  const reply: Message = { id: 'deferred-reply', sequence: 21, runId, role: 'assistant', content: 'Reply received while browsing.', createdAt }
  fixture.messages.push(reply)
  fixture.append('message', reply)
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '21')
  await expect(jump).toBeVisible()
  expect(Math.abs(await scrollPosition(page) - before)).toBeLessThanOrEqual(3)
  await jump.click()
  await expect(page.getByText(reply.content, { exact: true })).toBeVisible()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  expect(fixture.unexpected).toEqual([])
})

test('jump to latest survives offset corrections without a total height change', { tag: '@responsive' }, async ({ page, mockOrigin }, testInfo) => {
  const runId = 'jump-measurement', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 60 }, (_, index) => ({
    id: `measurement-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `History ${index + 1}.\n\n` + 'A paragraph whose height can change after loading.\n\n'.repeat(4), createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })), { messages })
  const scroller = page.locator('.messages')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await scrollToConversationEntry(page, '[data-display-key="measurement-48"]', 49)
  await scrollConversationTo(page, .35)
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(jump).toBeVisible()
  await page.waitForTimeout(200)
  // Let rows on both sides of the viewport finish their first measurement
  // before moving paragraphs between them during the click.
  await scroller.evaluate(element => { element.scrollTop = element.scrollHeight * .6 })
  await page.waitForTimeout(250)
  await scroller.evaluate(element => {
    const top = element.getBoundingClientRect().top
    const rows = [...element.querySelectorAll<HTMLElement>('.message-row.assistant')]
    if (!rows.some(row => row.getBoundingClientRect().bottom < top)) {
      const first = rows[0]!
      element.scrollTop += first.getBoundingClientRect().bottom - top + 10
    }
  })
  await page.waitForTimeout(250)
  await jump.evaluate(button => {
    button.addEventListener('click', () => {
      const scroller = document.querySelector<HTMLElement>('.messages')!
      const top = scroller.getBoundingClientRect().top
      const rows = [...scroller.querySelectorAll<HTMLElement>('.message-row.assistant')]
      const above = rows.filter(row => row.getBoundingClientRect().bottom < top).at(-1)?.querySelector('.markdown')
      const below = rows.find(row => row.getBoundingClientRect().top >= top)?.querySelector('.markdown')
      if (!above || !below) throw new Error('Expected history rows on both sides of the viewport')
      // Simulate late content measurements which cancel in aggregate. The
      // outer container does not resize, but above-viewport compensation
      // must not cancel the user's journey to the bottom.
      const before = above.getBoundingClientRect().height + below.getBoundingClientRect().height
      for (const paragraph of [...below.querySelectorAll('p')].slice(-3)) above.append(paragraph)
      scroller.dataset.measurementShift = String(above.getBoundingClientRect().height + below.getBoundingClientRect().height - before)
    }, { once: true, capture: true })
  })
  await jump.click()
  await expect(scroller).toHaveAttribute('data-measurement-shift', '0')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await page.waitForTimeout(200)
  expect(await distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(page.getByText('History 60.', { exact: true })).toBeVisible()
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('jump-latest-measurement.png'), animations: 'disabled' })
})

for (const input of ['wheel', 'keyboard', 'touch'] as const) test(`manual scrolling cancels a jump before a new reply changes the target (${input})`, { tag: input === 'touch' ? ['@responsive', '@mobile-only'] : '@responsive' }, async ({ page, mockOrigin, isMobile }) => {
  const touch = input === 'touch' ? await page.context().newCDPSession(page) : null
  const runId = 'interrupted-jump', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 30 }, (_, index) => ({
    id: `interrupt-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `Retained message ${index + 1}.\n\n` + 'Retained reading position.\n\n'.repeat(6), createdAt,
  }))
  const full = fullOutputText('Pending jump reply')
  const path = `/sessions/execution-session/runs/${runId}/model-output?turn=31`
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })),
    { messages, outputContents: { [path]: full } })
  const scroller = page.locator('.messages')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  // Prepare enough real history to exercise movement in both directions.
  await scrollToConversationEntry(page, '[data-display-key="interrupt-17"]', 18)
  await scrollConversationTo(page, .65)
  await expect.poll(() => distanceToLatest(page)).toBeGreaterThan(200)
  const pending: Message = { id: 'pending-interrupted-jump', sequence: 31, runId, role: 'assistant', content: 'Pending latest reply preview.',
    createdAt, outputTurn: 31, outputBytes: Buffer.byteLength(full) }
  const release = fixture.holdOutput(path)
  try {
    fixture.messages.push(pending)
    fixture.append('message', pending)
    await expect(scroller).toHaveAttribute('data-history-end', '31')
    await expect(scroller.locator('.message-row[data-timeline-sequence="31"]')).toHaveCount(0)
    await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
    // The short landscape viewport can finish a native snap on click. Keep
    // the destination unresolved so the gesture always interrupts a real jump.
    await expect(scroller).toHaveAttribute('aria-busy', 'true')
    await expect.poll(() => fixture.outputReads.some(read => read.startsWith(path))).toBe(true)
    await scroller.scrollIntoViewIfNeeded()
    const point = await scroller.evaluate(element => {
      const bounds = element.getBoundingClientRect(), parent = element.parentElement!.getBoundingClientRect()
      const top = Math.max(0, bounds.top, parent.top), bottom = Math.min(innerHeight, bounds.bottom, parent.bottom)
      const x = bounds.left + bounds.width * .25, y = top + (bottom - top) * .2
      return { x, y, span: Math.min(160, (bottom - y) * .8), hits: element.contains(document.elementFromPoint(x, y)) }
    })
    expect(point.hits, 'The gesture starts within the visible conversation scroller').toBe(true)
    const beforeInput = await scrollPosition(page)
    if (input === 'wheel') {
      await page.mouse.move(point.x, point.y)
      await page.mouse.wheel(0, -200)
    } else if (input === 'keyboard') {
      await scroller.evaluate(element => { (element as HTMLElement).tabIndex = 0; (element as HTMLElement).focus({ preventScroll: true }) })
      await page.keyboard.press('PageUp')
    } else {
      const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', offset = 0) => touch!.send('Input.dispatchTouchEvent', {
        type, touchPoints: type === 'touchEnd' ? [] : [{ x: point.x, y: point.y + offset, id: 1, radiusX: 1, radiusY: 1 }],
      })
      await send('touchStart')
      try {
        for (let step = 1; step <= 5; step++) await send('touchMove', point.span * step / 5)
        await expect.poll(() => scrollPosition(page)).toBeLessThan(beforeInput - 3)
        // Releasing the finger can start a native fling. Layout readiness
        // alone cannot tell us when it is safe to record the reading anchor.
        await scroller.evaluate(element => {
          element.addEventListener('scrollend', () => element.setAttribute('data-test-touch-scroll-ended', 'true'), { once: true })
        })
      } finally { await send('touchEnd'); await touch!.detach() }
      await expect(scroller).toHaveAttribute('data-test-touch-scroll-ended', 'true')
    }
    await expect.poll(() => scrollPosition(page)).toBeLessThan(beforeInput - 3)
    await expect(scroller).toHaveAttribute('aria-busy', 'false')
    const response = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/model-output')
      && new URL(response.url()).searchParams.get('turn') === '31' && response.ok())
    release()
    await response
    await expect(scroller).toHaveAttribute('data-history-loading', 'false')
  } finally { release() }
  await expect.poll(() => distanceToLatest(page)).toBeGreaterThan(3)
  await settleLayout(page)
  const anchor = await scroller.evaluate(element => {
    const top = element.getBoundingClientRect().top
    const row = [...element.querySelectorAll<HTMLElement>('.message-row')].find(row => row.getBoundingClientRect().bottom > top)!
    return { key: row.dataset.displayKey!, top: row.getBoundingClientRect().top - top }
  })
  const space = page.locator('.message-space')
  const retained = Number(await space.getAttribute('data-count'))
  const reply: Message = { id: 'after-interrupted-jump', sequence: 32, runId, role: 'assistant', content: 'A newer reply while reading history.', createdAt }
  fixture.messages.push(reply)
  fixture.append('message', reply)
  await expect(space).toHaveAttribute('data-count', String(retained + 1))
  await settleLayout(page)
  const top = await scroller.locator(`[data-display-key="${anchor.key}"]`).evaluate(element => element.getBoundingClientRect().top - element.closest('.messages')!.getBoundingClientRect().top)
  expect(Math.abs(top - anchor.top)).toBeLessThanOrEqual(3)
  await expect(page.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible()
  expect(fixture.unexpected).toEqual([])
})

test('jump to latest skips unrelated off-page executions @responsive', async ({ page, mockOrigin }) => {
  const runId = 'off-page-execution', createdAt = '2026-01-01T12:00:00Z'
  const user: Message = { id: 'off-page-user', sequence: 31, runId, role: 'user', content: 'Inspect source files.', createdAt }
  const events: StreamEvent[] = [{ sequence: 31, kind: 'message', createdAt, data: user },
    { sequence: 32, kind: 'tool', createdAt, data: { runId, taskId: 'main', status: 'succeeded', tool: { callId: 'off-page-read', name: 'read_file', summary: 'src/file.ts' }, content: 'Source preview.' } },
    { sequence: 33, kind: 'run_finished', createdAt, data: { runId, status: 'succeeded' } }]
  const history = (prefix: string, start: number) => Array.from({ length: 30 }, (_, index): Message => ({
    id: `${prefix}-${index}`, sequence: start + index, runId: `${prefix}-run-${index}`, role: 'assistant', content: `${prefix} reply ${index + 1}.`, createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin, events, { messages: [...history('Earlier', 1), user, ...history('Latest', 1000)] })
  await expect(page.getByText('Latest reply 30.', { exact: true })).toBeVisible()
  // A complete saved reply may start with a one-row opening window. Browse
  // enough of the latest page to get a real scroll range before jumping.
  const list = page.locator('.messages')
  for (let i = 0; i < 8; i++) {
    const previous = await list.getAttribute('data-render-start')
    const span = await list.evaluate(el => el.scrollHeight - el.clientHeight)
    await scrollConversationTo(page, 0)
    if (span > 30) break
    await expect.poll(() => list.getAttribute('data-render-start')).not.toBe(previous)
  }
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(jump).toBeVisible()
  await jump.click()
  await expect(page.getByText('Latest reply 30.', { exact: true })).toBeVisible()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  expect(fixture.overviewReads.some(path => path.includes('/runs/off-page-execution/'))).toBe(false)
  expect(fixture.unexpected).toEqual([])
})

test('a burst of replies leaves offscreen Markdown unmounted until needed', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'viewport-burst', createdAt = '2026-01-01T12:00:00Z'
  const message = (sequence: number, role: Message['role'] = 'assistant'): Message => ({
    id: `${runId}-${sequence}`, runId, sequence, role, createdAt,
    content: `### Progress ${sequence}\n\n` + ('Some **formatted** text, with `code` and a [link](#details).\n\n- First item\n- Second item\n\n').repeat(8),
  })
  const messages = Array.from({ length: 42 }, (_, index) => message(index + 1, index === 41 ? 'user' : 'assistant'))
  const events: StreamEvent[] = messages.map(data => ({ sequence: data.sequence, kind: 'message', createdAt, data }))
  events.push({ sequence: 43, kind: 'model_request', createdAt, data: { runId, taskId: 'main', turn: 1, provider: 'openai-chat', id: 'replay-model' } })
  const fixture = await mockExecution(page, mockOrigin, events, { messages })
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.sender-card .conversation-execution')).toContainText('Waiting for model response')
  const append = (after: number) => {
    for (let sequence = after; sequence < after + 24; sequence++) {
      const row = message(sequence)
      fixture.messages.push(row)
      fixture.append('message', row)
    }
  }
  append(44)
  await expect(list).toHaveAttribute('data-history-end', '67')
  await expect(list.locator('[data-timeline-sequence="67"]')).toBeVisible()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  expect(await list.locator('.message-row').count()).toBeLessThan(24)
  await scrollConversationTo(page, 0)
  await expect(page.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible()
  append(68)
  await expect(list).toHaveAttribute('data-history-end', '91')
  await expect(list.locator('[data-timeline-sequence="91"]')).toHaveCount(0)
  await expect(page.locator('.sender-card .conversation-execution')).toContainText('Waiting for model response')
  expect(fixture.unexpected).toEqual([])
})

test('receiving a new reply retains the continuous history and reading position', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'reading-run', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 20 }, (_, index) => ({
    id: `reading-${index}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user',
    content: `Reading message ${index + 1}.\n\n` + 'Keep this paragraph in view while another reply arrives.\n'.repeat(6), createdAt,
  }))
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })), { messages })
  const scroller = page.locator('.messages')
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '20')
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  await scroller.evaluate(async element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    element.scrollTop = (element.scrollHeight - element.clientHeight) * .45
    element.dispatchEvent(new Event('scroll'))
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  // A held gesture may show estimated placeholders. Capture actual readable
  // content after it settles; native-scrollbar coverage checks the held phase.
  // Cached rows can be readable while wheel ownership still pauses geometry.
  // This case observes reading after the gesture; held gestures are covered above.
  await page.waitForTimeout(220)
  const anchor = await scroller.evaluate(element => {
    const viewport = element.getBoundingClientRect()
    const row = [...element.querySelectorAll<HTMLElement>('.message-row')].find(row => row.getBoundingClientRect().bottom > viewport.top)!
    return { key: row.dataset.displayKey!, top: row.getBoundingClientRect().top }
  })
  const reply: Message = { id: 'reading-20', sequence: 21, runId, role: 'assistant', content: 'A new reply after the threshold.', createdAt }
  fixture.messages.push(reply)
  fixture.session.executing = false
  fixture.append('run_finished', { runId, status: 'succeeded', message: reply })
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '21')
  const retained = page.locator('.message-row')
  await expect.poll(() => retained.evaluateAll((rows, key) => rows.some(row => (row as HTMLElement).dataset.displayKey === key), anchor.key)).toBe(true)
  const top = await scroller.evaluate((element, key) => [...element.querySelectorAll<HTMLElement>('.message-row')].find(row => row.dataset.displayKey === key)!.getBoundingClientRect().top, anchor.key)
  expect(Math.abs(top - anchor.top), 'A new reply must preserve the history page being read').toBeLessThanOrEqual(3)
  expect(fixture.unexpected).toEqual([])
})

for (const count of [20, 64]) for (const sliver of [false, true]) test(`a late body does not displace its reading row between paints (${count} rows, ${sliver ? 'loader partly visible' : 'above viewport'})`, { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'late-reading-body', createdAt = '2026-01-01T12:00:00Z', cold = 5
  const full = 'Expanded earlier reply.\n\n' + ('A full saved paragraph. '.repeat(10) + '\n\n').repeat(16)
  const path = `/sessions/execution-session/runs/${runId}/model-output?turn=1`
  const messages: Message[] = Array.from({ length: count }, (_, index) => ({
    id: `reading-${index+1}`, sequence: index+1, runId, role: index ? 'assistant' : 'user', createdAt,
    ...(index+1 === cold ? { outputTurn: 1, outputBytes: Buffer.byteLength(full), content: 'Preview of the earlier reply.' }
      : { content: `Saved reading row ${index+1}.\n\n` + 'Read the rest of this short paragraph.\n\n'.repeat(index % 4 + 2) }),
  }))
  const events: StreamEvent[] = messages.map(data => ({ sequence: data.sequence, kind: 'message', data, createdAt }))
  events.push({ sequence: count+1, kind: 'run_finished', createdAt, data: { runId, status: 'succeeded' } })
  let release!: () => void
  const held = new Promise<void>(ok => { release = ok })
  const fixture = await mockExecution(page, mockOrigin, events, { messages, outputContents: { [path]: full }, outputGates: { [path]: held } })
  const list = page.locator('.messages')
  let report
  try {
    if (count > 32) await scrollToConversationEntry(page, '.message-row[data-timeline-sequence="1"]', 1)
    await scrollToConversationEntry(page, `.message-row[data-timeline-sequence="${cold}"]`, cold)
    await expect.poll(() => fixture.outputReads.some(read => read.startsWith(path))).toBe(true)
    await expect(list.locator('.message-space-windowed')).toHaveCount(count > 32 ? 1 : 0)
    await list.evaluate((el, { seq, sliver }) => {
      const below = el.querySelector(`[data-timeline-sequence="${seq+1}"]`)!.getBoundingClientRect()
      const offset = el.scrollTop + below.top - el.getBoundingClientRect().top + (sliver ? -14 : 13)
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: 1 }))
      el.scrollTop = offset
      el.dispatchEvent(new Event('scroll'))
    }, { seq: cold, sliver })
    // Let the ownership timer settle before injecting a background response.
    // This waits for the row to release the controller's measured height.
    await expect.poll(() => list.locator(`[data-timeline-sequence="${cold+1}"]`).evaluate(el => (el as HTMLElement).style.height)).toBe('')
    const bounds = await list.evaluate((el, seq) => ({
      top: el.getBoundingClientRect().top, precedingBottom: el.querySelector(`[data-timeline-sequence="${seq}"]`)!.getBoundingClientRect().bottom,
    }), cold)
    expect(bounds.precedingBottom > bounds.top).toBe(sliver)
    await list.evaluate((el, seq) => {
      const rect = (offset: number) => el.querySelector(`[data-timeline-sequence="${seq+offset}"]`)?.getBoundingClientRect()
      const before = rect(1)!.top - el.getBoundingClientRect().top
      const height = rect(0)!.height
      let finished = false, resized = false, worst = 0, lost = 0
      const sample = () => {
        if (finished) return
        const below = rect(1), above = rect(0)
        resized ||= !!above && above.height > height+40
        if (!below) lost++
        else worst = Math.max(worst, Math.abs(below.top - el.getBoundingClientRect().top - before))
        requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
      Object.assign(el, { stopReadingProbe: () => { finished = true; return { worst, lost, resized } } })
    }, cold)
    release()
    await expect(list).toHaveAttribute('data-history-loading', 'false')
    await settleLayout(page)
    report = await list.evaluate(el => (el as unknown as { stopReadingProbe(): { worst:number; lost:number; resized:boolean } }).stopReadingProbe())
  } finally { release() }
  expect(report).toMatchObject({ resized: true, lost: 0 })
  expect(report!.worst, 'Keep the same row at the same offset throughout remeasurement').toBeLessThanOrEqual(3)
  expect(fixture.unexpected).toEqual([])
})

test('fast touch scroll previews the destination and restores its full rows', { tag: ['@responsive', '@mobile-only'] }, async ({ page, mockOrigin }) => {
  const runId = 'fast-touch', createdAt = '2026-01-01T12:00:00Z'
  const messages: Message[] = Array.from({ length: 64 }, (_, index) => ({ id: `touch-fast-${index}`, sequence: index + 1, runId,
    role: index ? 'assistant' : 'user', createdAt, content: `Swipe marker ${index + 1}.\n\n` + 'A paragraph to read after slowing down.\n\n'.repeat(3) }))
  await mockExecution(page, mockOrigin, messages.map(data => ({ sequence: data.sequence, kind: 'message', createdAt, data })), { messages })
  await scrollToConversationEntry(page, '.message-row[data-timeline-sequence="1"]', 1)
  const list = page.locator('.messages')
  await scrollConversationTo(page, .35)
  await expect(list.locator('.timeline-seek-preview')).toHaveCount(0)
  const view = (await list.boundingBox())!, before = await scrollPosition(page)
  await list.evaluate(el => {
    // Keep native scrolling, but give each delivered scroll sample a fixed
    // frame time so the runner's CDP latency does not set the swipe speed.
    const ownNow = Object.getOwnPropertyDescriptor(performance, 'now')
    let frameTime = performance.now(), offset = el.scrollTop, samples = 0
    const moved = (event: Event) => {
      if (!event.isTrusted || offset === el.scrollTop) return
      offset = el.scrollTop
      frameTime += 16
      el.setAttribute('data-touch-scroll-samples', String(++samples))
    }
    Object.defineProperty(performance, 'now', { value: () => frameTime, configurable: true })
    el.addEventListener('scroll', moved, true)
    Object.assign(el, { finishSwipeCheck: () => {
      el.removeEventListener('scroll', moved, true)
      if (ownNow) Object.defineProperty(performance, 'now', ownNow)
      else Reflect.deleteProperty(performance, 'now')
    } })

    const watch = new MutationObserver(() => {
      const view = el.getBoundingClientRect()
      if ([...el.querySelectorAll('.timeline-seek-preview')].some(row => {
        const rect = row.getBoundingClientRect()
        return rect.top < view.bottom && rect.bottom > view.top && row.textContent?.includes('Swipe marker')
      })) {
        el.setAttribute('data-touch-preview-seen', '')
        watch.disconnect()
      }
    })
    watch.observe(el, { childList: true, subtree: true })
  })
  const cdp = await page.context().newCDPSession(page)
  const point = (fraction: number) => [{ x: view.x + view.width / 2, y: view.y + view.height * fraction }]
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(.91) })
    // Chromium can consume the first move to recognize a pan, before it emits a scroll sample.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(.78) })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(.57) })
    await expect(list).toHaveAttribute('data-touch-scroll-samples', /^[1-9]\d*$/)
    const first = await scrollPosition(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(.07) })
    await expect.poll(() => scrollPosition(page)).toBeGreaterThan(Math.max(first + view.height / 4, before + view.height / 3))
    await expect(list).toHaveAttribute('data-touch-preview-seen', '')
  } finally {
    try { await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) }
    finally { await list.evaluate(el => (el as unknown as { finishSwipeCheck(): void }).finishSwipeCheck()) }
  }
  await expect(list.locator('.timeline-seek-preview')).toHaveCount(0)
  await expect.poll(() => list.evaluate(el => [...el.querySelectorAll('.message-row article')].some(row => {
    const view = el.getBoundingClientRect(), box = row.getBoundingClientRect()
    return box.bottom > view.top && box.top < view.bottom && row.textContent?.includes('Swipe marker')
  }))).toBe(true)
})

test('rapid scrolling remains usable while a cold body and a new reply arrive @responsive', async ({ page, mockOrigin }, testInfo) => {
  const runId = 'viewport-loading', createdAt = '2026-01-01T12:00:00Z'
  const full = fullOutputText('Cold destination')
  const path = `/sessions/execution-session/runs/${runId}/model-output?turn=1`
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const messages: Message[] = Array.from({ length: 20 }, (_, index) => ({
    id: `viewport-${index}`, sequence: index * 11 + 1, runId, role: index ? 'assistant' : 'user', createdAt,
    ...(index === 3 ? { outputTurn: 1, outputBytes: Buffer.byteLength(full) } : {}),
    content: `Retained message ${index + 1}.\n\n` + 'A complete paragraph to read at the destination.\n\n'.repeat(12),
  }))
  const events: StreamEvent[] = messages.flatMap(message => [{ sequence: message.sequence, kind: 'message', createdAt, data: message },
    // Keep interleaved rows without making the anchor race depend on
    // navigating hundreds of unrelated steps in the shortest viewport.
    ...Array.from({ length: 2 }, (_, index) => ({ sequence: message.sequence + index + 1, kind: 'tool', createdAt,
      data: { runId, taskId: 'main', status: 'succeeded', tool: { callId: `viewport-tool-${message.id}-${index}`, name: 'read_file', summary: `src/file-${message.id}-${index}.ts` }, content: 'Complete source output.' } })),
  ])
  const fixture = await mockExecution(page, mockOrigin, events, { messages, outputContents: { [path]: full }, outputGates: { [path]: gate } })
  const scroller = page.locator('.messages'), loader = page.locator('.history-loading')
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  const width = await scroller.evaluate(element => element.clientWidth)
  const reply: Message = { id: 'viewport-new', sequence: events.at(-1)!.sequence + 1, runId, role: 'assistant', createdAt, content: 'Reply received during rapid scrolling.' }
  let anchor: { key: string; top: number } | undefined
  try {
    expect(fixture.outputReads).toEqual([])
    const cold = await scrollToConversationEntry(page, `.message-row[data-timeline-sequence="${messages[3]!.sequence}"]`, messages[3]!.sequence)
    await cold.evaluate(row => {
      const list = row.closest('.messages')!
      const destination = list.scrollTop + row.getBoundingClientRect().top - list.getBoundingClientRect().top
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
      list.scrollTop = destination
      list.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(() => fixture.outputReads.some(read => read.startsWith(path))).toBe(true)
    await expect(cold.locator('.message-output-loading')).toBeInViewport()
    await expect(scroller).toHaveCSS('overflow-y', 'auto')
    await expect(loader).toHaveCount(0)
    const before = await scrollPosition(page)
    await scrollConversationTo(page, .65)
    await expect.poll(() => scrollPosition(page)).toBeGreaterThan(before)
    anchor = await scroller.evaluate(element => {
      const top = element.getBoundingClientRect().top
      const row = Array.from(element.querySelectorAll<HTMLElement>('[data-timeline-key]'))
        .map(row => ({ key: row.dataset.timelineKey!, rect: row.getBoundingClientRect() }))
        .filter(row => row.rect.bottom > top && row.rect.top < top + element.clientHeight)
        .sort((a, b) => a.rect.top - b.rect.top)[0]!
      return { key: row.key, top: row.rect.top - top }
    })
    fixture.messages.push(reply); fixture.append('message', reply)
  } finally { release() }
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  await expect(loader).toHaveCount(0)
  expect(await scroller.evaluate(element => element.clientWidth)).toBe(width)
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '21')
  await expect(scroller).toHaveAttribute('data-history-loading', 'false')
  await expect.poll(() => scroller.evaluate((element, anchor) => {
    const row = Array.from(element.querySelectorAll<HTMLElement>('[data-timeline-key]')).find(item => item.dataset.timelineKey === anchor.key)
    return row ? Math.abs(row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.top) : Infinity
  }, anchor!), { message: 'A late response above the current viewport preserves its readable row' }).toBeLessThanOrEqual(3)
  await page.screenshot({ path: testInfo.outputPath('prepared-scroll-destination.png'), animations: 'disabled' })
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await expect(page.getByText(reply.content, { exact: true })).toBeVisible()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(loader).toHaveCount(0)
  // Following a new live reply must not blank the prepared conversation.
  await page.evaluate(() => {
    const observer = new MutationObserver(records => {
      if (records.some(record => [...record.addedNodes].some(node => node instanceof Element && (node.matches('.history-loading') || node.querySelector('.history-loading'))))) document.body.dataset.unexpectedHistoryLoader = 'true'
    })
    observer.observe(document.querySelector('.conversation-history')!, { childList: true, subtree: true })
  })
  const latest: Message = { ...reply, id: 'viewport-live', sequence: reply.sequence + 1, content: 'A live reply keeps the conversation visible.' }
  fixture.messages.push(latest)
  fixture.append('message', latest)
  await expect(page.getByText(latest.content, { exact: true })).toBeVisible()
  await expect(page.locator('body')).not.toHaveAttribute('data-unexpected-history-loader', 'true')
  expect(fixture.unexpected).toEqual([])
})

test('earlier history shows a row-local loader and a failed body read exposes Retry @responsive', async ({ page, mockOrigin }) => {
  const runId = 'earlier-loading', createdAt = '2026-01-01T12:00:00Z'
  const full = fullOutputText('Earlier body')
  const messages: Message[] = Array.from({ length: 60 }, (_, index) => ({
    id: `earlier-${index + 1}`, sequence: index + 1, runId, role: index ? 'assistant' : 'user', createdAt,
    content: `Retained message ${index + 1}.\n\n` + 'A retained paragraph.\n\n'.repeat(3),
    ...(index === 39 ? { outputTurn: 40, outputBytes: Buffer.byteLength(full) } : {}),
  }))
  const path = `/sessions/execution-session/runs/${runId}/model-output?turn=40`
  const fixture = await mockExecution(page, mockOrigin, messages.map(message => ({ sequence: message.sequence, kind: 'message', createdAt, data: message })),
    { messages, outputContents: { [path]: full }, outputFailures: { [path]: 1 } })
  const release = fixture.holdOutput(path)
  const scroller = page.locator('.messages'), loader = page.locator('.history-loading')
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  try {
    const row = await scrollToConversationEntry(page, '.message-row[data-timeline-sequence="40"]', 40)
    await expect.poll(() => fixture.outputReads.some(read => read.startsWith(path))).toBe(true)
    await expect(row.locator('.message-output-loading')).toBeVisible()
    await expect(scroller).toHaveCSS('overflow-y', 'auto')
    release()
    await expect(loader).toHaveCount(0)
    await expect(scroller).toHaveAttribute('aria-busy', 'false')
    await expect(row.locator('.message-output-error')).toBeVisible()
    await expect(row).toBeInViewport()
    await row.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(row.locator('.message-output-error')).toHaveCount(0)
    await expect(row).toContainText('Earlier body ending — 完整输出 ✅.')
    expect(fixture.outputReads.filter(read => read.startsWith(path))).toHaveLength(2)
    await expect(loader).toHaveCount(0)
    expect(fixture.unexpected).toEqual([])
  } finally { release() }
})

test('historical full text is prepared before display and revisiting does not refetch it @responsive', async ({ page, mockOrigin }) => {
  const events = hydrationEvents()
  const ownRequest = 'Please compare these findings. ' + 'Retain this complete user detail. '.repeat(320) + 'User message ending.'
  const sentText = 'Quote 1 · Quoted reply · #7 · 2026-01-01T11:59:00.000Z\n> Quoted context must not replace my question.\n\n' + ownRequest
  events[0]!.data.content = sentText
  events[0]!.data.imageCount = 1
  const imagePath = '/sessions/execution-session/messages/hydration-user/images/0'
  const imageContents = { [imagePath]: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lN8AAAAASUVORK5CYII=', 'base64') }
  const attachmentRefs = {
    '/sessions/execution-session/messages/hydration-user/attachments': [{ hash: 'a'.repeat(64), mediaType: 'image/png', name: 'fixture.png', bytes: imageContents[imagePath].length }],
  }
  const runId = events[0].data.runId as string
  const full = fullOutputText('Prepared historical reply')
  const reply: Message = { id: 'prepared-reply', sequence: events.at(-1)!.sequence + 1, runId, role: 'assistant', content: 'Short preview.', outputTurn: 3, outputBytes: Buffer.byteLength(full), createdAt: '2026-01-01T12:04:00Z' }
  events.push({ sequence: reply.sequence, kind: 'run_finished', data: { runId, status: 'succeeded', message: reply } })
  const path = `/sessions/execution-session/runs/${runId}/model-output?turn=3`
  let releaseOutput!: () => void
  const gate = new Promise<void>(resolve => { releaseOutput = resolve })
  // Hold the full body from before navigation until the loading state is observed.
  const fixture = await (async () => {
    try {
      const result = await mockExecution(page, mockOrigin, events, { messages: [events[0].data, reply], imageContents, attachmentRefs, outputContents: { [path]: full }, outputGates: { [path]: gate }, historyDelayMs: 250, indexDelayMs: 350 })
      await expect.poll(() => result.outputReads.some(read => read.startsWith(path))).toBe(true)
      await expect(page.locator('.history-loading')).toBeVisible()
      await expect(page.locator('article.assistant')).not.toBeVisible()
      return result
    } finally {
      releaseOutput()
    }
  })()
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByText('Prepared historical reply ending — 完整输出 ✅.', { exact: true })).toBeVisible()
  const recent = page.locator('.conversation-recent-message')
  await expect(recent).toBeVisible()
  await expect(recent.locator('.recent-sent-preview')).toContainText('Please compare these findings.')
  await expect(recent.locator('.recent-sent-preview')).not.toContainText('Quoted context')
  const referenceGeometry = await recent.evaluate(element => {
    const box = element.getBoundingClientRect()
    const heading = element.closest('.conversation-header')!.querySelector('.conversation-heading')!.getBoundingClientRect()
    return { x: box.x, right: box.right, top: box.top, bottom: box.bottom, height: box.height, headingTop: heading.top, headingBottom: heading.bottom,
      previewShown: getComputedStyle(element.querySelector('.recent-sent-preview')!).display !== 'none' }
  })
  expect(referenceGeometry.x).toBeGreaterThanOrEqual(0)
  expect(referenceGeometry.right).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
  if (page.viewportSize()!.height <= 520) {
    expect(referenceGeometry.previewShown).toBe(false)
    expect(Math.abs(referenceGeometry.top - referenceGeometry.headingTop)).toBeLessThanOrEqual(16)
  } else {
    expect(referenceGeometry.previewShown).toBe(true)
    expect(referenceGeometry.top).toBeGreaterThanOrEqual(referenceGeometry.headingBottom)
    expect(referenceGeometry.height).toBeLessThanOrEqual(48)
  }
  // The first readable reply can be shown before its trace index is ready.
  // Set the no-extra-reads baseline after that initial demand, not on the first paint.
  await expect.poll(() => fixture.historyPages.length).toBe(2)
  await expect.poll(() => fixture.overviewReads.length).toBe(1)
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  const originalReads = { history: fixture.historyPages.length, outputs: fixture.outputReads.length, overview: fixture.overviewReads.length }
  const originalPosition = await page.locator('.messages').evaluate(element => element.scrollTop)
  await recent.getByRole('button', { name: 'View sent message', exact: true }).click()
  const detail = page.locator('.recent-sent-detail')
  await expect(detail).toContainText('User message ending.')
  await expect(detail).toContainText('Quoted context must not replace my question.')
  expect(await detail.locator('.markdown').evaluate(element => element.textContent!.length)).toBeGreaterThan(8192)
  const detailBox = (await detail.boundingBox())!
  expect(detailBox.x).toBeGreaterThanOrEqual(-1)
  expect(detailBox.x + detailBox.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
  expect(detailBox.y + detailBox.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1)
  await detail.locator('.recent-sent-original').evaluate(element => { element.scrollTop = element.scrollHeight })
  const image = detail.locator('.message-file[data-file-kind="image"] .message-file-thumbnail')
  await expect(image).toHaveCount(1)
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  expect(fixture.imageReads).toContain(imagePath)
  await expect(page.locator('.medium-zoom-overlay')).toHaveCount(0)
  expect(await page.locator('.messages').evaluate(element => element.scrollTop)).toBe(originalPosition)
  expect({ history: fixture.historyPages.length, outputs: fixture.outputReads.length, overview: fixture.overviewReads.length }).toEqual(originalReads)
  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await recent.getByRole('button', { name: 'View sent message', exact: true }).click()
  await detail.getByRole('button', { name: 'Go to sent message', exact: true }).click()
  await expect(page.locator('.message-row.user')).toBeVisible()
  await expect(recent).toHaveCount(0)
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await expect(recent).toBeVisible()
  const reads = { history: fixture.historyPages.length, outputs: fixture.outputReads.length, overview: fixture.overviewReads.length }
  const heights: number[] = []
  for (const fraction of [0, .25, .5, .75, 1, .5, 0, 1]) {
    heights.push(await page.locator('.messages').evaluate((element, fraction) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: fraction ? 100 : -100 }))
      element.scrollTop = (element.scrollHeight - element.clientHeight) * fraction
      return element.scrollHeight
    }, fraction))
    await page.waitForTimeout(60)
  }
  await expect(recent).toBeVisible()
  expect(heights.every(height => height > 0)).toBe(true)
  expect({ history: fixture.historyPages.length, outputs: fixture.outputReads.length, overview: fixture.overviewReads.length }).toEqual(reads)
  fixture.messages[0]!.content = ''
  await page.reload()
  await expect(recent).toBeVisible()
  await expect(recent.locator('.recent-sent-preview')).toHaveText('Attached image × 1')
  await recent.getByRole('button', { name: 'View sent message', exact: true }).click()
  await expect(detail.locator('.message-file[data-file-kind="image"] .message-file-thumbnail')).toHaveCount(1)
  await expect(detail.locator('.markdown')).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test('current action, timing and internal planning survive live work and reload', { tag: '@smoke' }, async ({ page, mockOrigin }, testInfo) => {
  const source = independentWindowEvents()
  const runId = source[0].data.runId as string
  source.push({ sequence: source.at(-1)!.sequence + 1, kind: 'checklist', createdAt: source.at(-1)!.createdAt, data: { runId, items: initialChecklist } })
  const fixture = await mockExecution(page, mockOrigin, source)
  const dock = page.locator('.conversation-execution')
  const checklist = page.locator('.conversation-checklist')
  const entry = page.locator('.conversation-header .checklist-trigger')
  await expect(checklist).toHaveCount(0)
  const assertDock = async () => {
    await expect(dock).toBeVisible()
    await expect(dock.locator('.conversation-execution-current .conversation-execution-elapsed')).toHaveCount(0)
    const metadata = dock.locator('.conversation-execution-metadata')
    await expect(metadata.locator('.conversation-execution-elapsed')).not.toBeEmpty()
    const timing = await metadata.evaluate(element => {
      const elapsed = element.querySelector('.conversation-execution-elapsed')!
      const activity = element.querySelector('.trace-last-activity')!
      const left = elapsed.getBoundingClientRect(), right = activity.getBoundingClientRect()
      return { ordered: !!(elapsed.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING),
        elapsedRight: left.right, activityLeft: right.left, topDifference: Math.abs(left.top - right.top) }
    })
    expect(timing.ordered).toBe(true)
    if (page.viewportSize()!.width >= 800) {
      expect(timing.elapsedRight).toBeLessThanOrEqual(timing.activityLeft + 1)
      expect(timing.topDifference).toBeLessThanOrEqual(1)
    }
    await expect(entry).toHaveCount(0)
    await expect(checklist).toHaveCount(0)
    expect(await dock.evaluate(element => !!element.closest('.messages'))).toBe(false)
    const geometry = await dock.evaluate(element => {
      const sender = document.querySelector('.sender-card')!
      const card = sender.getBoundingClientRect(), status = element.getBoundingClientRect()
      const input = sender.querySelector('.ui-sender-content')!.getBoundingClientRect()
      const header = sender.querySelector('.sender-status')?.getBoundingClientRect()
      return { inside: sender.contains(element), top: status.top, bottom: status.bottom, left: status.left, right: status.right,
        cardTop: card.top, cardLeft: card.left, cardRight: card.right, inputTop: input.top, headerBottom: header?.bottom, height: innerHeight }
    })
    expect(geometry.inside, 'Execution status shares the composer card rather than floating outside it').toBe(true)
    expect(geometry.top).toBeGreaterThanOrEqual(geometry.cardTop)
    expect(geometry.left).toBeGreaterThan(geometry.cardLeft)
    expect(geometry.right).toBeLessThan(geometry.cardRight)
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.inputTop)
    expect(Math.abs(geometry.inputTop - geometry.headerBottom!)).toBeLessThanOrEqual(1)
    expect(geometry.bottom).toBeLessThan(geometry.height)
  }
  fixture.append('model_request', { taskId: 'main', turn: 5, provider: 'openai-chat', id: 'gpt-6-astra' })
  await assertDock()
  const original = page.locator('.conversation-recent-message')
  await original.getByRole('button', { name: 'View sent message', exact: true }).click()
  fixture.append('tool', { taskId: 'main', status: 'started', tool: { callId: 'long-action', name: 'shell', summary: 'Build project', input: { command: 'make build' } } })
  await expect(page.locator('.recent-sent-detail')).toBeVisible()
  await expect(page.locator('.recent-sent-detail')).toContainText('Inspect synthetic source with independent delegated agents.')
  await page.keyboard.press('Escape')
  expect(fixture.session.executing).toBe(true)
  await expect(dock).toContainText('make build')
  await expect(dock.locator('time')).toHaveAttribute('datetime', fixture.events.at(-1)!.createdAt!)
  await page.locator('.messages').evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll')) })
  await assertDock()
  await page.screenshot({ path: testInfo.outputPath('current-execution-dock.png'), animations: 'disabled' })
  await page.reload()
  await expect(dock).toContainText('make build')
  await assertDock()
  fixture.session.executing = false
  fixture.append('run_finished', { status: 'succeeded' })
  await expect(dock).toHaveCount(0)
  await expect(page.locator('.sender-status')).toHaveCount(0)
  await expect(entry).toHaveCount(0)
  await expect(page.locator('.conversation-column > .conversation-checklist')).toHaveCount(0)
  await expect(page.locator('.messages [data-checklist-summary]')).toHaveCount(0)
  await expect(checklist).toHaveCount(0)
  await expect(page.locator('.run-trace')).toHaveAttribute('data-run-status', 'succeeded')
  await page.reload()
  await expect(dock).toHaveCount(0)
  await expect(entry).toHaveCount(0)
  await expect(page.locator('.conversation-column > .conversation-checklist')).toHaveCount(0)
  await expect(page.locator('.messages [data-checklist-summary]')).toHaveCount(0)
  await expect(checklist).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test('a running command exposes details only when there is something to read @responsive', async ({ page, mockOrigin }) => {
  const events = hydrationEvents().slice(0, 2), runId = events[0].data.runId as string
  const fixture = await mockExecution(page, mockOrigin, events)
  const tool = { callId: 'live-command', name: 'shell', input: { command: 'make build', directory: '/synthetic/source', timeoutSeconds: 30 } }
  fixture.append('tool', { status: 'started', tool: { callId: tool.callId, name: tool.name } })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  const title = nodeTitle(trace, runId, 'tool/main/live-command')
  const row = stepNode(title)
  const disclosure = row.locator('button.ui-thought-chain-node-header')
  await expect(title).toBeVisible()
  await expect(row).toHaveClass(/ui-thought-chain-node-loading/)
  await expect(disclosure).toHaveCount(0)
  await expect(row.locator('.trace-step-details')).toHaveCount(0)

  fixture.append('tool', { status: 'running', tool })
  await expect(title).toContainText(tool.input.command)
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
  await expect(row.locator('.trace-step-details')).toHaveCount(0)
  await disclosure.click()
  await expect(row.locator('.trace-input-full')).toHaveText(tool.input.command)
  fixture.append('tool', { status: 'running', tool, content: 'Compiling frontend.' })
  await expect(row.locator('.tool-outputs')).toContainText('Compiling frontend.')
  expect(fixture.outputReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('stopping a run keeps internal plans out of the UI before and after reload @responsive', async ({page,mockOrigin}) => {
 const events=agentIdentityEvents(), runId=events[0].data.runId as string
 events.push({sequence:events.at(-1)!.sequence+1,kind:'checklist',data:{runId,items:initialChecklist}})
 const fixture=await mockExecution(page,mockOrigin,events)
 const trace=page.locator(`.run-trace[data-run-id="${runId}"]`)
 await expect(trace).toHaveAttribute('data-run-status','active')
 await expect(page.locator('.checklist-trigger, .conversation-checklist, [data-checklist-summary]')).toHaveCount(0)
 fixture.session.executing=false
 fixture.append('agent_task',{taskId:'main',task:{id:'main',title:'Main task',status:'canceled'}})
 fixture.append('run_finished',{status:'canceled'})
 for(let pass=0;pass<2;pass++) {
  await expect(trace).toHaveAttribute('data-run-status','canceled')
  await expect(page.locator('.checklist-trigger, .conversation-checklist, [data-checklist-summary]')).toHaveCount(0)
  await scrollToTraceStep(page, trace, runId, 'tool/main/read-main')
  await expect(trace.locator('.trace-steps')).toHaveAttribute('data-step-count', '7')
  if(pass===0) await page.reload()
 }
 expect(fixture.events.find(e=>e.kind==='checklist')!.data.items).toEqual(initialChecklist)
 expect(fixture.unexpected).toEqual([])
})

test('new runs keep earlier and current internal plans out of chat and tool details @responsive', async ({page,mockOrigin}) => {
 const events=hydrationEvents().slice(0,2),runId=events[0].data.runId as string
 const tool={callId:'private-plan',name:'update_checklist',summary:'Private plan'}
 events.push({sequence:3,kind:'tool',data:{runId,status:'started',tool}})
 events.push({sequence:4,kind:'checklist',data:{runId,items:initialChecklist}})
 events.push({sequence:5,kind:'tool',data:{runId,status:'succeeded',tool,content:JSON.stringify({items:initialChecklist})}})
 const fixture=await mockExecution(page,mockOrigin,events)
 for(let pass=0;pass<2;pass++) {
  await expect(page.locator('.checklist-trigger, .conversation-checklist, [data-checklist-summary]')).toHaveCount(0)
  await expect(page.getByText('Private plan',{exact:true})).toHaveCount(0)
  if(pass===0) await page.reload()
 }
 fixture.session.executing=false
 fixture.append('run_finished',{runId,status:'succeeded'})
 await expect(page.locator('.checklist-trigger, .conversation-checklist, [data-checklist-summary]')).toHaveCount(0)
 expect(fixture.unexpected).toEqual([])
})

test('task controls stay with running work without displaying agent roles @responsive', async ({ page, mockOrigin }, testInfo) => {
  const fixture = await mockExecution(page, mockOrigin, agentIdentityEvents())
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/read-main')
  await expect(trace.locator('[data-step-key="tool/main/read-main"] .trace-agent-role')).toHaveCount(0)
  for (const id of ['child-a', 'child-b', 'grandchild-a']) {
    const assignment = trace.locator(`[data-delegated-task-id="${id}"]`)
    await scrollToTraceStep(page, trace, fixture.runId, `assignment/${id}`)
    const toggle = assignment.locator('.ui-thought-chain-node-header')
    await expect(toggle).toContainText('Start task')
    await expect(toggle).toContainText('Inspect the shared source folder')
    await expect(assignment.locator('.trace-agent-purpose')).toHaveCount(0)
    await toggle.click()
    await expect(assignment.locator('.ui-thought-chain-node-description')).toContainText('gpt-6-astra')
    await expect(assignment.locator('.trace-agent-purpose')).toContainText('完整委派说明结束。')
    await expect(toggle).not.toContainText('Inspect the shared source folder')
    await toggle.click()
    const tool = await scrollToTraceStep(page, trace, fixture.runId, `tool/${id}/read-${id}`, 'end')
    const row = trace.locator(`[data-step-key="tool/${id}/read-${id}"]`)
    const stop = row.locator(`[data-stop-task="${id}"]`)
    await expect(stop).toBeVisible()
    await expect(stop).toHaveAccessibleName(/Stop task · Inspect the shared source folder/)
    await expect(row.locator('.trace-agent-role')).toHaveCount(0)
    await expect(row.locator('.trace-agent-purpose')).toHaveCount(0)
    if (id === 'grandchild-a') {
      await expect(row.locator('.tabler-icon-circle-x')).toHaveCount(1)
      await expect(row.locator('.trace-agent-error, .tool-output-error')).toHaveCount(0)
    }
    await readFull(tool)
    await expect(row).toContainText(`Independent result from ${id}.`)
    await tool.click()
  }
  const lead = 'I have read the source and am checking the default port.'
  const detail = 'Compare the final configuration validation rules.'
  fixture.append('model_reasoning_delta', { taskId: 'child-b', parentTaskId: 'main', depth: 1, turn: 5, content: `${lead}\n\n${'Check environment overrides. '.repeat(9)}\n\n**${detail}**` })
  await scrollToTraceStep(page, trace, fixture.runId, 'reasoning/child-b/5', 'end')
  const reasoning = trace.locator('[data-step-key="reasoning/child-b/5"]')
  await expect(reasoning.locator('.trace-reasoning')).toContainText(lead)
  await expect(reasoning.locator('.trace-reasoning strong')).toHaveText(detail)
  await expect(reasoning.locator('.ui-thought-chain-node-header, .trace-agent-role')).toHaveCount(0)
  await expect(reasoning.locator('[data-stop-task="child-b"]')).toHaveAccessibleName(/Stop task/)
  await expect(trace.locator('.ui-thought-chain-node-header').filter({ hasText: /Delegate to Child session|Delegated by Main session/ })).toHaveCount(0)
  await assertNoHorizontalOverflow(page)
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('task-controls.png'), animations: 'disabled' })
})

test('a restart-interrupted task keeps its status instead of becoming a reply @responsive', async ({ page, mockOrigin }) => {
  const events = hydrationEvents().slice(0, 2)
  const task = { id: 'main/check', parentId: 'main', title: 'Check the test coverage' }
  const fixture = await mockExecution(page, mockOrigin, events)
  fixture.append('agent_task', { taskId: task.id, task: { ...task, status: 'started' } })
  fixture.session.executing = false
  fixture.append('agent_task', { taskId: task.id, task: { ...task, status: 'interrupted', interruptedBy: 'service_restart' } })
  fixture.append('run_finished', { status: 'interrupted' })
  const status = page.locator('[data-step-key="outcome/main/check"]')
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    await scrollToTraceStep(page, page.locator('.run-trace'), fixture.runId, 'outcome/main/check', 'end')
    await expect(status).toContainText('Interrupted by restart: Check the test coverage')
    await expect(page.locator('[data-step-key="report/main/check"], [data-stop-task="main/check"]')).toHaveCount(0)
  }
  expect(fixture.unexpected).toEqual([])
})

test('saved task report is an ordinary reply without splitting the main stream or adding a copy button @responsive', async ({ page, context, mockOrigin }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const runId = 'child-report', createdAt = '2026-01-01T12:00:00Z'
  const task = { id: 'main/check', parentId: 'main', title: 'Check the routes' }
  const fragment = 'Found one unregistered route.'
  const rest = '\n\n检查完成。'
  const text = fragment + rest
  const path = `/sessions/execution-session/runs/${runId}/model-output?turn=2`
  const mainPath = `/sessions/execution-session/runs/${runId}/model-output?turn=1`
  const outputContents: Record<string, string> = { [path]: text }
  const tool = (callId: string, summary: string) => ({ status: 'succeeded', tool: { name: 'read_file', callId, summary }, content: '{}' })
  const add = (sequence: number, kind: string, data: object): StreamEvent => ({ sequence, kind, createdAt, data: { runId, ...data } })
  const fixture = await mockExecution(page, mockOrigin, [
    add(1, 'message', { id: 'report-user', role: 'user', sequence: 1, content: 'Check the routes in parallel.', createdAt }),
    add(2, 'agent_task', { taskId: task.id, task: { ...task, status: 'started' } }),
    add(3, 'tool', { taskId: task.id, ...tool('routes', 'routes.ts') }),
    add(4, 'tool', tool('app', 'app.ts')),
    add(5, 'model_delta', { turn: 1, content: 'The interface returns ' }),
    add(6, 'model_delta', { taskId: task.id, depth: 1, turn: 2, content: fragment }),
  ], { outputContents })
  const main = page.locator('.message-row.assistant[data-timeline-sequence="5"] .markdown')
  const result = page.locator('.message-row.assistant[data-step-key="report/main/check"]')
  const status = page.locator('[data-step-key="outcome/main/check"]')
  await expect(main).toHaveText('The interface returns')
  await expect(page.getByText(fragment, { exact: true })).toHaveCount(0)
  expect(fixture.outputReads).toEqual([])
  fixture.append('agent_task', { taskId: task.id, task: { ...task, status: 'succeeded', report: { runId, turn: 2, bytes: Buffer.byteLength(text) } } })
  await expect(result.locator('article.assistant .markdown p')).toHaveText([fragment, rest.trim()])
  await expect(result).toHaveAttribute('data-timeline-sequence', '7')
  await expect(page.locator('.message-row.assistant').getByRole('button', { name: 'Copy reply', exact: true })).toHaveCount(0)
  await expect(status).toContainText('Completed')
  await expect(status).not.toContainText(fragment)
  await expect(status.locator('[aria-expanded]')).toHaveCount(0)
  expect(fixture.outputReads).toEqual([`${path}&full=1`])
  fixture.append('model_delta', { turn: 1, content: 'an empty list.' })
  await expect(main).toHaveText('The interface returns an empty list.')
  await expect(page.locator('.message-row.assistant')).toHaveCount(2)
  await expect.poll(async () => {
    const first = await main.boundingBox(), second = await result.boundingBox()
    return !!first && !!second && first.y < second.y
  }).toBe(true)
  // Resident deltas can fill a missing fragment without creating a new row.
  fixture.append('model_delta', { taskId: task.id, depth: 1, turn: 2, content: rest })
  await expect(result.locator('.markdown p')).toHaveText([fragment, rest.trim()])
  await page.reload()
  await expect(main).toHaveText('The interface returns an empty list.')
  await expect(result.locator('.markdown p')).toHaveText([fragment, rest.trim()])
  await expect(result).toHaveAttribute('data-timeline-sequence', '7')
  await expect(page.getByText(fragment, { exact: true })).toHaveCount(1)
  expect(fixture.outputReads.filter(read => read.startsWith(path))).toEqual([`${path}&full=1`])
  outputContents[mainPath] = 'The interface returns an empty list.'
  const reply: Message = { id: 'route-answer', role: 'assistant', runId, sequence: fixture.events.at(-1)!.sequence + 1,
    createdAt, content: '<!--vista:html--><p>Use the fallback.</p>' }
  fixture.session.executing = false
  fixture.append('run_finished', { status: 'succeeded', message: reply })
  const copy = page.locator('.message-row.assistant').getByRole('button', { name: 'Copy reply', exact: true })
  await expect(copy).toHaveCount(1)
  await copy.click()
  const expected = `The interface returns an empty list.\n\n${text}\n\nUse the fallback.`
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected)
  await page.reload()
  await expect(copy).toHaveCount(1)
  await page.evaluate(() => navigator.clipboard.writeText(''))
  await copy.click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected)
  await assertNoHorizontalOverflow(page)
  expect(fixture.unexpected).toEqual([])
})

test('expanding a legacy staged attachment never requests its bytes @responsive', async ({ page, mockOrigin }) => {
  const runId = 'run-staged-attachment'
  const events: StreamEvent[] = []
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId, taskId: 'main', ...data } })
  }
  const tool = { callId: 'stage', name: 'stage_resource', summary: 'Prepare attachment' }
  add('message', { id: 'stage-user', role: 'user', sequence: 1, content: 'Inspect attachment', createdAt: '2026-01-01T12:00:00Z' })
  add('model_request', { turn: 1, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
  add('tool', { turn: 1, status: 'started', tool, content: '' })
  add('artifact', { id: 'staged-original', callId: tool.callId, status: 'succeeded', bytes: 14_554_708, complete: true })
  add('tool', { turn: 1, status: 'succeeded', tool, content: JSON.stringify({ name: 'archive.zip', mediaType: 'application/zip', path: '/synthetic/' + 'long-dir/'.repeat(60) + 'tool-legacy.txt' }) })
  add('model_result', { turn: 1, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls' } })
  const fixture = await mockExecution(page, mockOrigin, events, { compactSnapshot: true })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  const title = nodeTitle(trace, runId, 'tool/main/stage')
  await readFull(title)
  const details = stepNode(title).locator('.tool-staged-file')
  await expect(details).toContainText('archive.zip · application/zip')
  await expect(details).toContainText('14,554,708 bytes')
  expect(fixture.nodeReads).toEqual([events.find(event => event.kind === 'tool' && event.data.status === 'succeeded')!.sequence])
  await expect(stepNode(title).locator('pre.trace-output')).toHaveCount(0)
  await readFull(title)
  await expect(details).toBeHidden()
  expect(fixture.outputReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('webfetch artifacts preserve every byte across bounded pages after refresh @responsive', async ({ page, mockOrigin }) => {
  const runId = 'run-webfetch-output'
  const full = JSON.stringify({ content: '网页正文 中文 🙂.\n'.repeat(12000), artifactId: 'this field belongs to the fetched page', ending: 'FINAL WEB PAGE EVIDENCE' })
  expect(Buffer.byteLength(full)).toBeGreaterThan(128 * 1024)
  const events: StreamEvent[] = []
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId, taskId: 'main', ...data } })
  }
  add('message', { id: 'fetch-user', role: 'user', sequence: 1, content: 'Read the large web page.', createdAt: '2026-01-01T12:00:00Z' })
  add('model_request', { turn: 1, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
  const tool = { callId: 'fetch-page', name: 'webfetch', summary: 'https://example.com/page.json', outputRef: { artifactId: 'webfetch-artifact', bytes: Buffer.byteLength(full) } }
  add('tool', { turn: 1, status: 'started', tool, content: '' })
  add('artifact', { id: 'webfetch-artifact', callId: tool.callId, status: 'succeeded', bytes: tool.outputRef.bytes, complete: true })
  add('tool', { turn: 1, status: 'succeeded', tool, content: JSON.stringify({ content: full.slice(0, 8192), complete: true, truncated: true, artifactId: 'webfetch-artifact', nextOffset: 8192 }) })
  add('model_result', { turn: 1, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls' } })
  const fullPath = '/sessions/execution-session/artifacts/webfetch-artifact/output'
  const fixture = await mockExecution(page, mockOrigin, events, { outputContents: { [fullPath]: full } })
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await page.reload()
    const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
    const reads = fixture.outputReads.length
    await readFull(nodeTitle(trace, runId, 'tool/main/fetch-page'))
    const card = trace.locator('[data-output-id="webfetch-artifact"]')
    const output = card.locator('pre.trace-output')
    const next = card.getByRole('button', { name: 'Next page', exact: true })
    const previous = card.getByRole('button', { name: 'Previous page', exact: true })
    const count = Math.ceil(Buffer.byteLength(full) / 65536)
    const pages: string[] = []
    await expect(previous).toBeDisabled()
    for (let index = 0; index < count; index++) {
      await expect(card.getByText(`Page ${index + 1}`, { exact: true })).toBeVisible()
      await expect(output).toBeVisible()
      const part = await output.textContent() || ''
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(65539)
      pages.push(part)
      if (index + 1 < count) await next.click()
    }
    expect(pages.join('')).toBe(full)
    const expected = Array.from({ length: count }, (_, index) => `${fullPath}?offset=${index * 65536}&limit=65536`)
    expect(fixture.outputReads.slice(reads)).toEqual(expected)
    await expect(next).toBeDisabled()
    await previous.click()
    await expect(card.getByText(`Page ${count - 1}`, { exact: true })).toBeVisible()
    await expect.poll(() => output.textContent()).toBe(pages[count - 2])
    expect(await output.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2)
  }
  expect(fixture.unexpected).toEqual([])
})

for (const theme of ['light', 'dark']) test(`write_file diffs load on expansion, preserve line changes and render bounded rows after refresh (${theme})`, async ({ page, mockOrigin }, testInfo) => {
  await page.addInitScript(theme => localStorage.setItem('vista-appearance', theme), theme)
  const runId = 'run-write-diff'
  const unified = '--- source.ts\n+++ source.ts\n@@ -1,2 +1,4000 @@\n unchanged\n-previous 中文🙂\n' + Array.from({ length: 3999 }, (_, index) => `+${index === 0 ? '<script>window.diffExecuted = true</script>' : `new line ${index + 2}`}`).join('\n') + '\n'
  const path = '/synthetic/source.ts'
  const full = JSON.stringify({ path, sha256: 'saved-hash', diff: { path, created: false, unified } })
  const events: StreamEvent[] = []
  const add = (kind: string, data: object) => {
    const sequence = events.length + 1
    events.push({ sequence, kind, createdAt: new Date(Date.UTC(2026, 0, 1, 12) + sequence * 1000).toISOString(), data: { runId, taskId: 'main', ...data } })
  }
  add('message', { id: 'write-user', role: 'user', sequence: 1, content: 'Update the source file.', createdAt: '2026-01-01T12:00:00Z' })
  add('model_request', { turn: 1, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' })
  const tool = { callId: 'write-source', name: 'write_file', summary: path, outputRef: { artifactId: 'write-diff', bytes: Buffer.byteLength(full) } }
  add('tool', { turn: 1, status: 'started', tool, content: '' })
  add('artifact', { id: 'write-diff', callId: tool.callId, status: 'succeeded', bytes: tool.outputRef.bytes, complete: true })
  add('tool', { turn: 1, status: 'succeeded', tool, content: JSON.stringify({ path, sha256: 'saved-hash', artifactId: 'write-diff', bytes: tool.outputRef.bytes }) })
  add('model_result', { turn: 1, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls' } })
  const fullPath = '/sessions/execution-session/artifacts/write-diff/output'
  const fixture = await mockExecution(page, mockOrigin, events, { outputContents: { [fullPath]: full } })
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await page.reload()
    const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
    expect(fixture.outputReads).toHaveLength(pass)
    await readFull(nodeTitle(trace, runId, 'tool/main/write-source'))
    const diff = trace.locator('.file-diff')
    await expect(diff.locator('.file-diff-heading')).toContainText('File updated')
    await expect(diff.locator('.file-diff-remove')).toContainText('previous 中文🙂')
    await expect(diff.locator('.file-diff-add').first()).toContainText('<script>window.diffExecuted = true</script>')
    expect(await page.evaluate(() => (window as any).diffExecuted)).toBeUndefined()
    expect(await diff.locator('.file-diff-line').count()).toBeLessThan(50)
    expect(fixture.outputReads.filter(path => path === fullPath + '?offset=0&limit=65536')).toHaveLength(pass + 1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(2)
    await diff.locator('.file-diff-viewport').evaluate(element => { element.scrollTop = element.scrollHeight })
    await expect(diff.locator('.file-diff-line').last()).toContainText('new line 4000')
    await diff.locator('.file-diff-viewport').evaluate(element => { element.scrollTop = 0 })
    await expect(diff.locator('.file-diff-remove')).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath(`write-file-diff-${pass}.png`), animations: 'disabled' })
  }
  const partialTool = { callId: 'write-diff-unavailable', name: 'write_file', summary: path, outputRef: { artifactId: 'partial-write-diff', bytes: 4 } }
  fixture.append('tool', { status: 'started', tool: partialTool, content: '' })
  fixture.append('artifact', { id: 'partial-write-diff', callId: partialTool.callId, status: 'failed', bytes: 4, complete: false, error: 'Diff storage failed' })
  fixture.append('tool', { status: 'succeeded', tool: partialTool, content: JSON.stringify({ path, sha256: 'committed-hash', diff: { path, created: true, unified: '', omitted: 'unavailable' } }) })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  const unavailable = await scrollToTraceStep(page, trace, runId, 'tool/main/write-diff-unavailable', 'end')
  await readFull(unavailable)
  await expect(trace.locator('.file-diff').last()).toContainText('The file was written, but the diff could not be saved.')
  expect(fixture.outputReads.some(path => path.includes('partial-write-diff'))).toBe(false)
  expect(fixture.unexpected).toEqual([])
})

test('execution tool results render once, keep useful summaries, and move metadata to one debug dialog @responsive', async ({ page, mockOrigin }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('vista-debug-mode', 'true')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { Object.assign(window, { resultCardCopy: text }) } } })
  })
  const source = cleanToolOutputEvents()
  const runId = source.events[0].data.runId as string
  const fullPath = '/sessions/execution-session/artifacts/artifact-full/output'
  const fixture = await mockExecution(page, mockOrigin, source.events, { outputContents: {
    [fullPath]: source.full,
    '/sessions/execution-session/artifacts/artifact-error/output': '/synthetic\n',
    '/sessions/execution-session/artifacts/artifact-search/output': source.searchFull,
  } })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  const summary = trace
  const diagnosticsButton = summary.getByRole('button', { name: 'Debug details', exact: true })
  await scrollToConversationEntry(page, '.trace-debug-trigger')
  await expect(diagnosticsButton).toHaveCount(1)
  await diagnosticsButton.click()
  const closedDiagnostics = page.getByRole('dialog', { name: 'Debug details', exact: true })
  await expect(closedDiagnostics).toBeVisible()
  await expect(trace.locator('.trace-step-row')).not.toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(closedDiagnostics).not.toBeVisible()
  await expect(trace.locator('.trace-steps')).toBeVisible()
  const fullTitle = nodeTitle(trace, runId, 'tool/main/shell-full')
  await expect(stepNode(fullTitle).locator('.trace-input-preview')).toHaveText('cat src/example.ts')
  await expect(stepNode(fullTitle).locator('button.ui-thought-chain-node-header')).toHaveAttribute('title', 'cat src/example.ts')
  await readFull(fullTitle)
  await expect(stepNode(fullTitle).locator('.trace-input-full')).toHaveText('cat src/example.ts')
  const fullOutput = stepNode(fullTitle).locator('.tool-outputs pre.trace-output')
  await expect(fullOutput).toHaveCount(1)
  await expect(fullOutput).toHaveText(source.full)
  expect(fixture.outputReads.filter(path => path.includes('artifact-full'))).toEqual([fullPath + '?offset=0&limit=65536'])
  const card = stepNode(fullTitle).locator('.tool-outputs .trace-result-card')
  const viewport = card.locator('.trace-result-viewport')
  await expect(card).toHaveAttribute('data-result-kind', 'text')
  const size = await viewport.evaluate(element => ({ height: element.clientHeight, full: element.scrollHeight, limit: Math.min(384, innerHeight * .4) }))
  expect(size.height).toBeLessThanOrEqual(size.limit + 1)
  expect(size.full).toBeGreaterThan(size.height)
  await viewport.evaluate(element => { element.scrollTop = element.scrollHeight })
  const savedScroll = await viewport.evaluate(element => element.scrollTop)
  await card.getByRole('button', { name: 'Copy result', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).resultCardCopy)).toBe(source.full)
  await card.getByRole('button', { name: 'Enlarge result', exact: true }).click()
  const resultDialog = page.getByRole('dialog', { name: 'Output', exact: true })
  await expect(resultDialog).toBeVisible()
  await expect(resultDialog.locator('pre.trace-output')).toHaveText(source.full)
  await expect(fullOutput).toHaveCount(0)
  await resultDialog.getByRole('button', { name: 'Copy result', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).resultCardCopy)).toBe(source.full)
  await page.keyboard.press('Escape')
  await expect(resultDialog).not.toBeVisible()
  await expect(card.getByRole('button', { name: 'Enlarge result', exact: true })).toBeFocused()
  await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBe(savedScroll)
  expect(fixture.outputReads.filter(path => path.includes('artifact-full'))).toEqual([fullPath + '?offset=0&limit=65536'])
  await expect(trace).toHaveAttribute('data-run-status', 'active')

  const failedTitle = nodeTitle(trace, runId, 'tool/main/shell-error')
  await failedTitle.scrollIntoViewIfNeeded()
  await settleLayout(page)
  await expect(failedTitle).toBeInViewport()
  await readFull(failedTitle)
  await expect(stepNode(failedTitle).locator('button.ui-thought-chain-node-header')).toHaveAttribute('aria-expanded', 'true')
  const failedNode = failedTitle.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," ui-thought-chain-node ")][1]')
  await expect(failedNode.locator('p.tool-output-error')).toHaveCount(1)
  await expect(failedNode.locator('p.tool-output-error')).toHaveText(source.error)
  await expect(failedNode.locator('.tool-outputs pre.trace-output')).toHaveText('/synthetic\n')
  await readFull(nodeTitle(trace, runId, 'tool/main/source-search'))
  await expect(trace.locator('.trace-search-results li')).toHaveCount(1)
  await expect(trace.locator('.trace-search-path')).toHaveText('src/example.ts')
  await expect(trace.locator('.trace-search-line')).toHaveText('2')
  await expect(trace.locator('.trace-search-results')).toContainText('Search output preserved.')
  await expect(trace).not.toContainText('Structured search preview replaced by its full result.')
  await readFull(nodeTitle(trace, runId, 'tool/main/source-read'))
  await expect(trace.locator('pre.trace-output').filter({ hasText: 'Source read once.' })).toHaveCount(1)

  await expect(nodeTitle(trace, runId, 'tool/main/checklist-updated')).toHaveCount(0)
  for (const [callId, text] of [['empty-skills', 'No skills found'], ['delegate-started', 'Task started']]) {
    const title = nodeTitle(trace, runId, `tool/main/${callId}`)
    const node = title.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," ui-thought-chain-node ")][1]')
    await readFull(title)
    await expect(node.getByText(text, { exact: true })).toHaveCount(1)
    await expect(node.locator('.ui-thought-chain-node-collapse-icon')).toHaveCount(1)
    await expect(node.locator('.trace-read-full')).toHaveCount(0)
  }
  await expect(trace.locator('details.trace-details, details.tool-output-technical')).toHaveCount(0)
  await expect(trace.getByText('Technical details', { exact: true })).toHaveCount(0)
  const innerScroll = await trace.locator('pre.trace-output').evaluateAll(elements => elements.map(element => ({
    height: element.clientHeight, scrollHeight: element.scrollHeight, overflowY: getComputedStyle(element).overflowY,
  })))
  for (const output of innerScroll) {
    expect(output.scrollHeight).toBeLessThanOrEqual(output.height + 2)
    expect(output.overflowY).not.toBe('scroll')
  }
  // The action is already mounted. Use native element scrolling rather than
  // converting its position through an estimated fraction of the scroll range.
  await diagnosticsButton.scrollIntoViewIfNeeded()
  await expect(diagnosticsButton).toBeInViewport()
  await diagnosticsButton.click()
  const debug = page.getByRole('dialog', { name: 'Debug details' })
  await expect(debug).toBeVisible()
  await expect(debug).toContainText('shell-full')
  await expect(debug).toContainText('cat src/example.ts')
  await page.keyboard.press('Escape')
  await expect(debug).not.toBeVisible()
  await scrollToTraceStep(page, trace, runId, 'tool/main/shell-full')
  await expect(fullOutput, 'Opening and closing debug details preserves the expanded execution output').toHaveText(source.full)
  await readFull(fullTitle)
  await fullTitle.scrollIntoViewIfNeeded()
  await assertNoHorizontalOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('clean-tool-results.png'), animations: 'disabled' })
  expect(fixture.unexpected).toEqual([])
})

test('reasoning headings and long commands stay readable without hiding execution messages @responsive', async ({ page, mockOrigin }, testInfo) => {
  const source = cleanToolOutputEvents()
  const command = "python3 - <<'PY'\n" + Array.from({ length: 8 }, (_, index) => `print('Synthetic command line ${index + 1}')`).join('\n') + '\nPY'
  for (const event of source.events) if (event.kind === 'tool' && event.data.tool.callId === 'shell-full') event.data.tool.input.command = command
  const fixture = await mockExecution(page, mockOrigin, source.events, { outputContents: {
    '/sessions/execution-session/artifacts/artifact-full/output': source.full,
  } })
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  const title = await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/shell-full')
  const node = stepNode(title)
  const header = node.locator('button.ui-thought-chain-node-header')
  await title.scrollIntoViewIfNeeded()
  await settleLayout(page)
  await expect(node.locator('.trace-input-full')).not.toBeVisible()
  await expect(node.locator('.trace-input-preview'), 'Layout rather than character count limits the command preview').toHaveText(command)
  const measureHeading = () => header.evaluate(element => {
    const icon = element.querySelector('.ui-thought-chain-node-icon svg')!.getBoundingClientRect()
    const title = element.querySelector('.ui-thought-chain-node-title')!
    const bounds = title.getBoundingClientRect()
    const lineHeight = parseFloat(getComputedStyle(title).lineHeight)
    const arrow = element.querySelector('.ui-thought-chain-node-collapse-icon')!.getBoundingClientRect()
    return {
      height: bounds.height, lineHeight, clipped: title.scrollWidth > title.clientWidth,
      arrowGap: arrow.left - bounds.right, columnGap: parseFloat(getComputedStyle(element).columnGap),
      iconOffset: Math.abs((icon.top + icon.bottom) / 2 - (bounds.top + lineHeight / 2)),
    }
  })
  const geometry = await measureHeading()
  expect(geometry.height, 'The command title stays on one line').toBeLessThanOrEqual(geometry.lineHeight + 1)
  expect(geometry.clipped, 'Only the available width clips the command').toBe(true)
  expect(geometry.arrowGap, 'The title extends to the gap before the chevron').toBeCloseTo(geometry.columnGap, 0)
  expect(geometry.iconOffset, 'The status icon aligns with the title').toBeLessThanOrEqual(2)
  await expect(header.locator('.ui-thought-chain-node-title')).toHaveCSS('text-overflow', 'ellipsis')
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  expect(fixture.outputReads).toEqual([])
  await header.click()
  const fullCommand = node.locator('.trace-input-full')
  await expect(fullCommand).toBeVisible()
  await expect.poll(() => fullCommand.textContent()).toBe(command)
  expect((await measureHeading()).height).toBeCloseTo(geometry.height, 0)
  await expect(node.locator('.trace-step-content pre.trace-output')).toHaveText(source.full)
  await header.click()
  await expect(node.locator('.trace-input-full')).not.toBeVisible()
  await assertNoHorizontalOverflow(page)
  expect(fixture.outputReads).toHaveLength(1)

  const fragments = ['**Inspecting ', 'source**', '**核对测试**', '**Finishing**']
  for (const content of fragments) fixture.append('model_reasoning_delta', { taskId: 'main', turn: 2, content })
  const latest = page.getByRole('button', { name: 'Jump to latest', exact: true })
  if (await latest.isVisible()) await latest.click()
  const reasoning = trace.locator('.trace-reasoning').last()
  await reasoning.scrollIntoViewIfNeeded()
  await expect(reasoning.locator('strong')).toHaveCount(3)
  await expect(reasoning.locator('br')).toHaveCount(2)
  await expect(reasoning).not.toContainText('****')
  const headings = await reasoning.locator('strong').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().top))
  expect(headings[1]).toBeGreaterThan(headings[0])
  expect(headings[2]).toBeGreaterThan(headings[1])
  expect(fixture.events.filter(event => event.kind === 'model_reasoning_delta').map(event => event.data.content)).toEqual(fragments)
  await expect(trace.locator('.trace-step-row')).toHaveCount(7)
  await assertNoHorizontalOverflow(page)
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('readable-reasoning-and-command.png'), animations: 'disabled' })
})

test('tool and source titles preserve input beyond the old character limit @responsive', async ({ page, mockOrigin }) => {
  const fixture = await mockExecution(page, mockOrigin, cleanToolOutputEvents().events.slice(0, 2))
  const summary = `/fixture/${'long-directory/'.repeat(14)}report.txt`
  const url = `https://example.test/${'long-segment-'.repeat(16)}source`
  fixture.append('tool', { turn: 1, status: 'started', tool: { callId: 'long-summary', name: 'read_file', summary } })
  const source = fixture.append('source', { turn: 1, content: url })
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  for (const [key, input, details] of [
    ['tool/main/long-summary', summary, '.trace-input-full'],
    [`source/${source.sequence}`, url, '.trace-step-content a'],
  ]) {
    const title = await scrollToTraceStep(page, trace, fixture.runId, key)
    const step = stepNode(title)
    const header = step.locator('button.ui-thought-chain-node-header')
    await expect(header.locator('.trace-input-preview')).toHaveText(input)
    await header.click()
    await expect(step.locator(details)).toHaveText(input)
    await expect(header.locator('.ui-thought-chain-node-title')).toHaveCSS('text-overflow', 'ellipsis')
    expect(await step.locator('.trace-step-details').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    await header.click()
  }
  expect(fixture.unexpected).toEqual([])
})

test('tool output failure falls back to one inline preview and Retry replaces it with the full result', async ({ page, mockOrigin }, testInfo) => {
  const source = cleanToolOutputEvents()
  const runId = source.events[0].data.runId as string
  const fullPath = '/sessions/execution-session/artifacts/artifact-full/output'
  const fixture = await mockExecution(page, mockOrigin, source.events, { outputContents: { [fullPath]: source.full }, outputFailures: { [fullPath]: 1 } })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  const title = nodeTitle(trace, runId, 'tool/main/shell-full')
  await readFull(title)
  const node = stepNode(title)
  const result = node.locator('.tool-outputs')
  await expect(node.locator('.trace-output-load-error')).toBeVisible()
  await expect(result.locator('pre.trace-output')).toHaveCount(1)
  await expect(result.locator('pre.trace-output')).toHaveText(source.full.slice(0, 1024))
  await node.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(node.locator('.trace-output-load-error')).toHaveCount(0)
  await expect(result.locator('pre.trace-output')).toHaveCount(1)
  await expect(result.locator('pre.trace-output')).toHaveText(source.full)
  expect(fixture.outputReads).toEqual([fullPath + '?offset=0&limit=65536', fullPath + '?offset=0&limit=65536'])
  await readFull(title)
  await expect(node.locator('.trace-step-details')).toHaveCount(0)
  await readFull(title)
  await expect(result.locator('pre.trace-output'), 'Reopening a recovered tool reuses the successful full snapshot').toHaveText(source.full)
  expect(fixture.outputReads).toHaveLength(2)
  expect(fixture.unexpected).toEqual([])
  await title.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('tool-output-retry.png'), animations: 'disabled' })
})

test('grouped search results keep full paths and permission warnings after refresh @responsive', async ({ page, mockOrigin }) => {
  const events = hydrationEvents()
  const searched = events.find(event => event.kind === 'tool' && event.data.tool.callId === 'search-title' && event.data.status === 'succeeded')!
  const original = JSON.parse(searched.data.content)
  searched.data.content = JSON.stringify({ root: '/project', files: original.matches.map((match: any) => ({ path: match.path, matches: [{ line: match.line, text: match.text }] })), count: 2, filesScanned: 7, truncated: true,
    skippedDirectories: 1, warnings: [{ path: '/project/locked', error: 'permission denied' }] })
  const fixture = await mockExecution(page, mockOrigin, events)
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
    const title = await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/search-title')
    await readFull(title)
    const node = title.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," ui-thought-chain-node ")][1]')
    await expect(node.locator('.trace-search-results li')).toHaveCount(2)
    await expect(node.locator('.trace-search-path').last()).toHaveText('/project/src/title.test.ts')
    await expect(node.locator('.trace-search-line').last()).toHaveText('24')
    await expect(node).toContainText('/project/locked: permission denied')
    await expect(node).toContainText('The tool returned a partial list of matches.')
    await expect(node.locator('.trace-result-summary').first()).toHaveText('2 matches · 7 files scanned')
  }
})

test('conversation message search renders inline and saved hits, and distinguishes an empty page @responsive', async ({ page, mockOrigin }) => {
  const hit = { sessionId: 'layout-session', title: 'Layout discussion', sequence: 42, role: 'user', snippet: '把上下结构换成左右结构\n<layout>', readRef: 'layout-session/message/42/0' }
  const matches = Array.from({ length: 10 }, (_, index) => ({ ...hit, sequence: hit.sequence + index, readRef: `layout-session/message/${hit.sequence + index}/0`, snippet: `Saved excerpt ${index + 1}: ${hit.snippet}` }))
  const nextCursor = { row: 27 }
  const full = JSON.stringify({ matches, nextCursor })
  const artifactId = 'artifact-message-search'
  const outputPath = `/sessions/execution-session/artifacts/${artifactId}/output`
  const fixture = await mockExecution(page, mockOrigin, hydrationEvents().slice(0, 2), { outputContents: { [outputPath]: full } })
  for (const [callId, content, saved] of [
    ['message-hit', JSON.stringify({ matches: [hit] })],
    ['message-empty', JSON.stringify({ matches: [] })],
    ['message-continue', JSON.stringify({ matches: [], nextCursor })],
    ['message-saved', full.slice(0, 512), true],
  ] as const) {
    const tool = { callId, name: 'search_messages', summary: '左右结构' }
    fixture.append('tool', { turn: 1, status: 'started', tool, content: '' })
    const outputRef = saved ? { artifactId, bytes: Buffer.byteLength(full) } : undefined
    if (outputRef) fixture.append('artifact', { id: artifactId, callId, status: 'succeeded', bytes: outputRef.bytes, complete: true })
    fixture.append('tool', { turn: 1, status: 'succeeded', tool: { ...tool, outputRef, truncated: !!saved }, content })
  }
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  const open = async (callId: string) => {
    const title = await scrollToTraceStep(page, trace, fixture.runId, `tool/main/${callId}`)
    await readFull(title)
    return stepNode(title)
  }
  const inline = await open('message-hit')
  await expect(inline.locator('.trace-result-summary')).toHaveText('Matches on this page: 1')
  await expect(inline.locator('.trace-message-search-results li')).toHaveCount(1)
  await expect(inline.locator('.trace-search-path')).toHaveText('Layout discussion · #42')
  await expect(inline.locator('.trace-output')).toHaveText(hit.snippet)
  await expect(inline).not.toContainText(hit.readRef)

  const empty = await open('message-empty')
  await expect(empty.locator('.trace-result-summary')).toHaveText('Matches on this page: 0')
  await expect(empty).toContainText('No matches found.')
  const continued = await open('message-continue')
  await expect(continued.locator('.trace-result-summary')).toHaveText('Matches on this page: 0')
  await expect(continued).toContainText('More search pages are available.')
  await expect(continued).not.toContainText('No matches found.')

  expect(fixture.outputReads).toEqual([])
  const saved = await open('message-saved')
  await expect(saved.locator('.trace-result-summary')).toHaveText('Matches on this page: 10')
  await expect(saved.locator('.trace-message-search-results li')).toHaveCount(10)
  await expect(saved.locator('.trace-output').last()).toHaveText(matches[9].snippet)
  await expect(saved).toContainText('More search pages are available.')
  expect(fixture.outputReads).toEqual([`${outputPath}?offset=0&limit=65536`])
  await assertNoHorizontalOverflow(page)

  await page.reload()
  const replayed = await open('message-hit')
  await expect(replayed.locator('.trace-result-summary')).toHaveText('Matches on this page: 1')
  await expect(replayed.locator('.trace-output')).toHaveText(hit.snippet)
  expect(fixture.nodeReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('truncated file and search steps hydrate on expansion, and jump to latest resumes following', async ({ page, mockOrigin }, testInfo) => {
  const fixture = await mockExecution(page, mockOrigin, hydrationEvents())
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  const readEvent = fixture.events.find(event => event.kind === 'tool' && event.data.tool.callId === 'read-source' && event.data.status === 'succeeded')!
  const searchEvent = fixture.events.find(event => event.kind === 'tool' && event.data.tool.callId === 'search-title' && event.data.status === 'succeeded')!
  await expect(trace).toHaveAttribute('data-run-status', 'active')
  expect(fixture.nodeReads).toEqual([])
  const readTitle = await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/read-source')
  const searchTitle = nodeTitle(trace, fixture.runId, 'tool/main/search-title')
  await readFull(readTitle)
  const readNode = readTitle.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," ui-thought-chain-node ")][1]')
  await expect(readNode.locator('pre.trace-output').first()).toContainText('Hydrated file ending.')
  await expect.poll(() => fixture.nodeReads).toEqual([readEvent.sequence])
  await expect(readNode.locator('details.trace-details')).toHaveCount(0)
  await expect(readNode.locator('.trace-read-full')).toHaveCount(0)
  await readTitle.click()
  expect(fixture.nodeReads).toEqual([readEvent.sequence])
  await readFull(searchTitle)
  const searchNode = searchTitle.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," ui-thought-chain-node ")][1]')
  await expect(searchNode.locator('.trace-search-results li')).toHaveCount(2)
  await expect(searchNode.locator('.trace-search-path').last()).toHaveText('src/title.test.ts')
  await expect(searchNode.locator('.trace-search-line').last()).toHaveText('24')
  await expect(searchNode.locator('.trace-result-summary')).toHaveText('2 matches · 7 files scanned')
  await expect.poll(() => fixture.nodeReads).toEqual([readEvent.sequence, searchEvent.sequence])
  await expect(searchNode.locator('details.trace-details')).toHaveCount(0)
  expect(fixture.outputReads).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('hydrated-steps.png'), animations: 'disabled' })

  const scroller = page.locator('.messages')
  await scroller.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll')) })
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(jump).toBeVisible()
  await expect(jump).toHaveText('Jump to latest')
  const location = await jump.evaluate(element => {
    const rect = element.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight, reachable: !!hit && element.contains(hit) }
  })
  expect(location.left).toBeGreaterThanOrEqual(0)
  expect(location.right).toBeLessThanOrEqual(location.width)
  expect(location.top).toBeGreaterThanOrEqual(0)
  expect(location.bottom).toBeLessThanOrEqual(location.height)
  expect(location.reachable).toBe(true)
  const inspectedScroll = await scrollPosition(page)
  fixture.append('model_delta', { turn: 3, taskId: 'main', depth: 0, content: 'New finding while reviewing source.\n\n' })
  await expect(page.locator('.live-response')).toContainText('New finding while reviewing source.')
  expect(Math.abs(await scrollPosition(page) - inspectedScroll)).toBeLessThanOrEqual(3)
  await jump.click()
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  await expect(jump).toHaveCount(0)
  fixture.append('model_delta', { turn: 3, taskId: 'main', depth: 0, content: Array.from({ length: 12 }, (_, index) => `Following resumed ${index + 1}.\n\n`).join('') })
  await expect(page.locator('.live-response')).toContainText('Following resumed 12.')
  await expect.poll(() => distanceToLatest(page)).toBeLessThanOrEqual(3)
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('following-resumed.png'), animations: 'disabled' })
})

test('usage totals stay cumulative and details use timestamps without model-call navigation', async ({ page, mockOrigin }, testInfo) => {
  const events = hydrationEvents()
  const runId = events[0].data.runId as string
  const results: ModelResultView[] = Array.from({ length: 24 }, (_, index) => ({
    sequence: 10000 + index, runId, turn: index + 1, taskId: 'main', depth: 0, createdAt: new Date(Date.UTC(2026, 0, 1, 12, 0, index)).toISOString(), provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'tool_calls', reasoningEffort: 'high', durationMs: 1000,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, reasoningTokens: 3 },
  }))
  results.push({ ...results[0], sequence: 10025, turn: 0 })
  const fixture = await mockExecution(page, mockOrigin, events)
  fixture.session.executing = false
  const assistant: Message = { id: 'usage-assistant', runId, role: 'assistant', sequence: results.at(-1)!.sequence + 1, outputTurn: 3, content: 'Synthetic source review completed.', modelId: 'gpt-6-astra', modelKey: 'replay-model', createdAt: new Date().toISOString(), modelResults: results }
  fixture.messages.push(assistant)
  fixture.append('run_finished', { status: 'succeeded', message: assistant }).sequence = assistant.sequence
  await page.reload()
  const usage = page.locator('article.assistant .message-model-results')
  await expect(usage).toContainText('input 2.5K')
  await expect(usage.locator('.token-usage')).toHaveAttribute('title', /input 2,500/)
  await expect(usage).toContainText('output 500')
  await expect(usage).toContainText('TPS 20.0')
  await usage.getByRole('button', { name: 'Model usage details', exact: true }).click()
  const details = page.locator('.usage-details')
  await expect(details).toBeVisible()
  await expect(page.locator('.messages')).toHaveClass(/usage-scroll-locked/)
  const totals = (await details.locator('.usage-summary').textContent())!
  await expect(details.locator('.usage-summary-heading')).not.toContainText('Child sessions')
  await expect(details.locator('tbody tr')).toHaveCount(20)
  await expect(details.locator('thead th')).toHaveText(['Time', 'Status', 'Input', 'Output', 'Cache', 'Reasoning', 'TTFT', 'TPS'])
  await expect(details.locator('tbody button')).toHaveCount(0)
  await expect(details.locator('tbody tr').first().locator('td').first()).not.toHaveText('—')
  await details.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(details.locator('tbody tr')).toHaveCount(5)
  await expect(details.locator('.usage-summary')).toHaveText(totals)
  await page.keyboard.press('Escape')
  await expect(page.locator('.messages')).not.toHaveClass(/usage-scroll-locked/)
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('usage-time-details.png'), animations: 'disabled' })
})

test('large final reply loads one full snapshot automatically and Copy includes every section', async ({ page, mockOrigin }, testInfo) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const content = fullOutputText('Main reply')
  const assistant: Message = { id: 'full-assistant', runId, role: 'assistant', sequence: 3, outputTurn: 7,
    outputBytes: Buffer.byteLength(content), content: '# Main reply\n\nOpening preview — 中文 🙂.',
    modelId: 'gpt-6-astra', modelKey: 'replay-model', createdAt: '2026-01-01T12:00:04Z' }
  events.push({ sequence: 4, kind: 'run_finished', createdAt: assistant.createdAt, data: { runId, status: 'succeeded', message: assistant } })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as Window & { copiedText?: string }).copiedText = text } } })
  })
  const outputPath = `/sessions/execution-session/runs/${runId}/model-output?turn=7`
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const reply = page.locator('article.assistant')
  const fixture = await (async () => {
    try {
      const result = await mockExecution(page, mockOrigin, events, { messages: [events[0].data, assistant], outputContents: { [outputPath]: content }, outputGates: { [outputPath]: gate } })
      await expect.poll(() => result.outputReads.some(read => read.startsWith(outputPath))).toBe(true)
      await expect(page.locator('.history-loading')).toBeVisible()
      await expect(reply).not.toBeVisible()
      return result
    } finally { release() }
  })()
  await expect(reply.locator('.markdown').getByRole('heading', { level: 2 })).toHaveText(['Opening section', 'Middle section', 'Final section'])
  await expect(reply.locator('.markdown')).toContainText('Main reply ending — 完整输出 ✅.')
  await expect(reply.locator('.markdown')).not.toContainText('\uFFFD')
  await expect(reply.getByRole('button', { name: /Read full answer|Read output|Read next page|Read from start|Return to preview|Refresh output/ })).toHaveCount(0)
  expect(fixture.outputReads).toEqual([outputPath + '&full=1'])
  const copy = reply.getByRole('button', { name: 'Copy reply', exact: true })
  await copy.scrollIntoViewIfNeeded()
  await copy.click()
  await expect.poll(() => page.evaluate(() => (window as Window & { copiedText?: string }).copiedText)).toBe(content)
  expect(fixture.outputReads).toEqual([outputPath + '&full=1'])
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('full-main-reply.png'), animations: 'disabled' })
})

test('a completed model-only run keeps the final reply once without an empty process entry', async ({ page, mockOrigin }, testInfo) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const content = 'Unique main final reply — 主任务最终回答只显示一次 ✅.'
  const assistant: Message = { id: 'unique-main-reply', runId, role: 'assistant', sequence: 7, outputTurn: 2,
    content, modelId: 'gpt-6-astra', modelKey: 'replay-model', createdAt: '2026-01-01T12:00:07Z' }
  events.push(
    { sequence: 3, kind: 'model_request', createdAt: '2026-01-01T12:00:03Z', data: { runId, taskId: 'main', turn: 2, provider: 'openai-chat', key: 'replay-model', id: 'gpt-6-astra' } },
    { sequence: 4, kind: 'model_delta', createdAt: '2026-01-01T12:00:04Z', data: { runId, taskId: 'main', turn: 2, depth: 0, content } },
    { sequence: 5, kind: 'model_result', createdAt: '2026-01-01T12:00:05Z', data: { runId, taskId: 'main', turn: 2, modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'completed' } } },
    { sequence: 6, kind: 'agent_task', createdAt: '2026-01-01T12:00:06Z', data: { runId, taskId: 'main', task: { id: 'main', title: 'Main task', status: 'succeeded', report: { runId, turn: 2, bytes: Buffer.byteLength(content) } } } },
    { sequence: 8, kind: 'run_finished', createdAt: '2026-01-01T12:00:08Z', data: { runId, status: 'succeeded', message: assistant } },
  )
  const outputPath = `/sessions/execution-session/runs/${runId}/model-output?turn=2`
  const fixture = await mockExecution(page, mockOrigin, events, { messages: [events[0].data, assistant], outputContents: { [outputPath]: content } })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    await expect(page.locator('article.assistant .markdown')).toHaveText(content)
    await expect(trace).toHaveCount(0)
    await expect(page.getByText(content, { exact: true })).toHaveCount(1)
  }
  expect(fixture.historyPages).toHaveLength(2)
  expect(fixture.historyPages.every(query => !new URLSearchParams(query).has('compact'))).toBe(true)
  expect(fixture.outputReads).toEqual([])
  expect(fixture.unexpected).toEqual([])
  await page.locator('article.assistant').scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('main-reply-once.png'), animations: 'disabled' })
})

test('background process monitor reads bounded live ranges and leaves trace as an action record', async ({ page, mockOrigin }, testInfo) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const initial = fullOutputText('Running job')
  const job: Job = { id: 'job-live', runId, callId: 'live-command', taskId: 'main', directory: '/synthetic', command: 'synthetic command', status: 'running', bytes: Buffer.byteLength(initial), exitCode: -1, complete: false, startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString() }
  const tool = { callId: job.callId, name: 'start_background', summary: 'Synthetic running command' }
  events.push({ sequence: 3, kind: 'tool', createdAt: '2026-01-01T12:00:03Z', data: { runId, turn: 1, taskId: 'main', status: 'started', tool, content: '' } })
  events.push({ sequence: 4, kind: 'tool', createdAt: '2026-01-01T12:00:04Z', data: { runId, turn: 1, taskId: 'main', status: 'succeeded', tool, content: JSON.stringify({ jobId: job.id, status: 'running', requiredForRun: true }) } })
  const outputPath = `/sessions/execution-session/jobs/${job.id}/output`
  const detailChunks: string[] = []
  page.on('request', request => {
    const match = new URL(request.url()).pathname.match(/\/assets\/(BackgroundProcesses|RunToolOutput)-[^/]+\.js$/)
    if (match) detailChunks.push(match[1]!)
  })
  const fixture = await mockExecution(page, mockOrigin, events, { jobs: [job], outputContents: { [outputPath]: initial } })
  const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
  const execution = page.locator('.sender-card .conversation-execution')
  await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeVisible()
  await expect(execution).toContainText('Executing')
  fixture.append('run_background_wait', { status: 'waiting' })
  await expect(execution).toContainText('Waiting for process result')
  fixture.append('run_background_wait', { status: 'resumed' })
  fixture.append('model_request', { turn: 2, taskId: 'main', provider: 'openai-chat', id: 'gpt-6-astra' })
  await expect(execution).toContainText('Waiting for model response')
  fixture.append('model_result', { turn: 2, taskId: 'main', modelResult: { provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'stop' } })
  expect(fixture.outputReads).toEqual([])
  expect(detailChunks).toEqual([])
  // The independent entry works without opening the execution trace.
  await page.getByRole('button', { name: 'Background processes 1', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Background processes', exact: true })
  const output = dialog.locator('.process-output-viewport')
  await expect(output).toContainText('Running job ending')
  expect(detailChunks).toEqual(['BackgroundProcesses'])
  await expect(dialog).toContainText('Expires')
  const updated = initial + '\nLive update ending — 新输出 🙂.\n'
  fixture.outputContents.set(outputPath, updated)
  fixture.append('job_output', { id: job.id, bytes: Buffer.byteLength(updated) })
  await expect(output).toContainText('Live update ending')
  expect(fixture.outputReads.every(path => path.includes('limit=16384') && !path.includes('full=1'))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  const closedReads = fixture.outputReads.length
  await page.waitForTimeout(1300)
  expect(fixture.outputReads).toHaveLength(closedReads)
  await readFull(nodeTitle(trace, runId, 'tool/main/live-command'))
  await expect(trace.getByRole('button', { name: 'View process', exact: true })).toBeVisible()
  expect(detailChunks).toEqual(['BackgroundProcesses', 'RunToolOutput'])
  await expect(trace.locator('pre.trace-output')).toHaveCount(0)
  await expect(trace.getByRole('button', { name: 'Stop process' })).toHaveCount(0)
  expect(fixture.outputReads).toHaveLength(closedReads)
  await trace.getByRole('button', { name: 'View process', exact: true }).click()
  await dialog.getByRole('button', { name: 'Stop process', exact: true }).click()
  await expect(dialog.locator('.process-state')).toHaveText('Stopped')
  await expect(dialog).toContainText('SIGKILL')
  await expect(output).toContainText('Live update ending')
  await page.reload()
  await page.getByRole('button', { name: 'Background processes 0', exact: true }).click()
  await expect(output).toContainText('Live update ending')
  await expect(dialog.locator('.process-state')).toHaveText('Stopped')
  expect(fixture.unexpected).toEqual([])
  await expect.poll(async () => (await output.boundingBox())!.height).toBeGreaterThan(65)
  const bounds = await output.boundingBox()
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(page.viewportSize()!.height)
  await page.screenshot({ path: testInfo.outputPath('background-process.png'), animations: 'disabled' })
})

test('multi-megabyte process logs use virtual blocks, pause follow and abort reads when closed', async ({ page, mockOrigin }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => localStorage.setItem('vista-appearance', 'dark'))
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const content = Array.from({ length: 40000 }, (_, i) => `Log ${i.toString().padStart(5, '0')} 中文🙂 ${'x'.repeat(60)}\n`).join('') + 'INITIAL TAIL\n'
  const job: Job = { id: 'job-large', runId, directory: '/synthetic', command: 'long running process', status: 'running', bytes: Buffer.byteLength(content), exitCode: -1, complete: false }
  const outputPath = `/sessions/execution-session/jobs/${job.id}/output`
  const fixture = await mockExecution(page, mockOrigin, events, { jobs: [job], outputContents: { [outputPath]: content } })
  await page.getByRole('button', { name: 'Background processes 1', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Background processes', exact: true })
  const output = dialog.locator('.process-output-viewport')
  await expect(output).toContainText('INITIAL TAIL')
  expect(fixture.outputReads.length).toBeLessThan(12)
  expect(await output.locator('.process-output-block').count()).toBeLessThan(8)
  await output.evaluate(element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    element.scrollTop = 0
    element.dispatchEvent(new Event('scroll'))
  })
  await expect(output).toContainText('Log 00000')
  await expect(dialog.getByRole('button', { name: 'Follow latest', exact: true })).toBeVisible()
  const updated = content + 'NEW TAIL\n'
  fixture.outputContents.set(outputPath, updated)
  fixture.append('job_output', { id: job.id, bytes: Buffer.byteLength(updated) })
  await page.waitForTimeout(1400)
  expect(await output.evaluate(element => element.scrollTop)).toBeLessThan(5)
  await dialog.getByRole('button', { name: 'Follow latest', exact: true }).click()
  await expect(output).toContainText('NEW TAIL')
  await expect(dialog.getByText('Following latest', { exact: true })).toBeVisible()
  // Repeated navigation never mounts the entire file.
  const firstReads = fixture.outputReads.filter(path => path.includes('offset=0&')).length
  for (const fraction of Array.from({ length: 36 }, (_, index) => (index + 1) / 38)) {
    await output.evaluate((element, fraction) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
      element.scrollTop = element.scrollHeight * fraction
      element.dispatchEvent(new Event('scroll'))
    }, fraction)
    await page.waitForTimeout(80)
    expect(await output.locator('.process-output-block').count()).toBeLessThan(8)
  }
  // Returning to evicted history reloads that range, without retaining all
  // previously visited text blocks in memory.
  await output.evaluate(element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    element.scrollTop = 0
    element.dispatchEvent(new Event('scroll'))
  })
  await expect(output).toContainText('Log 00000')
  expect(fixture.outputReads.filter(path => path.includes('offset=0&')).length).toBeGreaterThan(firstReads)
  expect(fixture.outputReads.every(path => path.includes('limit=16384') && !path.includes('full=1'))).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('long-background-output.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  const reads = fixture.outputReads.length
  await page.waitForTimeout(1400)
  expect(fixture.outputReads).toHaveLength(reads)
  expect(fixture.unexpected).toEqual([])
})

test('switching monitored processes rejects late output and wraps long single lines', async ({ page, mockOrigin }) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const long = '🙂中x'.repeat(40000) + 'FIRST PROCESS TAIL'
  const jobs: Job[] = [
    { id: 'job-first', runId, command: 'first process', directory: '/first', bytes: Buffer.byteLength(long), status: 'running', complete: false, exitCode: -1 },
    { id: 'job-second', runId, command: 'second process', directory: '/second', bytes: 14, status: 'succeeded', complete: true, exitCode: 0 },
  ]
  const firstPath = `/sessions/execution-session/jobs/${jobs[0].id}/output`
  const secondPath = `/sessions/execution-session/jobs/${jobs[1].id}/output`
  const fixture = await mockExecution(page, mockOrigin, events, { jobs, outputContents: { [firstPath]: long, [secondPath]: 'SECOND OUTPUT' } })
  const release = fixture.holdOutput(firstPath)
  await page.getByRole('button', { name: 'Background processes 1', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Background processes', exact: true })
  await expect.poll(() => fixture.outputReads.length).toBeGreaterThan(0)
  await dialog.locator('.process-select').click()
  await page.getByText('Finished · second process', { exact: true }).click()
  const output = dialog.locator('.process-output-viewport')
  await expect(output).toContainText('SECOND OUTPUT')
  release()
  await page.waitForTimeout(200)
  await expect(output).toHaveText('SECOND OUTPUT')
  await dialog.locator('.process-select').click()
  await page.getByText('Running · first process', { exact: true }).click()
  await expect(output).toContainText('FIRST PROCESS TAIL')
  expect(await output.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  expect(await output.locator('.process-output-block').count()).toBeLessThan(8)
  expect(fixture.unexpected).toEqual([])
})

test('requested report loading shows Retry after failure and keeps the recovered full snapshot', async ({ page, mockOrigin }, testInfo) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const content = fullOutputText('Recovered child report')
  events.push({ sequence: 3, kind: 'agent_task', createdAt: '2026-01-01T12:00:03Z', data: { runId, taskId: 'report-child', parentTaskId: 'main', task: { id: 'report-child', parentId: 'main', title: 'Synthetic child report', status: 'succeeded', report: { runId, turn: 99, bytes: Buffer.byteLength(content) } } } })
  const outputPath = `/sessions/execution-session/runs/${runId}/model-output?turn=99`
  const fixture = await mockExecution(page, mockOrigin, events, { outputContents: { [outputPath]: content }, outputFailures: { [outputPath]: 1 }, outputDelayMs: 700 })
  const report = page.locator('.message-row.assistant[data-step-key="report/report-child"]')
  await expect(report.locator('.report-loading')).toBeVisible()
  await expect(report.getByRole('alert')).toBeVisible()
  const retry = report.getByRole('button', { name: 'Retry', exact: true })
  expect(fixture.outputReads).toEqual([outputPath + '&full=1'])
  await retry.click()
  await expect(report.locator('.markdown')).toContainText('Recovered child report ending — 完整输出 ✅.')
  await expect(report.getByRole('alert')).toHaveCount(0)
  await expect(retry).toHaveCount(0)
  expect(fixture.outputReads).toEqual([outputPath + '&full=1', outputPath + '&full=1'])
  expect(fixture.unexpected).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('full-report-retry.png'), animations: 'disabled' })
})

test('token usage uses compact K and M values with exact hover counts in English and Chinese', async ({ page, mockOrigin }, testInfo) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const result: ModelResultView = { sequence: 3, runId, turn: 1, taskId: 'main', depth: 0,
    provider: 'openai-chat', id: 'gpt-6-astra', finishReason: 'completed', durationMs: 1000,
    usage: { inputTokens: 7934540, outputTokens: 25485, cacheReadTokens: 6478336, reasoningTokens: 16935 } }
  const assistant: Message = { id: 'compact-usage-assistant', runId, role: 'assistant', sequence: 4, outputTurn: 1,
    content: 'Synthetic token usage fixture.', modelId: 'gpt-6-astra', modelKey: 'replay-model', createdAt: '2026-01-01T12:00:04Z', modelResults: [result] }
  events.push({ sequence: 5, kind: 'run_finished', createdAt: assistant.createdAt, data: { runId, status: 'succeeded', message: assistant } })
  const fixture = await mockExecution(page, mockOrigin, events, { messages: [events[0].data, assistant] })
  const compact = ['7.9M', '25.5K', '6.5M', '16.9K']
  const exact = ['7,934,540', '25,485', '6,478,336', '16,935']
  for (const language of ['en', 'zh-CN']) {
    await page.evaluate(value => localStorage.setItem('vista-language', value), language)
    await page.reload()
    const usage = page.locator('article.assistant .message-model-results')
    const footer = usage.locator('.token-usage')
    await expect(footer).toHaveText(language === 'en'
      ? '· input 7.9M · output 25.5K · cached 6.5M · Cache hit rate 81.6% · reasoning 16.9K tokens'
      : '· 输入 7.9M · 输出 25.5K · 缓存 6.5M · 缓存命中率 81.6% · 推理 16.9K')
    await footer.hover()
    await expect(footer).toHaveAttribute('title', language === 'en'
      ? 'input 7,934,540 · output 25,485 · cached 6,478,336 · Cache hit rate 81.6% · reasoning 16,935 tokens'
      : '输入 7,934,540 · 输出 25,485 · 缓存 6,478,336 · 缓存命中率 81.6% · 推理 16,935')
    await usage.getByRole('button', { name: language === 'en' ? 'Model usage details' : '模型用量详情', exact: true }).click()
    const details = page.locator('.usage-details')
    await expect(details.locator('.usage-summary dd')).toHaveText([...compact.slice(0, 3), '81.6%', compact[3]])
    for (let index = 0; index < exact.length; index++) {
      await expect(details.locator('.usage-summary dd[title]').nth(index)).toHaveAttribute('title', exact[index])
      const cell = details.locator('tbody td').nth(index + 2)
      await expect(cell).toHaveText(compact[index])
      await expect(cell).toHaveAttribute('title', exact[index])
    }
    await page.screenshot({ path: testInfo.outputPath(`compact-token-usage-${language}.png`), animations: 'disabled' })
  }
  expect(fixture.unexpected).toEqual([])
})


test('debug mode defaults off and settings persist both diagnostic entrances across reloads @responsive', async ({ page, mockOrigin, hasTouch }, testInfo) => {
  test.setTimeout(60_000)
  const fixture = await mockExecution(page, mockOrigin, agentIdentityEvents())
  const trace = page.locator(`.run-trace[data-run-id="${fixture.runId}"]`)
  const worker = page.locator('.workspace:not(.modal-page) > .conversation-header .worker-status-trigger')
  const context = page.locator('.conversation-header .context-compaction')
  const debug = trace.locator('.trace-debug-trigger')
  const main = trace.locator('.trace-task-group[data-task-id="main"]')
  const title = nodeTitle(main, fixture.runId, 'tool/main/read-main')
  const settings = page.locator('.settings-page:visible')
  const toggle = page.getByRole('dialog', { name: /^(?:Advanced settings|Debug mode)$/ }).getByRole('switch', { name: 'Debug mode', exact: true })
  const openAction = async (name: string) => {
    const mobile = page.locator('.mobile-sessions-trigger:visible')
    if (await mobile.count()) await mobile.click()
    await page.locator('.sidebar-navigation:visible').getByRole('button', { name: new RegExp(name + '$') }).click()
    if (name === 'Settings') { await openSettingsSection(page, 'about'); await openAboutAdvanced(page, 'Debug mode') }
  }
  const checkLayout = async (element: Locator) => {
    const layout = await element.evaluate(element => {
      const rect = element.getBoundingClientRect()
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight, pageWidth: document.documentElement.scrollWidth, internalOverflow: element.scrollWidth - element.clientWidth }
    })
    expect(layout.left).toBeGreaterThanOrEqual(-1)
    expect(layout.right).toBeLessThanOrEqual(layout.viewportWidth + 1)
    expect(layout.top).toBeGreaterThanOrEqual(-1)
    expect(layout.bottom).toBeLessThanOrEqual(layout.viewportHeight + 1)
    expect(layout.pageWidth).toBeLessThanOrEqual(layout.viewportWidth + 2)
    expect(layout.internalOverflow).toBeLessThanOrEqual(2)
  }
  const checkManager = async (enabled: boolean) => {
    await openAction('Manage sessions')
    const manager = page.locator('.session-manager-page:visible')
    const stats = manager.locator('.session-manager-controls')
    await expect(stats.getByRole('radio')).toHaveCount(3)
    await expect(stats.locator('.session-manager-workers')).toHaveCount(enabled ? 1 : 0)
    await stats.scrollIntoViewIfNeeded()
    await checkLayout(stats)
    await manager.getByRole('button', { name: /^(?:Close session manager|Back to conversation)$/, exact: true }).click()
    await expect(manager).toHaveCount(0)
  }
  const checkEntrances = async (enabled: boolean) => {
    if (enabled) await scrollToConversationEntry(page, '.trace-debug-trigger')
    await expect(debug).toHaveCount(enabled ? 1 : 0)
    await expect(worker).toHaveCount(enabled ? 1 : 0)
    await expect(context).toBeVisible()
    await checkLayout(page.locator('.workspace:not(.modal-page) > .conversation-header .conversation-header-tools'))
  }
  await expect(trace).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('vista-debug-mode'))).toBeNull()
  await checkEntrances(false)
  await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/read-main')
  await main.locator('button.ui-thought-chain-node-header').click()
  await expect(main.locator('pre.trace-output')).toHaveText('Independent result from main.')
  await checkManager(false)
  await openAction('Settings')
  await expect(page).toHaveURL(/\/settings\/about(?:\?.*)?$/)
  await expect(toggle).not.toBeChecked()
  await toggle.scrollIntoViewIfNeeded()
  await checkLayout(toggle)
  await toggle.click()
  await saveAboutAdvanced(page)
  await openAboutAdvanced(page, 'Debug mode')
  await expect(toggle).toBeChecked()
  expect(await page.evaluate(() => localStorage.getItem('vista-debug-mode'))).toBe('true')
  await page.screenshot({ path: testInfo.outputPath('debug-mode-settings-enabled.png'), animations: 'disabled' })
  await closeSettings(page)
  await checkEntrances(true)
  await expect(main.locator('pre.trace-output'), 'Debug preferences keep normal execution output expanded').toHaveText('Independent result from main.')
  await checkManager(true)
  await page.reload()
  await expect(trace).toBeVisible()
  await checkEntrances(true)
  const scroller = page.locator('.messages')
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  // Browser scrollIntoView alone does not release the live run's bottom follow.
  // Navigate toward the run header before activating its diagnostic button.
  const viewport = (await scroller.boundingBox())!
  await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2)
  await page.mouse.wheel(0, -(await scroller.evaluate(element => element.scrollHeight)))
  await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeLessThanOrEqual(3)
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  await debug.scrollIntoViewIfNeeded()
  await expect(debug).toBeInViewport()
  if (hasTouch) await debug.tap()
  else await debug.click()
  const diagnostics = page.getByRole('dialog', { name: 'Debug details', exact: true })
  await expect(diagnostics).toContainText('read-main')
  await page.keyboard.press('Escape')
  await expect(diagnostics).not.toBeVisible()
  await worker.click()
  await expect(page.locator('.worker-metrics-detail:visible')).toContainText('Worker heap')
  await page.keyboard.press('Escape')
  await expect(page.locator('.worker-metrics-detail:visible')).toHaveCount(0)
  await expect(title).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('debug-mode-session-enabled.png'), animations: 'disabled' })
  await openAction('Settings')
  await expect(toggle).toBeChecked()
  await toggle.click()
  await saveAboutAdvanced(page)
  await openAboutAdvanced(page, 'Debug mode')
  await expect(toggle).not.toBeChecked()
  expect(await page.evaluate(() => localStorage.getItem('vista-debug-mode'))).toBe('false')
  await closeSettings(page)
  await checkEntrances(false)
  await expect(title).toBeVisible()
  await checkManager(false)
  await page.reload()
  await expect(trace).toBeVisible()
  await checkEntrances(false)
  await scrollToTraceStep(page, trace, fixture.runId, 'tool/main/read-main')
  await expect(title).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('debug-mode-session-disabled.png'), animations: 'disabled' })
  await openAction('Settings')
  await expect(toggle).not.toBeChecked()
  await toggle.scrollIntoViewIfNeeded()
  await checkLayout(toggle)
  expect(fixture.unexpected).toEqual([])
})

sourceTest('a failed execution-details render leaves the formal answer visible', async ({ page, mockOrigin }) => {
  await page.route('**/src/RunTrace.vue', route => route.fulfill({ contentType: 'text/javascript', body: 'export default { setup() { throw new Error("Injected execution rendering failure") } }' }))
  const source = hydrationEvents()
  const runId = source[0].data.runId
  const answer: Message = { id: 'formal-answer', sequence: source.at(-1)!.sequence + 1, runId, role: 'assistant', content: 'The saved formal answer remains readable.', createdAt: '' }
  source.push({ sequence: answer.sequence, kind: 'run_finished', data: { runId, status: 'succeeded', message: answer } })
  await mockExecution(page, mockOrigin, source, { messages: [source[0].data, answer] })
  await expect(page.locator('.conversation-render-notice').first()).toContainText('Execution details could not be displayed')
  await expect(page.locator('.messages article.assistant:not(.main-output) .markdown')).toHaveText(answer.content)
})

sourceTest('a failed Markdown renderer displays escaped plain text and retains copying', async ({ page, mockOrigin }) => {
  // The query bypasses this route so only the renderer, not the module's other exports, is replaced.
  await page.route('**/src/ui/markdown.ts', route => route.fulfill({
    contentType: 'text/javascript',
    body: `
      export * from './markdown.ts?fixture-original'
      export function renderMarkdown() { throw new Error("Injected Markdown rendering failure") }
    `,
  }))
  const source = hydrationEvents()
  const answer: Message = { id: 'plain-answer', sequence: source.at(-1)!.sequence + 1, runId: source[0].data.runId, role: 'assistant', content: 'Saved <script>unsafe()</script> **answer**.', createdAt: '' }
  source.push({ sequence: answer.sequence, kind: 'run_finished', data: { runId: answer.runId, status: 'succeeded', message: answer } })
  await mockExecution(page, mockOrigin, source, { messages: [source[0].data, answer] })
  const reply = page.locator('.messages article.assistant:not(.main-output)')
  await expect(reply.locator('.message-plain-text')).toHaveText(answer.content)
  await expect(reply.locator('.markdown script')).toHaveCount(0)
  await expect(reply.getByRole('button', { name: 'Copy reply', exact: true })).toBeEnabled()
})


test('skill step headers show names while expanded details retain the source paths', { tag: '@responsive' }, async ({ page, mockOrigin }) => {
  const runId = 'run-skill-display'
  const paths = ['/home/user/.config/vista/skills/ponytail/SKILL.md', 'skill://system/vista-guide/SKILL.md']
  const events: StreamEvent[] = [{ sequence: 1, kind: 'message', createdAt: '2026-01-01T12:00:00Z',
    data: { runId, id: 'skill-user', role: 'user', sequence: 1, content: 'Read the available skills.', createdAt: '2026-01-01T12:00:00Z' } }]
  for (const [index, path] of paths.entries()) events.push({ sequence: index + 2, kind: 'tool', createdAt: '2026-01-01T12:00:01Z',
    data: { runId, taskId: 'main', turn: 1, status: 'succeeded', tool: { callId: `skill-${index}`, name: 'read_skill', summary: path },
      content: JSON.stringify({ path, content: 'Complete skill instructions.', nextOffset: 28 }) } })
  const fixture = await mockExecution(page, mockOrigin, events)
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await page.reload()
    const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
    for (const [index, name] of ['ponytail', 'vista-guide'].entries()) {
      const title = nodeTitle(trace, runId, `tool/main/skill-${index}`)
      await expect(title.locator('.trace-input-preview')).toHaveText(name)
      const header = title.locator('xpath=ancestor::button[1]')
      await expect(header).toHaveAttribute('title', paths[index]!)
      if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
      const details = trace.locator(`[id="${await header.getAttribute('aria-controls')}"]`)
      await expect(details.locator('.trace-input-full')).toHaveText(paths[index]!)
      await expect(details).toContainText('Complete skill instructions.')
    }
  }
  expect(fixture.unexpected).toEqual([])
})


test('main and delegated commands have the same preview and exit-code disclosure @responsive', async ({ page, mockOrigin }) => {
  const fixture = await mockExecution(page, mockOrigin, hydrationEvents().slice(0, 2))
  const command = 'printf ' + 'x'.repeat(220)
  const child = { id: 'check', parentId: 'main', title: 'Check it', status: 'started' }
  fixture.append('agent_task', { taskId: child.id, task: child })
  for (const taskId of ['main', child.id]) {
    fixture.append('tool', { taskId, status: 'failed', tool: { name: 'shell', callId: taskId, input: { command } },
      content: JSON.stringify({ preview: 'Output', complete: true, exitCode: 7 }) })
  }
  const trace = page.locator('.run-trace')
  for (const taskId of ['main', child.id]) {
    const title = await scrollToTraceStep(page, trace, fixture.runId, `tool/${taskId}/${taskId}`, 'end')
    const row = trace.locator(`[data-step-key="tool/${taskId}/${taskId}"]`)
    await expect(row.locator('.trace-input-preview')).toHaveText(command)
    await expect(row.locator('.ui-thought-chain-node-title')).toHaveCSS('white-space', 'nowrap')
    await expect(row.locator('.tabler-icon-circle-x')).toHaveCount(1)
    await expect(row.getByText('exit code 7', { exact: true })).toHaveCount(0)
    await readFull(title)
    await expect(row.locator('.tool-output-error')).toHaveText('exit code 7')
  }
  expect(fixture.unexpected).toEqual([])
})

test('tool failure status follows output at the same width before and after reload @responsive', async ({ page, mockOrigin, hasTouch }, testInfo) => {
  const events = hydrationEvents().slice(0, 2)
  const runId = events[0].data.runId as string
  const output = '# example/module\nexample.go:4:2: "context" imported and not used\n'
  const cases = [
    { id: 'inline-exit', name: 'shell', artifactId: '', output, error: 'exit code 1', parsed: false },
    { id: 'artifact-exit', name: 'shell', artifactId: 'exit-output', output, error: 'exit code 1', parsed: false },
    { id: 'parsed-error', name: 'read_file', artifactId: 'parsed-output', output, error: 'Stored result error', parsed: true },
    { id: 'empty-exit', name: 'shell', artifactId: '', output: '', error: 'exit code 1', parsed: false },
  ]
  const contents: Record<string, string> = {}
  const add = (kind: string, data: object) => events.push({ sequence: events.length + 1, kind, createdAt: '2026-01-01T12:00:10Z', data: { runId, taskId: 'main', ...data } })
  for (const item of cases) {
    const full = item.parsed ? JSON.stringify({ preview: item.output, error: item.error }) : item.output
    const status = item.parsed ? 'succeeded' : 'failed'
    const tool = { callId: item.id, name: item.name, summary: 'Inspect synthetic output', ...(item.artifactId ? { outputRef: { artifactId: item.artifactId, bytes: Buffer.byteLength(full) } } : {}) }
    add('tool', { turn: 1, status: 'started', tool, content: '' })
    if (item.artifactId) {
      contents[`/sessions/execution-session/artifacts/${item.artifactId}/output`] = full
      add('artifact', { id: item.artifactId, callId: item.id, status, bytes: Buffer.byteLength(full), complete: true, ...(item.parsed ? {} : { error: item.error }) })
    }
    add('tool', { turn: 1, status, tool, content: JSON.stringify(item.parsed ? { preview: 'Stored output preview.' } : { preview: item.output, complete: true, exitCode: 1 }) })
  }
  const fixture = await mockExecution(page, mockOrigin, events, { outputContents: contents, outputFailures: { '/sessions/execution-session/artifacts/exit-output/output': 1 } })
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => localStorage.setItem('vista-appearance', value), theme)
    await page.reload()
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
      await settleLayout(page)
      const trace = page.locator(`.run-trace[data-run-id="${runId}"]`)
      for (const item of cases) {
        const title = await scrollToTraceStep(page, trace, runId, `tool/main/${item.id}`)
        const node = stepNode(title)
        const header = node.locator('button.ui-thought-chain-node-header')
        await header.scrollIntoViewIfNeeded()
        await expect(header).toBeInViewport()
        if (hasTouch) await header.tap()
        else await header.click()
        await expect(header).toHaveAttribute('aria-expanded', 'true')
        const status = node.locator('p.tool-output-error')
        await expect(status).toHaveCount(1)
        await expect(status).toHaveText(item.error)
        await expect.poll(() => settledHeight(node)).toBeGreaterThan(0)
        if (!item.output) {
          await expect(node.locator('.trace-result-card')).toHaveCount(0)
          continue
        }
        await expect(node.locator('pre.trace-output')).toHaveText(item.output)
        const geometry = () => status.evaluate(element => {
          const card = element.closest('.tool-outputs')!.querySelector('.trace-result-card')!
          const output = card.getBoundingClientRect(), error = element.getBoundingClientRect()
          return {
            followsOutput: !!(card.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING),
            belowOutput: error.top >= output.bottom,
            aligned: Math.abs(error.left - output.left) <= 1 && Math.abs(error.right - output.right) <= 1,
            sameWidth: Math.abs(error.width - output.width) <= 1,
          }
        })
        await expect.poll(geometry).toEqual({ followsOutput: true, belowOutput: true, aligned: true, sameWidth: true })
        if (await node.locator('.trace-output-load-error').count()) {
          await node.getByRole('button', { name: 'Retry', exact: true }).click()
          await expect(node.locator('.trace-output-load-error')).toHaveCount(0)
          await expect(status).toHaveCount(1)
          await expect(node.locator('pre.trace-output')).toHaveText(item.output)
          await expect.poll(geometry).toEqual({ followsOutput: true, belowOutput: true, aligned: true, sameWidth: true })
        }
      }
    }
    const failed = stepNode(nodeTitle(page.locator(`.run-trace[data-run-id="${runId}"]`), runId, 'tool/main/artifact-exit'))
    await failed.locator('.tool-outputs').scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath(`tool-status-${theme}.png`), animations: 'disabled' })
  }
  expect(fixture.unexpected).toEqual([])
})
