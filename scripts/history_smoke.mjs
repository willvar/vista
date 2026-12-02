import { availableVistaPort } from './test_port.mjs'
import { prepareVistaTestConfig } from './test_config.mjs'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdtempSync, rmSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

// HTTP-only manual compaction and earlier-message recall smoke.
const binary = process.env.VISTA_BIN || join(process.cwd(), 'bin', 'vista')
const stateParent = join(process.cwd(), '.vista', 'test-state')
mkdirSync(stateParent, { recursive: true })
const state = mkdtempSync(join(stateParent, 'vista-history-'))
const early = 'EARLY CONSTRAINT: keep output concise.\n' + 'ab\n'.repeat(2200) + 'End of early message.'
let recalled = ''
let calls = 0
let summaries = 0
let mockError = ''
const provider = createServer((request, response) => {
  handleProvider(request, response).catch(error => {
    mockError = error.message
    response.destroy()
  })
})
async function handleProvider(request, response) {
  if (request.url !== '/v1/chat/completions') throw new Error(request.url)
  let raw = ''
  for await (const chunk of request) raw += chunk
  const body = JSON.parse(raw)
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function sendText(content) {
    const chunk = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })
    response.end(`data: ${chunk}\n\ndata: [DONE]\n\n`)
  }
  function sendTool(id, name, args) {
    const chunk = JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] })
    response.end(`data: ${chunk}\n\ndata: [DONE]\n\n`)
  }
  if (String(body.messages?.[0]?.content).startsWith('Compress the completed execution transcript')) {
    summaries++
    if (body.tools?.length || summaries === 1 && !JSON.stringify(body.messages).includes('EARLY CONSTRAINT')) throw new Error('summary model request did not include earlier history without tools')
    return sendText('Summary: keep output concise.')
  }
  calls++
  if (calls <= 3) return sendText('Noted.')
  if (calls === 4) {
    if (!JSON.stringify(body.messages).includes('Summary: keep output concise.')) throw new Error('persisted summary was not loaded into the Agent context')
    const read = body.tools?.find(tool => tool.function?.name === 'read_session')?.function
    if (Object.keys(read?.parameters?.properties ?? {}).join() !== 'ref') throw new Error('read_session must expose only ref to the model')
    return sendTool('history_index_call', 'read_session', {})
  }
  const result = JSON.parse(body.messages.at(-1).content)
  if (calls === 5) {
    if (!result.nextRef || result.messages.some(message => message.preview.includes('EARLY CONSTRAINT'))) throw new Error('expected an older history page')
    return sendTool('history_older_call', 'read_session', { ref: result.nextRef })
  }
  if (calls === 6) {
    const old = result.messages.find(message => message.preview.includes('EARLY CONSTRAINT'))
    if (!old?.readRef) throw new Error('earlier message did not include readRef')
    return sendTool('history_read_call', 'read_session', { ref: old.readRef })
  }
  if (calls <= 14) {
    if (typeof result.content !== 'string' || !result.content) throw new Error('expected a text page from read_session')
    recalled += result.content
    if (result.nextRef) return sendTool(`history_continue_${calls}`, 'read_session', { ref: result.nextRef })
    if (calls === 7 || recalled !== early) throw new Error('paged text did not recover the exact original message')
    return sendText('I found the early constraint.')
  }
  throw new Error('unexpected model call')
}
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
prepareVistaTestConfig(state)
const env = { ...process.env, VISTA_PORT: await availableVistaPort(), XDG_CONFIG_HOME: state, TMPDIR: state, VISTA_NO_BROWSER: '1', VISTA_OPENAI_API_KEY: 'fake-key', VISTA_OPENAI_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1` }
let started = false
try {
  const url = (await promisify(execFile)(binary, ['start'], { env, encoding: 'utf8' })).stdout.trim()
  started = true
  const endpoint = new URL(url).origin
  async function api(path, options = {}) {
    const response = await fetch(endpoint + '/api' + path, { ...options, headers: { 'Content-Type': 'application/json' } })
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
    return response.json()
  }
  const session = await api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'history recall' }) })
  async function send(content) {
    const run = await api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ modelKey: 'openai', content }) })
    for (let i = 0; i < 200; i++) {
      const events = await api(`/sessions/${session.id}/event-page?after=${run.event.sequence}`)
      const result = events.find(event => event.kind === 'run_finished' && event.data.runId === run.runId)
      if (result) {
        if (result.data.status !== 'succeeded') throw new Error(`run failed: ${JSON.stringify(result.data)}; mock: ${mockError}`)
        return { result, events }
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('run did not finish')
  }
  await send(early)
  await send('SECOND TURN: ' + 'b'.repeat(6900))
  await send('THIRD TURN: make the oldest message require a backward page.')
  const before = await api(`/sessions/${session.id}/messages`)
  const compaction = await api(`/sessions/${session.id}/compact`, { method: 'POST', body: '{}' })
  let compacted = false
  for (let i = 0; i < 200; i++) {
    const status = await api(`/sessions/${session.id}/context`)
    if (status?.runId === compaction.runId && status.phase !== 'compacting') {
      if (status.phase !== 'compacted') throw new Error(`compaction failed: ${JSON.stringify(status)}; mock: ${mockError}`)
      compacted = true
      break
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  if (!compacted) throw new Error('manual compaction did not finish')
  const after = await api(`/sessions/${session.id}/messages`)
  const canonical = messages => messages.filter(message => !message.contextSummary).map(({ resultsAfter, ...message }) => message)
  if (JSON.stringify(canonical(before)) !== JSON.stringify(canonical(after))) throw new Error('compaction modified original messages')
  const summariesInHistory = after.filter(message => message.contextSummary && message.runId === compaction.runId)
  if (summariesInHistory.length !== 1 || summariesInHistory[0].role !== 'assistant' || !summariesInHistory[0].content) throw new Error('compaction summary projection missing or duplicated')
  const events = await api(`/sessions/${session.id}/event-page?after=${compaction.event.sequence}`)
  const checkpoint = events.find(event => event.kind === 'context_notice' && event.data.checkpoint?.path)?.data.checkpoint
  if (!checkpoint || !existsSync(checkpoint.path)) throw new Error('compaction checkpoint was not persisted')
  const recall = await send('What was my early constraint?')
  if (recall.result.data.message?.content !== 'I found the early constraint.' || summaries === 0 || mockError) throw new Error(`history summary and recall failed: ${JSON.stringify(recall.result.data)}, calls=${calls}, summaries=${summaries}; mock: ${mockError}`)
  console.log('Manual compaction and original history recall through ref passed')
} catch (error) {
  try { console.error(readFileSync(join(state, 'vista', 'state', 'server.log'), 'utf8')) } catch {}
  throw error
} finally {
  if (started) try { await promisify(execFile)(binary, ['stop'], { env }) } catch {}
  await new Promise(resolve => provider.close(resolve))
  rmSync(state, { recursive: true, force: true })
}
