import { availableVistaPort } from './test_port.mjs'
import { prepareVistaTestConfig } from './test_config.mjs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Exercises HTTP persistence and Worker IPC with a valid prompt that grows when JSON escaped.
const binary = process.env.VISTA_BIN || join(process.cwd(), 'bin', 'vista')
const stateParent = join(process.cwd(), '.vista', 'test-state')
mkdirSync(stateParent, { recursive: true })
const state = mkdtempSync(join(stateParent, 'vista-escaped-input-'))
const prompt = '  ' + '<'.repeat((64 << 10) - 4) + '\r\n'
const original = '  full message: ' + '界🙂'.repeat(20000) + '\r\nend  '
const hash = createHash('sha256').update(original).digest('hex')
let recovered = ''
let pages = 0
let calls = 0
let pageError
let promptCalls = 0
let firstRequestStarted = false
let releaseFirstReply
const firstReply = new Promise(resolve => { releaseFirstReply = resolve })
const provider = createServer(async (request, response) => {
  request.setEncoding('utf8')
  let body = ''
  for await (const chunk of request) body += chunk
  const messages = JSON.parse(body).messages || []
  if (messages.some(message => message.role === 'user' && message.content === prompt)) {
    promptCalls++
    if (promptCalls === 1) {
      firstRequestStarted = true
      await firstReply
    }
  }
  try {
    if (messages.some(message => message.role === 'user' && message.content.includes(hash) && message.content.includes('byteOffset'))) {
      const last = messages.at(-1)
      if (last.role === 'tool') {
        const page = JSON.parse(last.content)
        if (page.offset !== Buffer.byteLength(recovered) || page.hash !== hash || !page.content) throw new Error('invalid message page')
        recovered += page.content
        pages++
        if (page.complete !== (original === recovered) || (!page.complete && page.nextOffset !== Buffer.byteLength(recovered))) throw new Error('incorrect cursor or original')
      }
      if (pages > 10) throw new Error('too many resource pages')
      if (original !== recovered) {
        const tool = { index: 0, id: `read-${pages}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ hash, byteOffset: Buffer.byteLength(recovered) }) } }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
    }
  } catch (err) {
    pageError = err
    response.writeHead(400)
    response.end('Unexpected message page')
    return
  }
  calls++
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.end('data: {"choices":[{"delta":{"content":"received"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
})
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
const vistaConfig = join(state, 'vista')
mkdirSync(vistaConfig, { mode: 0o700 })
writeFileSync(join(vistaConfig, 'mcp.json'), JSON.stringify(['first', 'second'].map(name => ({ id: name, name, transport: 'http', endpoint: `http://127.0.0.1:${provider.address().port}/mcp`, token: '<'.repeat(3800) }))), { mode: 0o600 })

prepareVistaTestConfig(state, { catalog: true })
const env = { ...process.env, VISTA_PORT: await availableVistaPort(), XDG_CONFIG_HOME: state, TMPDIR: state, VISTA_NO_BROWSER: '1', VISTA_OPENAI_API_KEY: '<'.repeat(4096), VISTA_OPENAI_MODEL: 'gpt-4.1-mini', VISTA_OPENAI_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1` }
for (const name of ['EXA', 'FIRECRAWL', 'PARALLEL', 'TAVILY']) env[`VISTA_WEBSEARCH_${name}_API_KEY`] = '<'.repeat(4096)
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
  const session = await api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'escaped input' }) })
  const run = await api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ modelKey: 'openai', content: prompt }) })
  if (run.message.content !== prompt || run.event.data.content !== prompt) throw new Error('initial message changed during persistence')
  for (let attempt = 0; !firstRequestStarted && attempt < 200; attempt++) await new Promise(resolve => setTimeout(resolve, 50))
  if (!firstRequestStarted) throw new Error('initial model request did not start')
  const queued = await api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ modelKey: 'openai', content: prompt }) })
  if (queued.input.content !== prompt || queued.event.data.content !== prompt) throw new Error('queued message changed during persistence')
  releaseFirstReply()
  let cursor = queued.event.sequence
  let finished = 0
  let delivered = false
  let replayed = false
  for (let attempt = 0; attempt < 200 && finished < 1; attempt++) {
    const events = await api(`/sessions/${session.id}/event-page?after=${cursor}`)
    for (const event of events) {
      cursor = event.sequence
      if (event.kind === 'input_delivered' && event.data.id === queued.input.id) delivered = true
      if (event.kind === 'message' && event.data.role === 'user' && event.data.runId === run.runId && event.data.content === prompt) replayed = true
      if (event.kind === 'run_finished') {
        if (event.data.status !== 'succeeded') throw new Error(`run failed: ${JSON.stringify(event.data)}`)
        finished++
      }
    }
    if (finished < 1) await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (promptCalls !== 2 || finished !== 1 || !delivered || !replayed) throw new Error(`expected two model requests in one run and a durable follow-up delivery, got ${promptCalls} prompt calls, ${calls} Provider calls, ${finished} finished runs, delivered=${delivered}, replayed=${replayed}`)
  const next = await api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'text resource' }) })
  const root = `/sessions/${next.id}`
  const sent = await api(`${root}/messages`, { method: 'POST', body: JSON.stringify({ modelKey: 'openai', content: original }) })
  if (sent.message.imageCount !== 1 || JSON.stringify(sent).length > 8192) throw new Error('oversized message was not reduced to a reference')
  const refs = await api(`${root}/messages/${sent.message.id}/attachments`)
  if (refs.length !== 1 || !refs[0].messageText || refs[0].name !== 'message.txt' || refs[0].mediaType !== 'text/plain' || refs[0].hash !== hash) throw new Error('incorrect original metadata')
  let final
  cursor = sent.event.sequence
  for (let attempt = 0; attempt < 300 && !final; attempt++) {
    for (const event of await api(`${root}/event-page?after=${cursor}`)) {
      cursor = event.sequence
      if (event.kind === 'run_finished') final = event.data.status
    }
    if (!final) await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (pageError) throw pageError
  if (final !== 'succeeded' || recovered !== original || pages < 2) throw new Error(`message reading: status=${final}, pages=${pages}, bytes=${Buffer.byteLength(recovered)}`)
  const draft = await api(`${root}/messages/${sent.message.id}/draft`)
  if (draft.message.content !== original || draft.images.length !== 0) throw new Error('edit would resend a preview or duplicate the original')
  console.log(JSON.stringify({ promptBytes: prompt.length, promptCalls, finishedRuns: finished, originalBytes: Buffer.byteLength(recovered), pages }))
} finally {
  releaseFirstReply()
  if (started) try { await promisify(execFile)(binary, ['stop'], { env }) } catch {}
  await new Promise(resolve => provider.close(resolve))
  rmSync(state, { recursive: true, force: true })
}
