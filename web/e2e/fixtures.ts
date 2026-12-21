import { test as base, expect } from '@playwright/test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createPortReservation } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { resolve, join, parse } from 'node:path'
import { PassThrough } from 'node:stream'
import type { DebugSettings } from '@vista/client'
import { restoreHistoryState } from './history-state'
import { projectRulesFixture } from '../../scripts/test_config.mjs'

export type VistaFixture = {
  origin: string
  modelEndpoint: string
  modelId: string
  workspacePath: string
  stateDirectory: string
  modelRequests: ModelRequest[]
  modelUserAgents: string[]
  pauseModelReplies: (afterText?: boolean, summaryOnly?: boolean) => () => void
  streamNextChatReply: () => { write: (delta: { content?: string; reasoning_content?: string }) => void; finish: () => void }
  finishDetachedTask: () => void
  restart: () => Promise<void>
  api: (path: string, options?: RequestInit) => Promise<any>
}

export async function setWorkspaceDebug(vista: VistaFixture, enabled: boolean): Promise<DebugSettings> {
  const { revision } = await vista.api('/debug')
  return vista.api('/debug', { method: 'PUT', body: JSON.stringify({ enabled, revision }) })
}

type ModelRequest = { model?: string; reasoning_effort?: string; reasoning?: { effort?: string; summary?: string; max_tokens?: number; enabled?: boolean }; messages?: {
  role: string
  content: unknown
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}[] }
type ProviderOutput = 'perplexity' | 'openrouter' | 'responses' | 'refuseless'
type ModelFailure = { status: number; body: object; stream?: boolean; disconnect?: boolean; attempts?: number; skipAttempts?: number; retryAfterMs?: number }

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('')
}

function isUserInput(message: { role: string; content: unknown }) {
  return message.role === 'user' && !String(message.content).startsWith('Runtime completion event.')
    && !messageText(message.content).startsWith('Runtime attachments from ')
    && !String(message.content).startsWith('Vista service restart.')
    && !String(message.content).startsWith('Current run checklist snapshot (context data,')
    && !String(message.content).startsWith('Completion check: unresolved work remains in the current run checklist.')
}

const execute = promisify(execFile)
let catalogFixture: string | undefined
function modelCatalogFixture() {
  if (catalogFixture !== undefined) return catalogFixture
  return catalogFixture = readFileSync(resolve(import.meta.dirname, '../../internal/testcatalog/testdata/model-catalog.json'), 'utf8')
}

type NativeOptions = { installedCatalog: boolean; configuredProvider: boolean; additionalModelIDs: string[]; advertisedReasoningEfforts: string[] | undefined; imageModel: boolean; budgetModel: boolean; replyWithPrompt: boolean; followUpTool: boolean; questionTool: boolean; instructionTool: boolean; sessionActionTool: boolean; progressCalls: number; longProgress: boolean; terminalReasoning: boolean; interleavedOutput: boolean; emptyReply: boolean; detachedTask: boolean; backgroundProcess: boolean; fileChanges: boolean; providerOutput: ProviderOutput | undefined; modelFailure: ModelFailure | { sequence: ModelFailure[] } | undefined }

const nativeDefaults: NativeOptions = {
  installedCatalog: true,
  configuredProvider: true,
  additionalModelIDs: [],
  advertisedReasoningEfforts: undefined,
  imageModel: false,
  budgetModel: false,
  replyWithPrompt: false,
  followUpTool: false,
  questionTool: false,
  instructionTool: false,
  sessionActionTool: false,
  progressCalls: 0,
  longProgress: false,
  terminalReasoning: false,
  interleavedOutput: false,
  emptyReply: false,
  detachedTask: false,
  backgroundProcess: false,
  fileChanges: false,
  providerOutput: undefined,
  modelFailure: undefined,
}

// The callback owns this instance. Prepared fixtures stop it before copying
// persistent data; ordinary cases retain the same per-test lifecycle.
export const nativeFixture = {
  async use(options: Partial<NativeOptions>, use: (vista: VistaFixture, stop: () => Promise<string>) => Promise<void>, seed?: string) {
    const { installedCatalog, configuredProvider, additionalModelIDs, advertisedReasoningEfforts, imageModel, budgetModel, replyWithPrompt, followUpTool, questionTool, instructionTool, sessionActionTool, progressCalls, longProgress, terminalReasoning, interleavedOutput, emptyReply, detachedTask, backgroundProcess, fileChanges, providerOutput, modelFailure } = { ...nativeDefaults, ...options }
    if (!process.env.VISTA_CHROME) throw new Error('Set VISTA_CHROME to the isolated test browser executable')
    const binary = resolve(process.env.VISTA_BIN || join(import.meta.dirname, '../../bin/vista'))
    const root = resolve(import.meta.dirname, '../.vista/test-state')
    mkdirSync(root, { recursive: true })
    const state = mkdtempSync(join(realpathSync(root), 'e2e-'))
    const workspacePath = join(state, 'workspace')
    mkdirSync(workspacePath)
    writeFileSync(join(workspacePath, 'source.txt'), 'original')
    writeFileSync(join(workspacePath, 'deleted.txt'), 'restore me')
    const readRules = projectRulesFixture(state)
    // Text-only command fixtures do not operate on checkout files.
    const outputDirectory = parse(state).root
    const configuredModel = budgetModel ? { provider: 'catalog', providerId: 'openrouter', id: 'qwen/qwen3.8-flash' }
      : providerOutput === 'perplexity' ? { provider: 'openai-chat', providerId: 'custom', authentication: 'bearer', id: 'sonar-pro' }
      : providerOutput === 'openrouter' ? { provider: 'catalog', providerId: 'openrouter', id: 'aion-labs/aion-2.0' }
      : providerOutput === 'refuseless' ? { provider: 'openai-chat', providerId: 'custom', authentication: 'bearer', id: 'deepseek-v4.1-flash-fast' }
      : providerOutput === 'responses' ? { provider: 'openai-responses', providerId: 'openai', id: 'gpt-6.1-sol' }
      : { provider: 'openai-chat', providerId: 'openai', id: 'gpt-6-luna' }
    const modelId = configuredModel.id
    const modelRequests: ModelRequest[] = []
    const modelUserAgents: string[] = []
    let replyGate: Promise<void> | undefined
    let pauseAfterText = false
    let pauseOnlySummary = false
    let releaseReplies = () => {}
    let finishDetachedTask!: () => void
    const backgroundGate = new Promise<void>(resolve => { finishDetachedTask = resolve })
    const pauseModelReplies = (afterText = false, summaryOnly = false) => {
      pauseAfterText = afterText
      pauseOnlySummary = summaryOnly
      replyGate = new Promise<void>(done => { releaseReplies = done })
      return () => { releaseReplies(); replyGate = undefined }
    }
    let nextChatReply: PassThrough | undefined
    const streamNextChatReply: VistaFixture['streamNextChatReply'] = () => {
      const stream = nextChatReply = new PassThrough()
      const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`
      return {
        write: delta => { stream.write(chunk(delta, null)) },
        finish: () => { if (!stream.writableEnded) stream.end(chunk({}, 'stop') + 'data: [DONE]\n\n') },
      }
    }
    const failures = !modelFailure ? [] : 'sequence' in modelFailure ? modelFailure.sequence : [modelFailure]
    const upstream = createServer(async (request, response) => {
      const path = new URL(request.url || '/', 'http://127.0.0.1').pathname
      if (request.method === 'GET' && path === '/v1/models') {
        const reasoning_efforts = advertisedReasoningEfforts ?? (providerOutput === 'refuseless' ? ['off', 'low', 'high', 'max'] : undefined)
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: modelId, reasoning_efforts }, ...additionalModelIDs.map(id => ({ id }))] }))
        return
      }
      if (request.method === 'GET' && ['/v1/responses', '/v1/chat/completions'].includes(path)) {
        response.writeHead(405).end()
        return
      }
      const completionPath = providerOutput === 'responses' ? '/v1/responses' : '/v1/chat/completions'
      if (request.method !== 'POST' || path !== completionPath) { response.writeHead(404).end(); return }
      request.setEncoding('utf8')
      let body = ''
      for await (const chunk of request) body += chunk
      let input: ModelRequest
      try { input = JSON.parse(body) } catch { response.writeHead(400).end(); return }
      const titleRequest = providerOutput === 'responses' ? body.includes('Write a short, specific title')
        : messageText(input.messages?.[0]?.content).startsWith('Write a short, specific title')
      if (!titleRequest && !providerOutput && (fileChanges || instructionTool)
        && readRules(input, response)) return
      // Strip fixture-only rule bootstrap entries before capturing business
      // requests. Decode a separate copy so cache and image blocks stay intact.
      const wireInput = input
      input = { ...input, messages: input.messages?.map(message => ({ ...message, content: messageText(message.content) })) }
      const summaryRequest = String(input.messages?.[0]?.content || '').startsWith('Compress the completed execution transcript')
      const gate = titleRequest || pauseOnlySummary && !summaryRequest ? undefined : replyGate
      const streamBeforeGate = pauseAfterText
      if (!titleRequest) {
        modelRequests.push(wireInput)
        modelUserAgents.push(request.headers['user-agent'] || '')
        if (gate && !streamBeforeGate) await gate
      }
      // Timing checks need measurable latency on loopback; bulk progress
      // history only needs the real request, tool and persistence path.
      if (progressCalls <= 6) await new Promise<void>(done => setTimeout(done, 40))
      const failure = !titleRequest && failures.find(item => modelRequests.length > (item.skipAttempts ?? 0)
        && modelRequests.length <= (item.skipAttempts ?? 0) + (item.attempts ?? Infinity))
      if (failure) {
        if (failure.disconnect) {
          const partial = `data: ${JSON.stringify(failure.body)}\n\n`
          response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Length': Buffer.byteLength(partial) + 1024 })
          if (gate && streamBeforeGate) {
            response.write(partial)
            await gate
            response.destroy()
          } else response.end(partial)
        } else if (failure.stream) {
          const event = providerOutput === 'responses' ? { type: 'response.failed', response: failure.body } : failure.body
          response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(event)}\n\n`)
        } else {
          response.writeHead(failure.status, { 'Content-Type': 'application/json',
            ...(failure.retryAfterMs ? { 'Retry-After-Ms': String(failure.retryAfterMs) } : {}),
          }).end(JSON.stringify(failure.body))
        }
        return
      }
      if (progressCalls && !titleRequest && input.messages?.filter(isUserInput).at(-1)?.content === 'Fail progress'
        && input.messages.some(message => message.role === 'tool')) {
        // This fixture exercises retained progress, not short transient recovery.
        response.writeHead(500, { 'Content-Type': 'application/json', 'Retry-After': '3600' }).end(JSON.stringify({ error: { message: 'Synthetic failure after saved progress' } }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (nextChatReply && !titleRequest && !providerOutput) {
        const stream = nextChatReply
        nextChatReply = undefined
        response.on('close', () => stream.destroy())
        stream.pipe(response)
        return
      }
      if (providerOutput) {
        const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`
        const source = 'https://example.com/source'
        const text = titleRequest ? 'Provider output' : emptyReply ? '' : interleavedOutput ? 'Final answer🙂.' : 'Cited answer.'
        if (providerOutput === 'responses') {
          const opening = !titleRequest && interleavedOutput ? 'Opening🙂. ' : ''
          const annotations = titleRequest || interleavedOutput ? [] : [{ type: 'url_citation', url: source }]
          const summaries = opening ? ['Checking one. ', 'Checking two. ', 'Checking three.'] : ['Checked the available source before answering.']
          const summary = !titleRequest && !emptyReply && input.reasoning?.summary === 'auto' ? summaries.join('') : ''
          if (opening) response.write(event({ type: 'response.output_text.delta', item_id: 'opening', delta: opening }))
          if (summary && !terminalReasoning) for (const [index, delta] of summaries.entries()) {
            // Cross the runtime's 250 ms stream-coalescing window before
            // pausing, so the last reasoning fragment is durably visible.
            if (opening && index === summaries.length - 1) await new Promise<void>(done => setTimeout(done, 300))
            response.write(event({ type: 'response.reasoning_summary_text.delta', item_id: 'reasoning', delta }))
          }
          if (opening && gate && streamBeforeGate) await gate
          if (text) response.write(event({ type: 'response.output_text.delta', item_id: 'message', delta: text }))
          for (const annotation of annotations) response.write(event({ type: 'response.output_text.annotation.added', item_id: 'message', annotation }))
          response.end(event({ type: 'response.completed', response: { status: 'completed', output: [
            ...opening ? [{ type: 'message', id: 'opening', role: 'assistant', content: [{ type: 'output_text', text: opening }] }] : [],
            ...summary ? [{ type: 'reasoning', id: 'reasoning', summary: [{ type: 'summary_text', text: summary }] }] : [],
            ...(titleRequest || emptyReply || interleavedOutput ? [] : [{ type: 'mcp_call', id: 'hosted-fixture', status: 'completed', result: { evidence: 'Provider executed this tool.' } }]),
            { type: 'message', id: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations }] },
          ] } }))
        } else {
          response.end(event({
            ...!titleRequest && providerOutput === 'perplexity' ? { citations: [source] } : {},
            choices: [{ delta: { content: text,
              ...!titleRequest && providerOutput === 'openrouter' ? { annotations: [{ type: 'url_citation', url_citation: { url: source } }] } : {},
            }, finish_reason: 'stop' }],
          }) + 'data: [DONE]\n\n')
        }
        return
      }
      if (String(input.messages?.[0]?.content || '').startsWith('Compress the completed execution transcript')) {
        response.end('data: {"choices":[{"delta":{"content":"Saved verified findings and constraints."},"finish_reason":"stop"}],"usage":{"prompt_tokens":321,"completion_tokens":12}}\n\ndata: [DONE]\n\n')
        return
      }
      const lastMessage = input.messages?.at(-1)
      const lastUser = input.messages?.map(isUserInput).lastIndexOf(true) ?? -1
      const prompt = replyWithPrompt ? lastMessage?.role === 'tool' && lastMessage.tool_call_id === 'setup-question'
        ? lastMessage.content : input.messages?.[lastUser]?.content : 'Hi'
      if (!titleRequest && replyWithPrompt && typeof prompt === 'string' && prompt.startsWith('Fixture HTML reply:')) {
        const chunks: string[] = JSON.parse(prompt.slice('Fixture HTML reply:'.length))
        response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks[0] }, finish_reason: null }] }) + '\n\n')
        if (gate && streamBeforeGate) await gate
        response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks[1] }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
        return
      }
      const currentMessages = input.messages?.slice(lastUser + 1) || []
      const runtimeEvents = currentMessages
        .filter(message => message.role === 'user' && String(message.content).startsWith('Runtime completion event.'))
        .map(message => JSON.parse(String(message.content).slice(String(message.content).indexOf('\n') + 1)))
      let waitingForTools = false
      const toolResults = currentMessages.filter(message => message.role === 'tool').map(message => {
        let result
        try { result = JSON.parse(String(message.content)) } catch { return message }
        if (result?.status !== 'running' || typeof result.executionId !== 'string') return message
        const completion = runtimeEvents.find(event => event.id === result.executionId && event.kind === 'tool'
          && event.sourceId === message.tool_call_id && ['succeeded', 'failed'].includes(event.status))
        if (completion) return { ...message, content: completion.content }
        waitingForTools = true
        return message
      })
      if (!titleRequest && waitingForTools) {
        response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
        return
      }
      if (!titleRequest && input.messages?.[lastUser]?.content === 'Fixture stop generation') {
        const pending = input.messages?.filter(message => message.role === 'tool' && message.tool_call_id === 'fixture-generation').at(-1)
        const stopped = toolResults.some(message => message.tool_call_id === 'fixture-stop-generation')
        let executionId = ''
        try { executionId = JSON.parse(String(pending?.content)).executionId || '' } catch { /* no pending generation */ }
        const delta = stopped || !executionId ? { content: 'Fixture stop processed.' } : { tool_calls: [{ index: 0, id: 'fixture-stop-generation', type: 'function', function: { name: 'cancel_generation', arguments: JSON.stringify({ executionId }) } }] }
        response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: stopped || !executionId ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      const generationAsk = !titleRequest && /^Fixture (image|video|decision)(?: ([a-f0-9]{64})|( inline))?$/.exec(String(input.messages?.[lastUser]?.content))
      if (generationAsk) {
        const completed = toolResults.find(message => message.tool_call_id === 'fixture-generation')
        const kind = generationAsk[1]!
        const name = kind === 'decision' ? 'decision_evaluate' : `generate_${kind}`
        const args = kind === 'decision' ? { evidence: 'A sample is ready.', questions: [{ id: 'ready', type: 'boolean', instructions: 'Is the sample ready?' }] }
          : { prompt: 'Neutral test media', ...(generationAsk[2] ? { firstFrameHash: generationAsk[2] } : {}) }
        const inline = generationAsk[3] && kind === 'image'
        if (inline && !completed) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Preparing the image.' } }] })}\n\n`)
        const result = completed && inline ? JSON.parse(String(completed.content)) : undefined
        const delta = completed ? { content: inline ? `![Fixture generated image](${result.resource.url})` : 'Fixture result recorded.' }
          : { tool_calls: [{ index: 0, id: 'fixture-generation', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
        response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: completed ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      // Attached references follow the human-authored text in the model input.
      const retainedFile = imageModel && !titleRequest && /^Display retained file (\/api\/sessions\/[a-f0-9-]{36}\/resources\/[a-f0-9]{64})(?:\s|$)/.exec(String(input.messages?.[lastUser]?.content))
      if (retainedFile) {
        const delta = { content: `Delivered file:\n[report.txt](${retainedFile[1]})\n\n[External documentation](https://example.test/reference.pdf)` }
        response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      const retainedImage = imageModel && !titleRequest && /^Display retained image ([a-f0-9]{64})$/.exec(String(input.messages?.[lastUser]?.content))
      if (retainedImage) {
        const read = toolResults.find(message => message.tool_call_id === 'read-retained-image')
        const delta = read ? { content: `![Original image](${JSON.parse(String(read.content).split('\n[Resource ')[0]!).resource.url})` }
          : { tool_calls: [{ index: 0, id: 'read-retained-image', type: 'function', function: {
            name: 'read_resource', arguments: JSON.stringify({ hash: retainedImage[1] }),
          } }] }
        response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: read ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      const sessionAction = sessionActionTool && !titleRequest && /^(Close|Delete) sessions: ([a-f0-9,-]+)$/.exec(String(input.messages?.[lastUser]?.content))
      if (sessionAction) {
        const result = toolResults.find(message => message.tool_call_id === 'session-action')
        const delta = result ? { content: `Session action result: ${result.content}` }
          : { tool_calls: [{ index: 0, id: 'session-action', type: 'function', function: {
            name: sessionAction[1].toLowerCase() + '_sessions', arguments: JSON.stringify({ sessionIds: sessionAction[2].split(',') }),
          } }] }
        response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: result ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (instructionTool && !titleRequest) {
        const currentPrompt = String(input.messages?.[lastUser]?.content)
        const operations = toolResults.filter(message => !String(message.content).includes('"status":"instructions_required"'))
        const project = currentPrompt.includes('project')
        const target = project ? { scope: 'project', directory: workspacePath } : { scope: 'global' }
        let args: object | undefined
        if (['Remember concise answers', 'Forget my preference', 'Remember project pnpm', 'Change project npm'].includes(currentPrompt)) {
          if (!operations.length) args = { action: 'read', ...target }
          else if (operations.length === 1) {
            const snapshot = JSON.parse(String(operations[0].content))
            args = currentPrompt === 'Forget my preference' ? { action: 'replace', ...target, expectedSha256: snapshot.sha256, oldText: 'Keep answers concise.\n', text: '' }
              : currentPrompt === 'Change project npm' ? { action: 'replace', ...target, expectedSha256: snapshot.sha256, oldText: 'Use pnpm.', text: 'Use npm.' }
              : { action: 'append', ...target, expectedSha256: snapshot.sha256, text: project ? 'Use pnpm.' : 'Keep answers concise.' }
          }
          if (args) {
            const tool_calls = [{ index: 0, id: `instructions-${toolResults.length}`, type: 'function', function: { name: 'edit_instructions', arguments: JSON.stringify(args) } }]
            response.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
            return
          }
        }
      }
      if (fileChanges && !titleRequest && String(input.messages?.[lastUser]?.content).startsWith('Edit files')
        && !toolResults.length) {
        const version = String(input.messages?.[lastUser]?.content).includes('v2') ? 'agent version 2' : 'agent version 1'
        const tool_calls = [{ index: 0, id: 'edit-files', type: 'function', function: { name: 'shell', arguments: JSON.stringify({
          directory: workspacePath, command: `printf '${version}' > source.txt; rm -f deleted.txt; printf 'created' > added.txt`,
        }) } }]
        response.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (backgroundProcess && !titleRequest) {
        const currentPrompt = input.messages?.[lastUser]?.content
        const results = toolResults
        const required = currentPrompt === 'Wait for process'
        if (!results.length && (required || ['Start process', 'Start timed process', 'Start warning process', 'Fail command'].includes(String(currentPrompt)))) {
          const start = currentPrompt !== 'Fail command'
          const functionName = start ? 'start_background' : 'shell'
          const command = start ? "printf 'monitor ready\\n'; while :; do printf 'live tick\\n'; sleep 0.2; done" : "printf 'command evidence'; exit 7"
          const timeoutSeconds = ['Start timed process','Start warning process'].includes(String(currentPrompt)) ? 172800 : start ? undefined : 60
          const tool_calls = [{ index: 0, id: 'process-tool', type: 'function', function: { name: functionName, arguments: JSON.stringify({ directory: outputDirectory, command, timeoutSeconds, ...(required ? { requiredForRun: true } : {}), ...(currentPrompt==='Start warning process'?{warnBeforeSeconds:172799}:{}) }) } }]
          response.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
          return
        }
        const jobDone = required && runtimeEvents.some(event => event.kind === 'job' && event.recipient === 'main')
        const content = jobDone ? 'Processed the background result.' : currentPrompt === 'Fail command' ? (String(results.at(-1)?.content).includes('exit code 7') ? 'Handled exit 7 with command evidence.' : 'Missing failure evidence.') : 'Process started.'
        response.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (detachedTask && !titleRequest) {
        const currentPrompt = input.messages?.[lastUser]?.content
        const hasTools = toolResults.length > 0
        const completion = runtimeEvents.find(event => event.kind === 'agent' && event.sourceId === 'main/background' && event.recipient === 'main')
        if (completion) {
          const content = `Background completion received: ${completion.status}.`
          response.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
          return
        }
        if (currentPrompt === 'Start background' && !hasTools) {
          const tool_calls = [{ index: 0, id: 'background', type: 'function', function: { name: 'delegate', arguments: JSON.stringify({ task: 'Background check', join: 'detached' }) } }]
          response.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
          return
        }
        if (currentPrompt === 'Background check') {
          if (!hasTools) {
            response.write('data: {"choices":[{"delta":{"reasoning_content":"Background inspection in progress."}}]}\n\n')
            await Promise.race([backgroundGate, new Promise<void>(resolve => response.once('close', resolve))])
            if (response.destroyed) return
            const tool_calls = [{ index: 0, id: 'background-shell', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ directory: outputDirectory, command: "sleep 1.1; printf 'background evidence'" }) } }]
            response.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
          } else {
            response.end('data: {"choices":[{"delta":{"content":"Background report complete."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
          }
          return
        }
      }
      if (progressCalls && !titleRequest) {
        const turn = toolResults.length + 1
        const content = turn <= progressCalls ? `Progress ${turn}.\n\n${longProgress && turn === 1 ? '完整正文 café 🙂。\n\n'.repeat(800) + 'Long progress ending.' : 'Saved progress text.'}` : 'Final progress answer.'
        const reasoning = longProgress && turn === 1 ? '完整推理 café 🙂。\n\n'.repeat(800) + 'Long reasoning ending.' : 'Private progress reasoning.'
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning }, finish_reason: null }] })}\n\n`)
        if (gate && streamBeforeGate) await new Promise<void>(done => setTimeout(done, 300))
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`)
        if (gate && streamBeforeGate) await gate
        const delta = turn <= progressCalls ? { tool_calls: [{ index: 0, id: `progress-${turn}`, type: 'function', function: {
          name: 'shell', arguments: JSON.stringify({ directory: outputDirectory, command: progressCalls <= 6 ? "sleep 0.3; printf 'Tool result'" : "printf 'Tool result'" }),
        } }] } : {}
        response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: turn <= progressCalls ? 'tool_calls' : 'stop' }] })}\n\n`)
        response.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
        return
      }
      const questionPrompt = input.messages?.[lastUser]?.content
      if (questionTool && !titleRequest && (questionPrompt === 'Ask me about the setup' || questionPrompt === 'Ask me about the setup with context')
        && !toolResults.some(message => message.tool_call_id === 'setup-question')) {
        const toolCalls = [{ index: 0, id: 'setup-question', type: 'function', function: {
          name: 'question', arguments: JSON.stringify({ questions: [
            { header: 'Deployment', question: 'Where should the service run?\n\n- Local: **keep existing settings**\n- Remote: set `listenAddress`', custom: false, options: [
              { label: 'Keep local', description: 'Run the service on this computer and keep the current local workflow.' },
              { label: 'Remote host', description: 'Run the service on a separate machine.' },
            ] },
            { header: 'Scope', question: 'Which parts should this change include?', multiple: true, custom: false, options: [
              { label: 'Messages', description: 'Conversation messages and their execution details.' },
              { label: 'Sessions', description: 'Session management and navigation.' },
              { label: 'Provider settings', description: 'Connections and model selection.' },
            ] },
            { header: 'Priority', question: 'What should the implementation prioritize?', custom: true, options: [
              { label: 'Fast response', description: 'Optimize the time before the first reply appears.' },
              { label: 'Better quality', description: 'Optimize completeness and accuracy.' },
            ] },
          ] }),
        } }]
        const content = questionPrompt.endsWith('with context') ? 'The deployment location determines who can access the service.' : undefined
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content, tool_calls: toolCalls }, finish_reason: 'tool_calls' }] })}\n\n`)
        response.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
        return
      }
      const needsFollowUpTool = followUpTool && !titleRequest && input.messages?.[lastUser]?.content === 'Follow-up question'
        && !toolResults.length
      if (needsFollowUpTool) {
        const toolCalls = [{ index: 0, id: 'follow-up-price', type: 'function', function: {
          name: 'shell', arguments: JSON.stringify({ directory: outputDirectory, command: "printf 'price lookup result'" }),
        } }]
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls }, finish_reason: 'tool_calls' }] })}\n\n`)
        response.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
        return
      }
      if (followUpTool && !titleRequest && prompt === 'First question') {
        response.write('data: {"choices":[{"delta":{"reasoning_content":"Checking the first question"},"finish_reason":null}]}\n\n')
        // Keep the answer in a later streaming batch before withholding the
        // completion marker, so the test queues its follow-up after visible text.
        await new Promise<void>(done => setTimeout(done, 300))
      }
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: titleRequest ? 'E2E conversation' : `Mock reply: ${prompt}` }, finish_reason: gate && streamBeforeGate ? null : 'stop' }] })}\n\n`)
      if (gate && streamBeforeGate) {
        await gate
        response.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
      }
      response.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
    })
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Mock endpoint did not start')
    const modelEndpoint = `http://127.0.0.1:${address.port}/v1`
    const configDirectory = join(state, 'vista')
    mkdirSync(configDirectory, { mode: 0o700 })
    if (seed) restoreHistoryState(seed, join(configDirectory, 'state'))
    // Reasoning tests consume explicit models.dev controls, never OMP's inferred tiers.
    if (installedCatalog) writeFileSync(join(configDirectory, 'model-catalog.json'), modelCatalogFixture(), { mode: 0o600 })
    // Catalog scheduling has its own mocked tests; ordinary UI fixtures stay offline.
    writeFileSync(join(configDirectory, 'model-catalog-status.json'), JSON.stringify({ nextCheckAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() }), { mode: 0o600 })
    writeFileSync(join(configDirectory, 'models.json'), JSON.stringify(configuredProvider
      ? { default: 'test', models: [{ key: 'test', name: 'Layout test', ...configuredModel, baseUrl: modelEndpoint, apiKey: 'test-key', ...(imageModel ? { inputModalities: ['text', 'image'] } : {}) }] }
      : { default: '', models: [] }), { mode: 0o600 })
    const reservePort = async () => {
      const reservation = createPortReservation()
      await new Promise<void>(done => reservation.listen(0, '127.0.0.1', done))
      const address = reservation.address()
      if (!address || typeof address === 'string') throw new Error('Test port reservation failed')
      await new Promise<void>((done, reject) => reservation.close(error => error ? reject(error) : done()))
      return String(address.port)
    }
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: state, XDG_DATA_HOME: join(state, 'data'), APPDATA: state, VISTA_NO_BROWSER: '1', VISTA_PORT: await reservePort() }
    // Browser fixtures must not register tray icons on the developer's panel.
    // The separate native test suite supplies its own graphical session.
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'WAYLAND_SOCKET', 'DBUS_SESSION_BUS_ADDRESS']) delete env[key]
    let started = false
    const stop = async () => {
      if (started) { await execute(binary, ['stop'], { env, timeout: 15_000 }); started = false }
      return join(configDirectory, 'state')
    }
    try {
      for (let attempt = 0; ; attempt++) {
        const logPath = join(configDirectory, 'state', 'server.log')
        const previousLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
        // Leave room for the CLI's bounded readiness verdict and child cleanup.
        try { await execute(binary, ['start'], { env, timeout: 25_000 }); break }
        catch (error) {
          const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
          // Another process can claim the port between reservation and bind.
          // Retry only that setup race, never application/test failures.
          if (attempt < 2 && log.slice(previousLog.length).includes('bind: address already in use')) {
            env.VISTA_PORT = await reservePort()
            continue
          }
          throw new Error(`${error}${log ? '\n' + log : ''}`, { cause: error })
        }
      }
      started = true
      const info = JSON.parse(readFileSync(join(configDirectory, 'state', 'instance.json'), 'utf8')) as { address: string }
      const origin = info.address.startsWith('http') ? info.address : 'http://' + info.address
      await use({ origin, modelEndpoint, modelId, workspacePath, stateDirectory: join(configDirectory, 'state'), modelRequests, modelUserAgents, pauseModelReplies, streamNextChatReply, finishDetachedTask, restart: async () => { await execute(binary, ['restart'], { env, timeout: 15_000 }) }, api: async (path, options = {}) => {
        const response = await fetch(origin + '/api' + path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } })
        if (!response.ok) throw new Error(`Fixture API ${path}: HTTP ${response.status}`)
        const body = await response.text()
        return body ? JSON.parse(body) : null
      } }, stop)
    } finally {
      releaseReplies()
      finishDetachedTask()
      try {
        await stop()
      } finally {
        await new Promise<void>(done => { upstream.closeAllConnections(); upstream.close(() => done()) })
        rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    }
  },
}

export const test = base.extend<NativeOptions & { vista: VistaFixture }>({
  installedCatalog: [true, { option: true }],
  configuredProvider: [true, { option: true }],
  additionalModelIDs: [[], { option: true }],
  advertisedReasoningEfforts: [undefined, { option: true }],
  imageModel: [false, { option: true }],
  budgetModel: [false, { option: true }],
  replyWithPrompt: [false, { option: true }],
  followUpTool: [false, { option: true }],
  questionTool: [false, { option: true }],
  instructionTool: [false, { option: true }],
  sessionActionTool: [false, { option: true }],
  progressCalls: [0, { option: true }],
  longProgress: [false, { option: true }],
  terminalReasoning: [false, { option: true }],
  interleavedOutput: [false, { option: true }],
  emptyReply: [false, { option: true }],
  detachedTask: [false, { option: true }],
  backgroundProcess: [false, { option: true }],
  fileChanges: [false, { option: true }],
  providerOutput: [undefined, { option: true }],
  modelFailure: [undefined, { option: true }],
  vista: async ({ installedCatalog, configuredProvider, additionalModelIDs, advertisedReasoningEfforts, imageModel, budgetModel, replyWithPrompt, followUpTool, questionTool, instructionTool, sessionActionTool, progressCalls, longProgress, terminalReasoning, interleavedOutput, emptyReply, detachedTask, backgroundProcess, fileChanges, providerOutput, modelFailure }, use) => {
    await nativeFixture.use({ installedCatalog, configuredProvider, additionalModelIDs, advertisedReasoningEfforts, imageModel, budgetModel, replyWithPrompt, followUpTool, questionTool, instructionTool, sessionActionTool, progressCalls, longProgress, terminalReasoning, interleavedOutput, emptyReply, detachedTask, backgroundProcess, fileChanges, providerOutput, modelFailure }, use)
  },
  page: async ({ page, vista }, use) => {
    await page.goto(vista.origin + '/')
    await use(page)
  },
})

export { expect }
