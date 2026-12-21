import type { Page } from '@playwright/test'
import type { ConversationSnapshot, Message } from '@vista/client'
import { scrollToMessage } from './conversation-scroll'
import { test, expect, type VistaFixture } from './fixtures'

test.use({ replyWithPrompt: true })
test.beforeEach(async ({ page, vista }) => {
  await deliveryFault(page)
})

// Faults affect only browser delivery. The isolated Vista service continues to
// save real events from the simulated upstream; recovery never resubmits them.
async function deliveryFault(page: Page) {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    const holdOpening = new URLSearchParams(location.search).has('hold-opening-checkpoint')
    let releaseOpening!: () => void
    const opening = new Promise<void>(resolve => { releaseOpening = resolve })
    const audit = { streams: 0, drop: '', dropped: 0, checkpoints: 0, completedReply: 0, releaseOpening }
    Object.assign(window, { __conversationDelivery: audit })
    window.fetch = async (input, options) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (!/\/api\/sessions\/[^/]+\/events\?/.test(raw)) return original(input, options)
      if (++audit.streams > 1) audit.drop = ''
      const response = await original(input, options)
      if (!response.body) return response
      const decoder = new TextDecoder(), encoder = new TextEncoder()
      let buffer = ''
      const body = response.body.pipeThrough(new TransformStream({
        async transform(chunk, sink) {
          buffer += decoder.decode(chunk, { stream: true })
          let end: number
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, end + 2); buffer = buffer.slice(end + 2)
            if (frame.includes('event: sync')) {
              audit.checkpoints++
              const point = JSON.parse(frame.split('\n').find(line => line.startsWith('data: '))!.slice(6))
              if (!point.session.executing) audit.completedReply = point.session.latestReplySequence || 0
              if (holdOpening && audit.checkpoints === 1) await opening
            }
            if (audit.drop === 'silent' || audit.drop === 'records' && frame.includes('event: record')) { audit.dropped++; continue }
            sink.enqueue(encoder.encode(frame))
          }
        },
      }))
      return new Response(body, { status: response.status, headers: response.headers })
    }
  })
}
async function send(page: Page, vista: VistaFixture, id: string, round: number, silent = false) {
  // Sending starts on-demand output/trace reads independently of the event
  // stream. Finish those reads before replying so this fault really withholds
  // the reply; a fast upstream could otherwise reach the page through HTTP.
  const release = silent ? vista.pauseModelReplies() : undefined
  const indexes = silent ? Promise.all(['main-outputs', 'overview'].map(endpoint =>
    page.waitForResponse(response => response.request().method() === 'GET'
      && new RegExp(`/sessions/${id}/runs/[^/]+/${endpoint}(?:\\?|$)`).test(response.url()))
      .then(async response => {
        expect(response.ok()).toBe(true)
        const body = await response.json()
        if (endpoint === 'main-outputs') expect(body).toEqual([])
        else expect(body.events.some((event: any) => event.kind === 'model_delta')).toBe(false)
      }),
  )) : undefined
  try {
    await page.locator('.sender-card textarea').fill(`Recovery round ${round}`)
    await page.locator('.sender-card .composer-send').click()
    await indexes
  } finally { release?.() }
  await expect.poll(async () => (await vista.api(`/sessions/${id}/messages`)).filter((message: any) => message.role === 'assistant').length).toBe(round)
}
async function start(page: Page, vista: VistaFixture) {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await expect.poll(() => page.evaluate(() => (window as any).__conversationDelivery.checkpoints)).toBeGreaterThan(0)
  await send(page, vista, session.id, 1)
  await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Mock reply: Recovery round 1')
  // Start the fault only after the healthy reply's completion checkpoint,
  // including any initial replay repair, has reached the browser.
  await expect.poll(() => page.evaluate(() => (window as any).__conversationDelivery.completedReply)).toBeGreaterThan(0)
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  return session.id as string
}

test('four saved replies recover from a connected silent stream without reload or repeated model requests', { tag: '@smoke' }, async ({ page, vista }) => {
  await page.clock.install()
  const id = await start(page, vista)
  await page.evaluate(() => { (window as any).__conversationDelivery.drop = 'silent' })
  for (let i = 2; i <= 5; i++) await send(page, vista, id, i, true)
  await expect(page.locator('.messages article.assistant')).toHaveCount(1)
  await page.locator('.sender-card textarea').fill('Preserve this unsent draft')
  await page.clock.fastForward(46_000)
  await page.clock.runFor(1500)
  await expect(page.locator('.messages article.assistant .markdown')).toHaveText(Array.from({ length: 5 }, (_, i) => `Mock reply: Recovery round ${i + 1}`))
  await expect(page.locator('.sender-card textarea')).toHaveValue('Preserve this unsent draft')
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  expect(vista.modelRequests).toHaveLength(5)
  const audit = await page.evaluate(() => (window as any).__conversationDelivery)
  expect(audit.streams).toBe(2)
  expect(audit.dropped).toBeGreaterThan(0)
})

for (const inspect of [false, true]) {
  test(`opening stream has priority over auxiliary reads${inspect ? ' unless the user opens context info' : ''}`, { tag: '@responsive' }, async ({ page, vista }) => {
    const id = inspect ? (await vista.api('/sessions', { method: 'POST', body: '{}' })).id : await start(page, vista)
    const endpoints = ['artifacts', 'context', 'context-usage', 'jobs']
    const prefix = `/api/sessions/${id}/`
    const reads: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith(prefix) && endpoints.includes(path.slice(prefix.length))) reads.push(path.slice(prefix.length))
    })
    if (inspect) await page.route(`**${prefix}context-usage`, route => route.fulfill({ json: { tokens: 1234, sequence: 0 } }))
    try {
      await page.goto(`${vista.origin}/sessions/${id}?hold-opening-checkpoint`)
      await expect.poll(() => page.evaluate(() => (window as any).__conversationDelivery.checkpoints)).toBe(1)
      await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
      if (!inspect) await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Mock reply: Recovery round 1')
      expect(reads).toEqual([])
      if (inspect) {
        await page.locator('.context-compaction').click()
        await expect(page.locator('.context-usage-estimate')).toContainText('1.2K')
        expect(reads).toEqual(['context-usage'])
      }
    } finally {
      await page.evaluate(() => (window as any).__conversationDelivery.releaseOpening?.())
    }
    await expect.poll(() => [...reads].sort()).toEqual(endpoints)
    await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  })
}

test('a small opening snapshot keeps earlier saved history reachable', { tag: '@responsive' }, async ({ page, vista }) => {
  test.setTimeout(60_000)
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${session.id}`
  for (let i = 1; i <= 11; i++) {
    const content = i === 1 ? `First archived question. ${'Retained older text. '.repeat(200)}` : `Question ${i}`
    await vista.api(`${path}/messages`, { method: 'POST', body: JSON.stringify({ content }) })
    await expect.poll(async () => (await vista.api(`${path}/checkpoint`)).session.executing).toBe(false)
  }
  const messages: Message[] = await vista.api(`${path}/messages`)
  expect(messages).toHaveLength(22)
  const earlier = messages[0]!
  const olderReads: { before: string; limit: string | null }[] = []
  const legacyOlderReads: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname === `/api${path}/message-window` && url.searchParams.has('before')) {
      olderReads.push({ before: url.searchParams.get('before')!, limit: url.searchParams.get('limit') })
    }
    if (url.pathname === `/api${path}/messages` && url.searchParams.has('before')) legacyOlderReads.push(url.search)
  })
  const response = page.waitForResponse(res => new URL(res.url()).pathname === `/api${path}/snapshot`)
  await page.goto(vista.origin + path)
  const snapshot = await response
  expect(new URL(snapshot.url()).searchParams.get('limit')).toBe('10')
  expect(snapshot.ok()).toBe(true)
  const saved: ConversationSnapshot = await snapshot.json()
  expect(saved.messages.map(message => message.id)).toEqual(messages.slice(-10).map(message => message.id))
  expect(saved.hasOlder).toBe(true)
  expect(saved.hasOlderEvents).toBe(true)
  expect(saved.events.filter(event => event.sequence >= saved.eventsBefore!).length).toBe(10)
  expect(saved.throughSequence).toBe((await vista.api(`${path}/checkpoint`)).throughSequence)
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByText('Mock reply: Question 11', { exact: true })).toBeVisible()
  expect(olderReads).toEqual([])
  const full: ConversationSnapshot = await vista.api(`${path}/snapshot`)
  expect(JSON.stringify(saved).length).toBeLessThan(JSON.stringify(full).length)
  const row = await scrollToMessage(page, earlier.sequence)
  await expect(row).toContainText('First archived question.')
  expect(legacyOlderReads).toEqual([])
  expect(olderReads[0]).toEqual({ before: String(saved.messages[0]!.sequence), limit: '3' })
  expect(olderReads.every(read => read.limit === '3')).toBe(true)
})

test('reopening a conversation closed by another client restores delivery and preserves its draft', async ({ page, vista }) => {
  const id = await start(page, vista)
  await page.locator('.sender-card textarea').fill('Keep this draft while closed')
  await vista.api(`/sessions/${id}/close`, { method: 'POST' })
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.locator('.sender-card')).toHaveCount(0)
  const closedStreams = await page.evaluate(() => (window as any).__conversationDelivery.streams)
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  await vista.api(`/sessions/${id}/open`, { method: 'POST' })
  await expect(page.locator('.sender-card textarea')).toBeEnabled()
  await expect(page.locator('.sender-card textarea')).toHaveValue('Keep this draft while closed')
  await expect.poll(() => page.evaluate(() => (window as any).__conversationDelivery.streams)).toBeGreaterThan(closedStreams)
  await send(page, vista, id, 2)
  await expect(page.locator('.messages article.assistant .markdown')).toHaveText(['Mock reply: Recovery round 1', 'Mock reply: Recovery round 2'])
  expect(vista.modelRequests).toHaveLength(2)
})

test('a valid checkpoint detects withheld records and replay failure falls back to a snapshot', async ({ page, vista }) => {
  let failedReplay = 0
  const snapshotSizes: (string | null)[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/snapshot')) snapshotSizes.push(url.searchParams.get('limit'))
  })
  await page.route('**/api/sessions/*/event-page?after=*', route => { failedReplay++; return route.fulfill({ status: 503, body: 'Injected replay failure' }) })
  const id = await start(page, vista)
  await page.evaluate(() => { (window as any).__conversationDelivery.drop = 'records' })
  await send(page, vista, id, 2)
  await expect(page.locator('.messages article.assistant .markdown')).toHaveText(['Mock reply: Recovery round 1', 'Mock reply: Recovery round 2'])
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  expect(snapshotSizes).toEqual(['10', '10'])
  expect(failedReplay).toBe(1)
  expect(vista.modelRequests).toHaveLength(2)
})

for (const failing of ['snapshot', 'context']) {
  test(`one failed initial ${failing} request cannot leave the conversation without a subscription`, async ({ page, vista }) => {
    let failures = 0, streams = 0
    await page.route(url => /^\/api\/sessions\/[^/]+\//.test(url.pathname) && url.pathname.endsWith(`/${failing}`), async route => {
      if (!failures++) return route.fulfill({ status: 503, body: 'Injected initial failure' })
      return route.continue()
    })
    page.on('request', request => { if (/^\/api\/sessions\/[^/]+\/events$/.test(new URL(request.url()).pathname)) streams++ })
    const id = await start(page, vista)
    await send(page, vista, id, 2)
    await expect(page.locator('.messages article.assistant .markdown').last()).toHaveText('Mock reply: Recovery round 2')
    expect(streams).toBe(1)
    expect(vista.modelRequests).toHaveLength(2)
  })
}

test('an unrecoverable view read stays visible after a successful send and manual retry repairs it', async ({ page, vista }) => {
  await page.clock.install()
  const id = await start(page, vista)
  let failing = true
  await page.route(url => /^\/api\/sessions\/[^/]+\/snapshot$/.test(url.pathname), route => failing ? route.fulfill({ status: 503, body: 'Injected unavailable snapshot' }) : route.continue())
  await page.route('**/api/sessions/*/event-page?after=*', route => failing ? route.fulfill({ status: 503, body: 'Injected unavailable replay' }) : route.continue())
  await page.evaluate(() => { (window as any).__conversationDelivery.drop = 'silent' })
  await send(page, vista, id, 2)
  await page.clock.fastForward(46_000)
  await page.clock.runFor(1500)
  await expect(page.locator('.conversation-sync-notice')).toContainText('could not be synchronized')
  await send(page, vista, id, 3)
  await expect(page.locator('.conversation-sync-notice')).toContainText('could not be synchronized')
  failing = false
  await page.getByRole('button', { name: 'Synchronize again', exact: true }).click()
  await expect(page.locator('.messages article.assistant .markdown')).toHaveText(Array.from({ length: 3 }, (_, i) => `Mock reply: Recovery round ${i + 1}`))
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  expect(vista.modelRequests).toHaveLength(3)
})

test('restored connectivity reconciles saved replies immediately without waiting for inactivity', async ({ page, vista }) => {
  const id = await start(page, vista)
  await page.evaluate(() => { (window as any).__conversationDelivery.drop = 'silent' })
  await send(page, vista, id, 2, true)
  await expect(page.locator('.messages article.assistant')).toHaveCount(1)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.locator('.messages article.assistant .markdown').last()).toHaveText('Mock reply: Recovery round 2')
  expect(vista.modelRequests).toHaveLength(2)
})

test('real server checkpoints keep a silent model healthy across two heartbeat intervals', { tag: '@desktop-only' }, async ({ page, vista }, info) => {
  test.setTimeout(50_000)
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await expect.poll(() => page.evaluate(() => (window as any).__conversationDelivery.checkpoints)).toBe(1)
  const release = vista.pauseModelReplies()
  try {
    await page.locator('.sender-card textarea').fill('Wait for the upstream model')
    await page.locator('.sender-card textarea').press('Enter')
    await expect.poll(() => vista.modelRequests.length).toBe(1)
    await expect.poll(() => page.evaluate(() => (window as any).__conversationDelivery.checkpoints), { timeout: 34_000 }).toBeGreaterThanOrEqual(3)
    expect(await page.evaluate(() => (window as any).__conversationDelivery.streams)).toBe(1)
    await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
    await expect(page.locator('.messages article.assistant')).toHaveCount(0)
  } finally { release() }
  await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Mock reply: Wait for the upstream model')
  expect(vista.modelRequests).toHaveLength(1)
})

test('returning to a tab preserves a healthy stream and recovers a missed saved reply without event pages', { tag: '@responsive' }, async ({ page, vista }) => {
  const id = await start(page, vista)
  const prefix = `/api/sessions/${id}/`
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith(prefix) && new URL(request.url()).searchParams.get('compact') !== '1') requests.push(path.slice(prefix.length))
  })
  const foreground = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  const check = page.waitForResponse(response => new URL(response.url()).pathname === `${prefix}checkpoint`)
  await foreground()
  await check
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  expect(requests.filter(path => ['checkpoint', 'events', 'event-page', 'snapshot'].includes(path))).toEqual(['checkpoint'])

  await page.evaluate(() => { (window as any).__conversationDelivery.drop = 'silent' })
  await send(page, vista, id, 2, true)
  // A short viewport can already have unmounted the first reply. Recovery
  // must be what makes the missing second reply appear, regardless of that.
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Mock reply: Recovery round 2' })).toHaveCount(0)
  // Count recovery only; the normal execution view can independently read compact history.
  requests.length = 0
  const timing = await page.evaluate(() => performance.now())
  await foreground()
  await expect(page.locator('.messages article.assistant .markdown').last()).toHaveText('Mock reply: Recovery round 2')
  const visible = await page.evaluate(() => performance.now())
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  const verified = await page.evaluate(() => performance.now())
  await test.info().attach('foreground timing (ms)', { contentType: 'application/json', body: JSON.stringify({ latestVisible: visible - timing, verified: verified - timing }) })
  expect(requests.filter(path => ['checkpoint', 'snapshot', 'event-page', 'events'].includes(path))).toEqual(['checkpoint', 'snapshot', 'events'])
  expect(vista.modelRequests).toHaveLength(2)
})
