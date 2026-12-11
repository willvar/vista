import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { openSettingsSection } from './settings-navigation'


test('view interests share one connection and release server work without reloading core snapshots', { tag: '@desktop-only' }, async ({page,vista},info)=>{
  const interests:string[][]=[],reads:string[]=[],streams:string[]=[]
  page.on('request',request=>{
    const path=new URL(request.url()).pathname
    if(path==='/api/events')streams.push(request.url())
    if(path==='/api/events/subscriptions')interests.push(request.postDataJSON().topics)
    if(request.method()==='GET'&&['/api/status','/api/sessions','/api/models'].includes(path))reads.push(path)
  })
  await page.goto(`${vista.origin}/settings/skills`)
  await expect(page.locator('[data-skill="system:vista-guide"]')).toBeVisible()
  await expect.poll(()=>interests.at(-1)).toContain('skills')
  const initialReads=reads.length,initialStreams=streams.length
  await openSettingsSection(page,'storage')
  await expect(page.locator('.storage-card').first()).toContainText('0 files')
  await expect.poll(()=>interests.at(-1)).toContain('storage')
  expect(interests.at(-1)).not.toContain('skills')
  const scannedAt=(await vista.api('/resource-storage')).stats.scannedAt
  await openSettingsSection(page,'statistics')
  await expect(page.locator('.statistics-totals')).toBeVisible()
  await expect.poll(()=>interests.at(-1)).toContain('statistics')
  expect(interests.at(-1)).not.toContain('storage')
  await openSettingsSection(page,'storage')
  await expect(page.locator('.storage-card').first()).toContainText('0 files')
  await expect.poll(()=>interests.at(-1)).toContain('storage')
  await page.waitForTimeout(300)
  expect((await vista.api('/resource-storage')).stats.scannedAt).toBe(scannedAt)
  await openSettingsSection(page,'general')
  await expect.poll(()=>interests.at(-1)?.includes('statistics')).toBe(false)
  expect(reads.length).toBe(initialReads)
  expect(streams.length).toBe(initialStreams)
  await expect(page.locator('.state-sync-error')).toHaveCount(0)
})

test('workspace initializes each snapshot once and keeps one stream without periodic requests', { tag: ['@smoke', '@desktop-only'] }, async ({ page, vista }, info) => {
  test.setTimeout(45_000)
  await page.goto('about:blank')
  const reads: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && ['/api/models', '/api/sessions', '/api/status'].includes(path)) reads.push(path)
  })
  await page.goto(vista.origin + '/')
  await expect(page.locator('.sender-card textarea')).toBeVisible()
  await expect.poll(async () => (await vista.api('/status')).eventStreams).toBe(1)
  await page.waitForTimeout(700)
  expect([...reads].sort()).toEqual(['/api/models', '/api/sessions', '/api/status'])
  const settled = reads.length
  // Covers three former five-second polls and the SSE checkpoint heartbeat.
  await page.waitForTimeout(16_000)
  expect(reads.slice(settled)).toEqual([])
  await expect(page.locator('.state-sync-error')).toHaveCount(0)
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`startup mark respects ${reducedMotion} and does not delay readiness`, { tag: '@responsive' }, async ({ page, vista }) => {
    await page.emulateMedia({ reducedMotion })
    // Hold the initial model snapshot, then let it finish while the first animation frame is active.
    await page.clock.install()
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route(/\/api\/models(?:\?|$)/, async route => {
      await held
      await route.continue()
    })
    let releaseScripts!: () => void
    const scripts = new Promise<void>(resolve => { releaseScripts = resolve })
    await page.route(/\/assets\/[^/]+\.js$/, async route => { await scripts; await route.continue() })
    const requested: string[] = []
    page.on('request', request => { requested.push(new URL(request.url()).pathname) })
    let releaseArtwork!: () => void
    const artwork = new Promise<void>(resolve => { releaseArtwork = resolve })
    await page.route(/\/assets\/loading-[^/]+\.svg$/, async route => { await artwork; await route.continue() })
    const waiting = page.locator('.state-sync-loading')
    try {
      await page.goto(vista.origin, { waitUntil: 'commit' })
      if (reducedMotion === 'no-preference') {
        const poster = waiting.locator('.vista-startup-mark > img')
        await expect(poster).toBeVisible()
        expect(await poster.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
      }
      releaseArtwork()
      const bootImage = waiting.locator('picture img')
      await expect(bootImage).toBeVisible()
      await expect.poll(() => bootImage.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
      expect(requested.some(path => /\/loading-[^/]+\.svg$/.test(path))).toBe(reducedMotion !== 'reduce')
      if (reducedMotion === 'reduce') expect(requested.some(path => /\/activity-[^/]+\.svg$/.test(path))).toBe(false)
      releaseScripts()
      await expect(waiting).toHaveText('Loading…')
      const mark = waiting.locator('.vista-startup-mark')
      await expect(mark).toBeVisible()
      await expect(mark.locator(reducedMotion === 'reduce' ? '.vista-mark img:visible' : ':scope > img')).toBeVisible()
      if (reducedMotion === 'reduce') await expect(mark.locator(':scope > img')).toHaveCount(0)
    } finally { releaseArtwork(); releaseScripts(); release() }
    await expect(waiting).toHaveCount(0)
  })
}

test('a cold conversation link shows slow loading instead of a false empty workspace', { tag: '@responsive' }, async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await vista.api(`/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Cold link destination' }) })
  await page.goto('about:blank')
  await page.clock.install()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const waiting = ['models', 'sessions'].map(topic => page.waitForRequest(request => new URL(request.url()).pathname === `/api/${topic}`))
  await page.route(/\/api\/(models|sessions)(?:\?|$)/, async route => {
    await held
    await route.continue()
  })
  const loading = page.locator('.state-sync-loading')
  try {
    await page.goto(`${vista.origin}/sessions/${session.id}`)
    await Promise.all(waiting)
    await expect(page.locator('.sidebar-empty, .sender-setup, .session-setup-notice, .sender-card textarea')).toHaveCount(0)
    await expect(loading).toHaveText('Loading…')
    await page.clock.fastForward(5_100)
    await expect(loading).toHaveText('Loading is taking longer than usual. Still waiting for Vista…')
    await expect(loading).toBeVisible()
  } finally { release() }
  await expect(page.getByRole('heading', { name: 'Cold link destination' })).toBeVisible()
  await expect(page.locator('.sender-card textarea')).toBeEnabled()
  await expect(loading).toHaveCount(0)
})

test.describe('unconfigured workspace startup', () => {
  test.use({ configuredProvider: false })

  test('failed startup offers retry before showing confirmed empty states', async ({ page, vista }) => {
    await page.goto('about:blank')
    let fail = true
    await page.route(/\/api\/events(?:\?|$)/, async route => {
      if (fail) await route.fulfill({ status: 503, body: 'Temporarily unavailable' })
      else await route.continue()
    })
    await page.goto(vista.origin + '/')
    const notice = page.locator('.state-sync-error')
    await expect(notice).toBeVisible()
    await expect(page.locator('.sidebar-empty, .sender-setup')).toHaveCount(0)
    fail = false
    await notice.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(page.locator('.sender-setup')).toBeVisible()
    await expect(page.locator('.sidebar-empty')).toHaveText('Create a session to start a task.')
    await expect(notice).toHaveCount(0)
    await expect(page.locator('.state-sync-loading')).toHaveCount(0)
  })
})

test('another client changes the sidebar without refreshing the model inventory', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await expect(page.locator(`.session-card[data-session-id="${session.id}"]`)).toBeAttached()
  await page.waitForTimeout(300)
  let modelReads = 0
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/models') modelReads++ })
  await vista.api(`/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Changed in another client' }) })
  await expect(page.locator(`.session-card[data-session-id="${session.id}"]`)).toContainText('Changed in another client')
  expect(modelReads).toBe(0)
})

test('reading a reply in another client clears unread without querying workspace metadata', { tag: '@desktop-only' }, async ({ page, vista }, info) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await vista.api(`/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Unread synchronization' }) })
  await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Reply in another client' }) })
  const row = page.locator(`.session-card[data-session-id="${session.id}"]`)
  await expect(row.locator('.unread.session-indicator')).toBeAttached()
  await page.waitForTimeout(350)
  const reads: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && ['/api/models', '/api/sessions', '/api/status'].includes(path)) reads.push(path)
  })
  const reply = (await vista.api(`/sessions/${session.id}/messages`)).find((message: { role: string }) => message.role === 'assistant')
  await vista.api(`/sessions/${session.id}/read`, { method: 'POST', body: JSON.stringify({ sequence: reply.sequence }) })
  await expect(row.locator('.unread.session-indicator')).toHaveCount(0)
  await page.waitForTimeout(350)
  expect(reads).toEqual([])
})

test.describe('message lifecycle request counts', () => {
  test.use({ progressCalls: 3 })

  test('tool progress keeps replies live without refreshing workspace state for each step', { tag: '@desktop-only' }, async ({ page, vista }, info) => {
    await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ manualModelKey: 'test' }) })
    const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
    await vista.api(`/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Message request counts' }) })
    await page.goto(`${vista.origin}/sessions/${session.id}`)
    const sender = page.locator('.sender-card textarea')
    await expect(sender).toBeEnabled()
    await page.waitForTimeout(350)
    const requests: string[] = []
    page.on('request', request => { requests.push(request.method() + ' ' + new URL(request.url()).pathname) })
    const count = (path: string) => requests.filter(request => request === path).length
    const release = vista.pauseModelReplies()
    let started: { sessions: number; status: number }
    try {
      await sender.fill('Measure a tool-driven turn')
      await sender.press('Enter')
      await expect.poll(() => vista.modelRequests.length).toBe(1)
      await expect(page.locator(`.session-card[data-session-id="${session.id}"] .session-indicator.running`)).toBeAttached()
      await page.waitForTimeout(350)
      started = { sessions: count('GET /api/sessions'), status: count('GET /api/status') }
    } finally { release() }
    await expect(page.locator('.messages article.assistant:not(.main-output) .markdown')).toHaveText('Final progress answer.')
    await expect(page.locator(`.session-card[data-session-id="${session.id}"] .session-indicator.running`)).toHaveCount(0)
    await page.waitForTimeout(350)
    const totals = { sessions: count('GET /api/sessions'), status: count('GET /api/status'), models: count('GET /api/models'), preferences: count('PATCH /api/preferences') }
    await info.attach('message-request-counts', { body: JSON.stringify({ started, totals, requests }, null, 2), contentType: 'application/json' })
    expect(started).toEqual({ sessions: 0, status: 0 })
    expect(totals.status).toBe(0)
    expect(totals.sessions).toBe(0)
    expect(totals.models).toBe(0)
    expect(totals.preferences).toBe(0)
    expect(vista.modelRequests).toHaveLength(4)
    await expect(page.locator('.state-sync-error, .conversation-sync-notice')).toHaveCount(0)
  })
})

async function stateDeliveryFault(page: Page) {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    const control = { drop: false, opened: 0, withheld: '' }
    const decoder = new TextDecoder()
    Object.assign(window, { stateStreamTest: control })
    window.fetch = async (input, init) => {
      const response = await original(input, init)
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url, location.href).pathname
      if (path !== '/api/events' || !response.body) return response
      control.opened++
      const reader = response.body.getReader()
      return new Response(new ReadableStream<Uint8Array>({
        async start(sink) {
          try {
            while (true) {
              const result = await reader.read()
              if (result.done) { sink.close(); return }
              if (!control.drop) sink.enqueue(result.value)
              else control.withheld += decoder.decode(result.value, { stream: true })
            }
          } catch (error) { try { sink.error(error) } catch {} }
          finally { reader.releaseLock() }
        },
        cancel() { return reader.cancel().catch(() => {}) },
      }), { headers: response.headers, status: response.status })
    }
  })
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

for (const action of ['Close', 'Delete'] as const) {
  test(`acknowledged ${action.toLowerCase()} updates the sidebar with state delivery delayed`, { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
    await stateDeliveryFault(page)
    const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Delayed workspace state' }) })
    await page.goto(vista.origin + '/')
    if (isMobile) await page.getByRole('button', { name: 'Open sessions', exact: true }).tap()
    const row = page.locator(`.session-card[data-session-id="${session.id}"]`)
    await expect(row).toBeVisible()
    await page.evaluate(() => { (window as unknown as { stateStreamTest: { drop: boolean } }).stateStreamTest.drop = true })

    const committed = gate()
    const acknowledge = gate()
    const repair = gate()
    const releaseRepair = gate()
    const mutation = `/api/sessions/${session.id}/group${action === 'Close' ? '/close' : ''}`
    await page.route(url => url.pathname === mutation, async route => {
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      committed.resolve()
      await acknowledge.promise
      await route.fulfill({ response })
    })
    await page.route(url => url.pathname === '/api/sessions' && url.searchParams.get('open') === 'true', async route => {
      repair.resolve()
      await releaseRepair.promise
      await route.continue()
    })
    try {
      await row.getByRole('button', { name: 'Session menu', exact: true }).click()
      await page.getByRole('menuitem', { name: action, exact: true }).click()
      await page.getByRole('dialog', { name: action + ' session?', exact: true }).locator('.ui-modal-footer').getByRole('button', { name: action, exact: true }).click()
      await committed.promise
      await expect(row).toBeVisible()
      acknowledge.resolve()
      // Neither the held HTTP repair nor the state stream can remove this row.
      await expect(row).toHaveCount(0)
      await repair.promise
      const pageRepaired = page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions' && new URL(r.url()).searchParams.get('open') === 'true')
      releaseRepair.resolve()
      const response = await pageRepaired
      expect((await response.json()).total).toBe(0)
      await expect(row).toHaveCount(0)
    } finally {
      acknowledge.resolve()
      releaseRepair.resolve()
    }
  })
}

test.describe('new conversations', () => {
  test.use({ replyWithPrompt: true })

  test('first and subsequent replies update the sidebar without sessions or status reads', { tag: '@desktop-only' }, async ({ page, vista }, info) => {
    await page.goto(vista.origin + '/')
    await expect(page.locator('.sender-card textarea')).toBeEnabled()
    await page.waitForTimeout(350)
    const reads: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'GET' && ['/api/models', '/api/sessions', '/api/status'].includes(path)) reads.push(path)
    })
    const replies = page.locator('.messages article.assistant:not(.main-output) .markdown')
    for (const content of ['First pushed turn', 'Second pushed turn']) {
      await page.locator('.sender-card textarea').fill(content)
      await page.locator('.sender-card textarea').press('Enter')
      await expect(replies.last()).toHaveText('Mock reply: ' + content)
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    }
    await expect(replies).toHaveCount(2)
    await expect(page.locator('.session-card .session-indicator.running')).toHaveCount(0)
    await expect(page.locator('.session-card').first()).toContainText('E2E conversation')
    await page.waitForTimeout(350)
    expect(reads).toEqual([])
    expect(vista.modelRequests).toHaveLength(2)
    await expect(page.locator('.state-sync-error, .conversation-sync-notice')).toHaveCount(0)
  })
})

function withheldState(page: Page) {
  return page.evaluate(() => (window as unknown as { stateStreamTest: { withheld: string } }).stateStreamTest.withheld)
}

test('a heartbeat repairs a lost state payload without reconnecting or polling unchanged topics', { tag: '@desktop-only' }, async ({ page, vista }, info) => {
  test.setTimeout(30_000)
  const other = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await stateDeliveryFault(page)
  await page.goto(vista.origin + '/')
  const row = page.locator(`.session-card[data-session-id="${other.id}"]`)
  await expect(row).toBeAttached()
  await expect.poll(() => page.evaluate(() => (window as unknown as { stateStreamTest: { opened: number } }).stateStreamTest.opened)).toBe(1)
  const reads: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && ['/api/models', '/api/sessions', '/api/status'].includes(path)) reads.push(path)
  })
  await page.evaluate(() => { (window as unknown as { stateStreamTest: { drop: boolean } }).stateStreamTest.drop = true })
  await vista.api(`/sessions/${other.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Repaired by heartbeat' }) })
  await expect.poll(() => withheldState(page)).toContain('Repaired by heartbeat')
  await expect(row).not.toContainText('Repaired by heartbeat')
  await page.evaluate(() => { (window as unknown as { stateStreamTest: { drop: boolean } }).stateStreamTest.drop = false })
  await expect(row).toContainText('Repaired by heartbeat', { timeout: 20_000 })
  expect(reads).toEqual(['/api/sessions'])
  expect(await page.evaluate(() => (window as unknown as { stateStreamTest: { opened: number } }).stateStreamTest.opened)).toBe(1)
  await expect(page.locator('.state-sync-error')).toHaveCount(0)
})

test('foreground recovery reconciles withheld global updates and preserves the current draft', async ({ page, vista }) => {
  const selected = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const other = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await stateDeliveryFault(page)
  await page.goto(`${vista.origin}/sessions/${selected.id}`)
  await expect(page.locator('.sender-card textarea')).toBeVisible()
  await page.locator('.sender-card textarea').fill('Preserve this draft through reconnection')
  const row = page.locator(`.session-card[data-session-id="${other.id}"]`)
  await expect(row).toBeAttached()
  await expect.poll(() => page.evaluate(() => (window as unknown as { stateStreamTest: { opened: number } }).stateStreamTest.opened)).toBe(1)
  await page.evaluate(() => { (window as unknown as { stateStreamTest: { drop: boolean } }).stateStreamTest.drop = true })
  await vista.api(`/sessions/${other.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Recovered global change' }) })
  await expect.poll(() => withheldState(page)).toContain('Recovered global change')
  await expect(row).not.toContainText('Recovered global change')
  await page.evaluate(() => {
    (window as unknown as { stateStreamTest: { drop: boolean } }).stateStreamTest.drop = false
    window.dispatchEvent(new Event('online'))
  })
  await expect(row).toContainText('Recovered global change')
  await expect(page.locator('.sender-card textarea')).toHaveValue('Preserve this draft through reconnection')
  await expect(page.locator('.state-sync-error')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as unknown as { stateStreamTest: { opened: number } }).stateStreamTest.opened)).toBeGreaterThan(1)
})
