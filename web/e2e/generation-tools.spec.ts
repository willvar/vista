import { createServer, type Server } from 'node:http'
import { test, expect, type VistaFixture } from './fixtures'
import { closeSettings } from './settings-navigation'
import { scrollToConversationEntry } from './conversation-scroll'
import type { Message, StreamEvent } from '@vista/client'
import type { Page } from '@playwright/test'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLW8AAAAASUVORK5CYII=', 'base64')
const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex')
function waitListening(server: Server) {
  return new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('expected TCP loopback'))
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}
const testKey = 'fixture-media-credential'
const advertised = [
  { id: 'gateway-chat', name: 'Gateway Chat', input_modalities: ['text'] },
  { id: 'fixture-image', name: 'Fixture Canvas', type: 'image', endpoints: ['/images/generations'] },
  { id: 'fixture-video', name: 'Fixture Clip', type: 'video', input_modalities: ['text', 'image'], api: 'xai-video' },
  { id: 'fixture-decider', name: 'Fixture Judge', type: 'decision', output_modalities: ['text'], endpoints: ['/systemone'] },
  { id: 'fixture-unknown', name: 'Unconfirmed Motion', type: 'video', endpoints: ['/videos/generations'] },
]
async function connect(vista: VistaFixture, endpoint: string, name = 'Existing test gateway', account = 'account-a') {
  const settings = await vista.api('/provider-config', { method: 'POST', body: JSON.stringify({
    name, provider: 'openai-responses', providerId: 'custom',
    baseUrl: endpoint + '/gateway', credentialMode: 'x-api-key', apiKey: testKey, headers: { 'X-Fixture-Account': account },
  }) })
  expect(JSON.stringify(settings)).not.toContain(testKey)
  const connection = settings.models.find((row: { name?: string }) => row.name === name).connectionId as string
  await expect.poll(async () => (await vista.api('/generation-models')).filter((row: { connection: string }) => row.connection === connection).length).toBe(3)
  return connection
}
async function bind(vista: VistaFixture, kind: string, connection: string, model: string) {
  const settings = await vista.api('/model-config')
  return vista.api('/model-config', { method: 'PATCH', body: JSON.stringify({ revision: settings.settingsRevision, generation: { kind, model, connection } }) })
}

async function mediaSourceSequence(page: Page, vista: VistaFixture, prompt: string) {
  await expect(page).toHaveURL(/\/sessions\/[^/?#]+$/)
  const sessionPath = new URL(page.url()).pathname
  let sequence = 0
  await expect.poll(async () => {
    const messages: Message[] = await vista.api(`${sessionPath}/messages`)
    sequence = messages.find(message => message.role === 'user' && message.content === prompt)?.sequence ?? 0
    return sequence
  }).toBeGreaterThan(0)
  return sequence
}

function reachMediaSource(page: Page, sequence: number) {
  // The result keeps its originating prompt even if another turn arrived first.
  return scrollToConversationEntry(page, `.generation-row[data-generation-source="${sequence}"]`, sequence)
}

test.use({ replyWithPrompt: true, imageModel: true })

test('chooses classified media and decision models by name from saved connections', { tag: '@responsive' }, async ({ page, vista }) => {
  const requests: { path: string; hasSavedAuth: boolean; body?: any }[] = []
  let ready = false
  const fixture = createServer(async (req, res) => {
    const path = req.url || ''
    const chunks: Buffer[] = []
    for await (const part of req) chunks.push(Buffer.from(part as Uint8Array))
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const hasSavedAuth = req.headers['x-api-key'] === testKey && req.headers['x-fixture-account'] === 'account-a' && !req.headers.authorization
    requests.push({ path, body, hasSavedAuth })
    res.setHeader('content-type', 'application/json')
    if (path === '/gateway/models') return res.end(JSON.stringify({ data: advertised }))
    if (path === '/gateway/images/generations') {
      // Reject an incorrect saved binding or unsupported image fields.
      if (req.method !== 'POST' || !hasSavedAuth || body?.model !== 'fixture-image' || body?.n !== 1 ||
        typeof body?.prompt !== 'string' || !body.prompt.trim() || Object.keys(body).sort().join(',') !== 'model,n,prompt') {
        return res.writeHead(400).end(JSON.stringify({ error: 'Image request does not match the provider contract' }))
      }
      return res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    }
    if (path === '/gateway/videos/generations') return res.end(JSON.stringify({ request_id: 'job-saved' }))
    if (path === '/gateway/videos/job-saved') return res.end(JSON.stringify(ready ? { status: 'done', video: { url: '/gateway/video-resource' } } : { status: 'pending' }))
    if (path === '/gateway/video-resource') { res.setHeader('content-type', 'video/mp4'); return res.end(mp4) }
    if (path === '/gateway/systemone') return res.end(JSON.stringify({ answers: { ready: { type: 'noul', noul: 0.97 } } }))
    res.writeHead(404).end()
  })
  try {
    const endpoint = await waitListening(fixture)
    const connection = await connect(vista, endpoint)
    await connect(vista, endpoint, 'Other test gateway', 'account-b')
    const roster = await vista.api('/generation-models')
    expect(roster.filter((row: { connection: string }) => row.connection === connection).map((row: { model: string }) => row.model)).toEqual(['fixture-image', 'fixture-video', 'fixture-decider'])
    expect(JSON.stringify(roster)).not.toMatch(/"adapter"|fixture-unknown|"apiKey"|"baseUrl"/)
    expect((await vista.api('/models')).models.map((row: { id: string }) => row.id)).not.toContain('fixture-decider')
    expect((await vista.api('/models')).models.map((row: { id: string }) => row.id)).not.toContain('fixture-image')
    await page.goto(`${vista.origin}/settings/models`)
    const bindings = page.locator('.generation-settings .generation-binding')
    await expect(bindings).toHaveCount(4)
    for (const binding of await bindings.all()) {
      await expect.poll(() => binding.evaluate(element => {
        const bounds = element.getBoundingClientRect()
        const label = element.querySelector(':scope > label, label[for="generation-chat-model"]')!.getBoundingClientRect()
        const select = element.querySelector('.ui-select')!.getBoundingClientRect()
        return select.width > 0 && label.bottom <= select.top + 1
          && Math.abs(label.left - select.left) <= 1 && select.right <= bounds.right + 1
      }), { message: 'Each purpose places its model picker below the label' }).toBe(true)
    }
    await expect(page.locator('.generation-settings').getByRole('combobox')).toHaveCount(5)
    for (const [purpose, name, id] of [['image', 'Fixture Canvas', 'fixture-image'], ['video', 'Fixture Clip', 'fixture-video'], ['decision', 'Fixture Judge', 'fixture-decider']] as const) {
      const row = page.locator(`[data-generation-purpose="${purpose}"]`)
      const picker = row.getByRole('combobox')
      await expect(picker).toBeEnabled()
      await picker.click()
      await picker.fill(name)
      const popup = page.locator('.ui-select-dropdown:visible')
      await expect(popup.getByRole('option', { name, exact: true })).toHaveCount(2)
      const option = popup.getByRole('group', { name: 'Existing test gateway', exact: true }).getByRole('option', { name, exact: true })
      await expect(page.locator('.generation-fields, .generation-settings input[list], .generation-settings input[type=password]')).toHaveCount(0)
      const save = page.waitForRequest(r => r.method() === 'PATCH' && new URL(r.url()).pathname === '/api/model-config')
      await option.click()
      expect((await save).postDataJSON().generation).toEqual({ kind: purpose, connection, model: id })
      await expect(row.locator('.ui-select-selection-item')).toHaveText(`Existing test gateway · ${name}`)
    }
    const settings = await vista.api('/model-config')
    expect(settings.generation.map((row: { connection: string; adapter: string }) => [row.connection, row.adapter])).toEqual([[connection, 'openai'], [connection, 'xai'], [connection, 'openrouter']])
    expect(JSON.stringify(settings)).not.toContain(testKey)
    await closeSettings(page)
    const sender = page.locator('.sender-card textarea')
    await expect(page.locator('.composer-model')).toHaveCount(0)
    await sender.fill('Fixture image')
    await sender.press('Control+Enter')
    const imageSequence = await mediaSourceSequence(page, vista, 'Fixture image')
    // Wait for the saved answer before leaving the tail. An early visit can
    // still be following when the final row arrives and refits the window.
    await expect(page.locator('article.assistant[data-reply-sequence]')).toHaveCount(1)
    await reachMediaSource(page, imageSequence)
    const image = page.locator('[data-generation-kind="image"]')
    await expect(image).toHaveAttribute('data-generation-status', 'succeeded')
    await expect(image.locator('button.message-file[data-file-kind="image"] .message-file-name')).toHaveText('generated.png')
    const imageURL = await image.locator('img.message-file-thumbnail').getAttribute('src')
    const hash = imageURL?.split('/').at(-1)
    expect(hash).toMatch(/^[a-f0-9]{64}$/)
    await expect(image.locator('details')).toHaveCount(0)
    const resourceIdTrigger = image.getByRole('button', { name: 'Resource ID', exact: true })
    await resourceIdTrigger.click()
    await expect(image.locator('.ui-collapsible-content code')).toHaveText(hash!)
    await resourceIdTrigger.click()
    const sessionId = new URL(page.url()).pathname.split('/').at(-1)!
    const original = await page.request.get(vista.origin + imageURL)
    expect(original.status()).toBe(200)
    expect(await original.body()).toEqual(png)
    expect(requests.filter(r => r.path === '/gateway/images/generations')).toHaveLength(1)
    await expect.poll(() => image.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
    await expect(image.locator('a[download]')).toHaveCount(0)
    await image.getByRole('button', { name: 'Enlarge image 1' }).click()
    const preview = page.getByRole('dialog', { name: 'generated.png', exact: true })
    await expect(preview.getByRole('img')).toBeVisible()
    await expect(preview.getByRole('link', { name: 'Download original image' })).toHaveAttribute('href', imageURL! + '?download=1')
    await expect(preview.locator('a[target="_blank"]')).toHaveCount(0)
    await preview.getByRole('button', { name: 'Close' }).click()
    await expect(preview).toBeHidden()
    await sender.fill(`Fixture video ${hash}`)
    await sender.press('Control+Enter')
    const videoSequence = await mediaSourceSequence(page, vista, `Fixture video ${hash}`)
    await reachMediaSource(page, videoSequence)
    const video = page.locator('[data-generation-kind="video"]')
    await expect(video).toHaveAttribute('data-generation-status', 'started')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(() => video.locator('.generation-activity').evaluate(el => getComputedStyle(el, '::after').animationName)).toContain('generation-indeterminate')
    await sender.fill('Can we continue while the clip is queued?')
    await sender.press('Control+Enter')
    await expect(page.locator('article.assistant').filter({ hasText: 'Can we continue while the clip is queued?' })).toBeVisible()
    await reachMediaSource(page, videoSequence)
    await expect(video).toHaveAttribute('data-generation-status', 'started')
    ready = true
    let completedVideo = 0
    await expect.poll(async () => {
      const events: StreamEvent[] = await vista.api(`/sessions/${sessionId}/event-page`)
      completedVideo = events.find(({ kind, data }) => kind === 'tool' && data.status === 'succeeded' &&
        data.tool?.name === 'generate_video' && data.tool.sourceSequence === videoSequence)?.sequence ?? 0
      return completedVideo
    }).toBeGreaterThan(videoSequence)
    // The completion can move outside the short viewport after the intervening reply.
    const completedRow = `.generation-row[data-generation-source="${videoSequence}"][data-timeline-sequence="${completedVideo}"]`
    await scrollToConversationEntry(page, completedRow, completedVideo, 'end')
    await expect(video).toHaveAttribute('data-generation-status', 'succeeded')
    await expect(video.locator('.generation-activity')).toHaveCount(0)
    const file = video.locator('.message-file[data-file-kind="video"]')
    await expect(file).toHaveAttribute('data-file-action', 'play')
    await expect(file.locator('.message-file-name')).toHaveText('generated.mp4')
    const link = await file.getAttribute('href')
    expect(await (await page.request.get(vista.origin + link)).body()).toEqual(mp4)
    const submissions = requests.filter(r => r.path === '/gateway/videos/generations')
    expect(submissions).toHaveLength(1)
    expect(submissions[0]?.body.image.url).toBe('data:image/png;base64,' + png.toString('base64'))
    await sender.fill('Fixture decision')
    await sender.press('Control+Enter')
    await expect.poll(() => requests.some(r => r.path === '/gateway/systemone')).toBe(true)
    expect(requests.filter(r => ['/gateway/images/generations', '/gateway/videos/generations', '/gateway/systemone'].includes(r.path)).every(r => r.hasSavedAuth)).toBe(true)
    await page.reload()
    await scrollToConversationEntry(page, completedRow, completedVideo)
    await expect(video).toHaveAttribute('data-generation-status', 'succeeded')
    const outsider = await vista.api('/sessions', { method: 'POST', body: '{}' })
    expect(outsider.id).not.toBe(sessionId)
    expect((await page.request.get(`${vista.origin}/api/sessions/${outsider.id}/resources/${hash}`)).status()).toBe(404)
  } finally { fixture.closeAllConnections(); await new Promise<void>(r => fixture.close(() => r())) }
})

test('disabling a connection clears its specialized model choices and enabling it does not restore them', { tag: '@responsive' }, async ({ page, vista }) => {
  const fixture = createServer((req, res) => {
    if (req.url !== '/gateway/models') return res.writeHead(404).end()
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: advertised }))
  })
  try {
    const account = 'Existing test gateway'
    const connection = await connect(vista, await waitListening(fixture), account)
    for (const [purpose, model] of [['image', 'fixture-image'], ['video', 'fixture-video'], ['decision', 'fixture-decider']]) {
      await bind(vista, purpose!, connection, model!)
    }
    await page.goto(`${vista.origin}/settings/models`)
    const specialized = page.locator('[data-generation-purpose]:not([data-generation-purpose="chat"])')
    const selected = specialized.locator('.ui-select-selection-item:not(.ui-select-placeholder)')
    await expect(selected).toHaveText(['Fixture Canvas', 'Fixture Clip', 'Fixture Judge'].map(name => `${account} · ${name}`))
    const toggle = page.getByRole('switch', { name: `Enable ${account}`, exact: true })
    await toggle.click()
    const dialog = page.getByRole('dialog', { name: 'Disable provider connection', exact: true })
    await expect(dialog.getByRole('listitem')).toHaveText(['Generate images', 'Generate videos', 'Classification and scoring'])
    await dialog.getByRole('button', { name: 'Disable provider connection', exact: true }).click()
    await expect(toggle).not.toBeChecked()
    await expect(selected).toHaveCount(0)
    await expect(page.locator('.generation-settings > h3 + .generation-models-hint')).toContainText('enabled connections')
    await expect(specialized.locator('.generation-note')).toHaveCount(0)
    // The other connection still offers image and decision models, but no video model.
    await expect(specialized.locator('.ui-select-placeholder')).toHaveText(['Not configured', 'No models available', 'Not configured'])
    await expect(specialized.getByRole('combobox', { name: 'Generate videos' })).toBeDisabled()
    expect((await vista.api('/model-config')).generation).toEqual([])
    expect((await vista.api('/generation-models')).some((row: { connection: string }) => row.connection === connection)).toBe(false)
    await toggle.click()
    await expect(toggle).toBeChecked()
    await page.reload()
    await expect(specialized.getByRole('combobox', { name: 'Generate images', exact: true })).toBeEnabled()
    await expect(selected).toHaveCount(0)
    expect((await vista.api('/model-config')).generation).toEqual([])
  } finally { fixture.closeAllConnections(); await new Promise<void>(resolve => { fixture.close(() => resolve()) }) }
})

test('same-run generated images appear once after generation, including on reload', { tag: '@responsive' }, async ({ page, vista }) => {
  let complete!: () => void
  const gate = new Promise<void>(resolve => { complete = resolve })
  const fixture = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/gateway/models') return res.end(JSON.stringify({ data: advertised }))
    if (req.url === '/gateway/images/generations' && req.method === 'POST') {
      await gate
      return res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    }
    res.writeHead(404).end()
  })
  try {
    await bind(vista, 'image', await connect(vista, await waitListening(fixture)), 'fixture-image')
    await page.goto(vista.origin)
    const sender = page.locator('.sender-card textarea')
    await sender.fill('Fixture image inline')
    await sender.press('Control+Enter')
    const source = await mediaSourceSequence(page, vista, 'Fixture image inline')
    // A saved prompt does not make its generation row available yet. Let the
    // following viewport publish the pending card before taking scroll control.
    const pending = page.locator(`[data-generation-source="${source}"] [data-generation-kind="image"][data-generation-status="started"]`)
    await expect(pending).toContainText('Generating image')
    await reachMediaSource(page, source)
    const activity = pending.locator('.generation-activity')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(() => activity.evaluate(el => getComputedStyle(el, '::after').animationName)).toContain('generation-indeterminate')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(activity).toBeVisible()
    await expect.poll(() => activity.evaluate(el => getComputedStyle(el, '::after').animationName)).toBe('none')
    complete()
    const reply = page.locator('.message-row.assistant').filter({ has: page.getByRole('img', { name: 'Fixture generated image' }) })
    // Inspecting the pending animation scrolls away from the live tail.
    const sessionPath = new URL(page.url()).pathname
    await expect.poll(async () => (await vista.api(`${sessionPath}/messages`) as Message[])
      .some(message => message.role === 'assistant' && message.content.includes('![Fixture generated image]'))).toBe(true)
    const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
    await expect.poll(async () => await reply.isVisible() || await jump.isVisible()).toBe(true)
    if (await jump.isVisible()) await jump.click()
    await expect(reply).toBeVisible()
    for (const reload of [false, true]) {
      if (reload) { await page.reload(); await expect(reply).toBeVisible() }
      await reachMediaSource(page, source)
      const progress = page.locator('.message-row[data-progress]').filter({ hasText: 'Preparing the image.' })
      const card = page.locator(`.generation-row[data-generation-source="${source}"]`)
      await expect(card.locator('.generation-card')).toHaveAttribute('data-generation-status', 'succeeded')
      await expect(card.locator('img, .generation-activity')).toHaveCount(0)
      await expect(reply.locator('button.message-file[data-file-kind="image"] img.message-file-thumbnail')).toHaveCount(1)
      await expect(reply.locator('a[download]')).toHaveCount(0)
      expect(Number(await card.getAttribute('data-timeline-sequence'))).toBeGreaterThan(Number(await progress.getAttribute('data-timeline-sequence')))
      expect(Number(await card.getAttribute('data-timeline-sequence'))).toBeLessThan(Number(await reply.getAttribute('data-timeline-sequence')))
    }
  } finally {
    complete()
    fixture.closeAllConnections()
    await new Promise<void>(resolve => fixture.close(() => resolve()))
  }
})

for (const stop of ['media', 'execution'] as const) {
  test(`stops a pending ${stop} without resubmitting or declaring upstream cancellation`, { tag: '@responsive' }, async ({ page, vista }) => {
    let posts = 0
    const fixture = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/gateway/videos/generations' && req.method === 'POST') { posts++; return res.end('{"request_id":"still-pending"}') }
      if (req.url === '/gateway/videos/still-pending') return res.end('{"status":"pending"}')
      if (req.url === '/gateway/models') return res.end(JSON.stringify({ data: advertised }))
      res.writeHead(404).end()
    })
    const releaseReply = vista.pauseModelReplies()
    try {
      await bind(vista, 'video', await connect(vista, await waitListening(fixture)), 'fixture-video')
      await page.goto(vista.origin)
      const sender = page.locator('.sender-card textarea')
      await sender.fill('Fixture video')
      await sender.press('Control+Enter')
      const sequence = await mediaSourceSequence(page, vista, 'Fixture video')
      // The prompt can be saved before generation has started. Keep following
      // the live tail until the actual pending card arrives; do not seek an
      // as-yet-unrendered generation by scrolling around the prompt sequence.
      await expect(page.locator(`.message-row.user[data-timeline-sequence="${sequence}"]`)).toContainText('Fixture video')
      releaseReply()
      await expect.poll(() => posts).toBe(1)
      const card = page.locator(`.generation-row[data-generation-source="${sequence}"] [data-generation-kind="video"]`)
      await expect(card).toHaveAttribute('data-generation-status', 'started')
      await card.scrollIntoViewIfNeeded()
      await expect(card).toBeInViewport()
      if (stop === 'media') {
        await sender.fill('Fixture stop generation')
        await sender.press('Control+Enter')
        await expect(page.locator('article.assistant').filter({ hasText: 'Fixture stop processed.' })).toBeVisible()
      } else await page.getByRole('button', { name: 'Stop current execution', exact: true }).click()
      const sessionPath = new URL(page.url()).pathname
      let stoppedAt = 0
      await expect.poll(async () => {
        const events: StreamEvent[] = await vista.api(`${sessionPath}/event-page`)
        const generation = events.find(event => event.kind === 'tool' && event.data.tool?.name === 'generate_video' && event.data.tool?.sourceSequence === sequence)
        const stopped = events.find(event => event.kind === 'tool' && event.data.tool?.name === 'generate_video' &&
          event.data.tool?.sourceSequence === sequence && event.data.tool?.mediaState === 'stopped')
        const finished = events.find(event => event.kind === 'run_finished' && event.data.runId === generation?.data.runId)
        stoppedAt = stopped?.sequence ?? finished?.sequence ?? 0
        return stoppedAt
      }).toBeGreaterThan(sequence)
      const stoppedRow = `.generation-row[data-generation-source="${sequence}"][data-timeline-sequence="${stoppedAt}"]`
      await scrollToConversationEntry(page, stoppedRow, stoppedAt, 'end')
      await expect(card).toHaveAttribute('data-generation-status', 'stopped')
      await expect(card.locator('.generation-activity')).toHaveCount(0)
      expect(posts).toBe(1)
      await expect(card.getByRole('link')).toHaveCount(0)
    } finally { releaseReply(); fixture.closeAllConnections(); await new Promise<void>(r => fixture.close(() => r())) }
  })
}

test.describe('without an existing provider', () => {
  test.use({ configuredProvider: false })

  test('model choices wait for a successful connection snapshot @responsive', async ({ page, vista }) => {
    let reads = 0, rosterReads = 0
    let failFirst!: () => void, finishRetry!: () => void
    const first = new Promise<void>(resolve => { failFirst = resolve })
    const retry = new Promise<void>(resolve => { finishRetry = resolve })
    await page.route('**/api/model-config', async route => {
      expect(route.request().method()).toBe('GET')
      if (++reads === 1) {
        await first
        return route.fulfill({ status: 503, body: 'Model settings temporarily unavailable' })
      }
      await retry
      return route.continue()
    })
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/generation-roster') rosterReads++
    })
    try {
      await page.goto(`${vista.origin}/settings/models`)
      const panel = page.locator('.settings-page .settings-content')
      const empty = panel.locator('.provider-empty-state')
      const loading = panel.getByRole('status').filter({ hasText: 'Loading…' })
      const error = panel.getByRole('alert')
      await expect.poll(() => reads).toBe(1)
      await expect(loading).toBeVisible()
      await expect(empty).toHaveCount(0)
      await expect(panel.locator('.generation-settings')).toHaveCount(0)
      failFirst()
      await expect(error).toContainText('Model settings temporarily unavailable')
      await expect(loading).toHaveCount(0)
      await expect(empty).toHaveCount(0)
      await expect(panel.locator('.generation-settings')).toHaveCount(0)
      finishRetry()
      await expect(empty).toBeVisible()
      await expect(error).toHaveCount(0)
      await expect(panel.locator('.generation-settings')).toHaveCount(0)
      expect(rosterReads).toBe(0)
    } finally { failFirst(); finishRetry() }
  })

  test('waits for an eligible roster before clearing a saved purpose', { tag: '@responsive' }, async ({ page, vista }) => {
    const empty = await vista.api('/model-config')
    expect(empty.models).toEqual([])
    const video = { kind: 'video', connection: 'video-connection', connectionName: 'Saved video gateway', model: 'saved-video', name: 'Saved video' }
    let settings = { ...empty, generation: [
      { kind: 'image', connection: 'previous-connection', model: 'saved-image' },
      video,
    ] }
    let roster = { options: [video], pending: ['image'] }
    const writes: unknown[] = []
    await page.route('**/api/model-config', async route => {
      const request = route.request()
      if (request.method() === 'GET') return route.fulfill({ json: settings })
      if (request.method() !== 'PATCH') return route.fulfill({ status: 405 })
      const body = request.postDataJSON()
      writes.push(body)
      if (body.revision !== settings.settingsRevision) return route.fulfill({ status: 409, json: { error: 'settings_conflict' } })
      const [epoch, revision] = String(settings.settingsRevision).split(':')
      settings = { ...settings, generation: settings.generation.filter((row: { kind: string }) => row.kind !== body.generation.kind), settingsRevision: `${epoch}:${Number(revision) + 1}` }
      return route.fulfill({ json: settings })
    })
    await page.route('**/api/generation-roster', route => route.fulfill({ json: roster }))
    await page.goto(`${vista.origin}/settings/models`)
    const image = page.locator('[data-generation-purpose="image"]')
    const videoRow = page.locator('[data-generation-purpose="video"]')
    await expect(image.locator('.ui-select-placeholder')).toHaveText('Loading…')
    await expect(image.locator('.generation-legacy')).toHaveCount(0)
    await expect(videoRow.locator('.ui-select-selection-item')).toContainText('Saved video')
    expect(writes).toEqual([])
    roster = { options: [video], pending: [] }
    await page.reload()
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0]).toMatchObject({ generation: { kind: 'image', model: '' }, revision: empty.settingsRevision })
    await expect(image.locator('.ui-select-placeholder')).toHaveText('No models available')
    await expect(image.getByRole('combobox')).toBeDisabled()
    await expect(image.locator('.generation-legacy')).toHaveCount(0)
    await expect(videoRow.locator('.ui-select-selection-item')).toContainText('Saved video')
    await expect(page.locator('.provider-empty-state')).toHaveCount(0)
  })

  test('reveals model choices after connecting a media-only provider and hides them after removal @responsive', async ({ page, vista }) => {
    await page.goto(`${vista.origin}/settings/models`)
    const image = page.locator('[data-generation-purpose="image"]')
    const empty = page.locator('.provider-empty-state')
    const purposes = page.locator('.generation-settings')
    await expect(empty).toBeVisible()
    await expect(purposes).toHaveCount(0)
    await page.getByRole('button', { name: 'Connect provider', exact: true }).click()
    const editor = page.locator('.provider-connection-modal')
    await editor.getByRole('combobox', { name: 'Provider', exact: true }).click()
    await editor.getByRole('combobox', { name: 'Provider', exact: true }).fill('fal')
    await page.getByRole('option', { name: 'fal', exact: true }).click()
    await editor.getByLabel('Base URL', { exact: true }).fill('http://127.0.0.1:9')
    await editor.locator('input[type=password]').fill(testKey)
    await editor.getByRole('button', { name: 'Connect provider', exact: true }).click()
    await expect(editor).toBeHidden()
    const settings = await vista.api('/model-config')
    expect(settings.default).toBe('')
    expect(settings.models).toHaveLength(1)
    expect((await vista.api('/models')).models).toEqual([])
    await expect(empty).toHaveCount(0)
    const video = page.locator('[data-generation-purpose="video"]')
    await expect(purposes.locator('[data-generation-purpose="chat"]').getByRole('combobox')).toBeDisabled()
    await expect(image.getByRole('combobox')).toBeEnabled()
    const imageID = 'fal-ai/flux/dev'
    await image.getByRole('combobox').click()
    await page.locator('.ui-select-dropdown:visible').getByRole('option', { name: imageID, exact: true }).click()
    await expect(image.locator('.ui-select-selection-item')).toHaveText(`fal · ${imageID}`)
    const saved = await vista.api('/model-config')
    expect(saved.generation).toMatchObject([{ kind: 'image', connection: settings.models[0].connectionId, model: imageID }])
    expect(JSON.stringify(saved)).not.toContain(testKey)

    const videoID = 'fal-ai/minimax/video-01-live'
    await expect(video.getByRole('combobox')).toBeEnabled()
    await video.getByRole('combobox').click()
    await page.locator('.ui-select-dropdown:visible').getByRole('option', { name: videoID, exact: true }).click()
    await expect(video.locator('.ui-select-selection-item')).toHaveText(`fal · ${videoID}`)
    expect((await vista.api('/model-config')).generation).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'image', connection: settings.models[0].connectionId, model: imageID }),
      expect.objectContaining({ kind: 'video', connection: settings.models[0].connectionId, model: videoID }),
    ]))

    // A deletion from another client still updates this view over shared state.
    const key = settings.models[0].connectionKey
    const impact = await vista.api(`/provider-config/impact?${new URLSearchParams({ key })}`)
    await vista.api('/provider-config', { method: 'DELETE', body: JSON.stringify({
      key, revision: impact.settingsRevision, expectedReplacement: impact.replacement?.key ?? '', expectedClearsDefault: impact.clearsDefault,
    }) })
    await expect(empty).toBeVisible()
    await expect(purposes).toHaveCount(0)
  })
})

test('discovers a running ONNX model only in classifications and reuses its local connection', async ({ page, vista }) => {
  let decisions = 0
  const fixture = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json')
    expect(request.headers.authorization).toBeUndefined()
    if (request.method === 'GET' && request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'fixture-onnx', name: 'Local Fixture', type: 'decision' }] }))
    if (request.method === 'POST' && request.url === '/v1/systemone') {
      decisions++
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({ model: 'fixture-onnx', questions: { ready: { type: 'noul' } } })
      return response.end(JSON.stringify({ answers: { ready: { type: 'noul', noul: 0.9 } } }))
    }
    response.writeHead(404).end()
  })
  try {
    const baseUrl = (await waitListening(fixture)) + '/v1'
    await page.goto(`${vista.origin}/settings/models`)
    await page.getByRole('button', { name: 'Connect provider', exact: true }).click()
    const editor = page.locator('.provider-connection-modal')
    await editor.getByRole('combobox', { name: 'Provider', exact: true }).click()
    await editor.getByRole('combobox', { name: 'Provider', exact: true }).fill('ONNX (local)')
    await page.getByRole('option', { name: 'ONNX (local)', exact: true }).click()
    await editor.getByLabel('Base URL', { exact: true }).fill(baseUrl)
    await expect(editor.locator('input[type=password]')).toHaveCount(0)
    await editor.getByRole('button', { name: 'Connect provider', exact: true }).click()
    await expect(editor).toBeHidden()
    const row = page.locator('[data-generation-purpose="decision"]')
    await expect(row.getByRole('combobox')).toBeEnabled()
    await row.getByRole('combobox').click()
    await page.locator('.ui-select-dropdown:visible').getByRole('option', { name: 'Local Fixture', exact: true }).click()
    await expect(row.locator('.ui-select-selection-item')).toHaveText('ONNX (local) · Local Fixture')
    expect((await vista.api('/models')).models.map((item: { id: string }) => item.id)).not.toContain('fixture-onnx')
    await closeSettings(page)
    const sender = page.locator('.sender-card textarea')
    await sender.fill('Fixture decision')
    await sender.press('Control+Enter')
    await expect(page.locator('article.assistant .markdown').last()).toContainText('Fixture result recorded.')
    expect(decisions).toBe(1)
  } finally {
    fixture.closeAllConnections()
    await new Promise<void>(done => fixture.close(() => done()))
  }
})

test('ComfyUI workflow modal detects nodes and fields, rejects UI-format JSON, and randomizes seeds', { tag: '@responsive' }, async ({ page, vista }) => {
  const submittedPrompts: Record<string, any>[] = []
  const fixture = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1')
    if (request.method === 'POST' && url.pathname === '/prompt') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
      const payload = JSON.parse(Buffer.concat(chunks).toString())
      submittedPrompts.push(payload.prompt)
      response.setHeader('Content-Type', 'application/json')
      return response.end(JSON.stringify({ prompt_id: 'comfy-job-1' }))
    }
    if (request.method === 'GET' && url.pathname === '/history/comfy-job-1') {
      response.setHeader('Content-Type', 'application/json')
      return response.end(JSON.stringify({ 'comfy-job-1': { outputs: { '9': { images: [{ filename: 'comfy.png', subfolder: '', type: 'output' }] } } } }))
    }
    if (request.method === 'GET' && url.pathname === '/view' && url.searchParams.get('filename') === 'comfy.png') {
      response.setHeader('Content-Type', 'image/png')
      return response.end(png)
    }
    response.writeHead(404).end()
  })
  try {
    const baseUrl = await waitListening(fixture)
    await page.goto(`${vista.origin}/settings/models`)
    await page.getByRole('button', { name: 'Connect provider', exact: true }).click()
    const editor = page.locator('.provider-connection-modal')
    await editor.getByRole('combobox', { name: 'Provider', exact: true }).click()
    await editor.getByRole('combobox', { name: 'Provider', exact: true }).fill('ComfyUI')
    await page.getByRole('option', { name: 'ComfyUI', exact: true }).click()
    await editor.getByLabel('Base URL', { exact: true }).fill(baseUrl)
    await editor.getByRole('button', { name: 'Connect provider', exact: true }).click()
    await expect(editor).toBeHidden()

    const imageRow = page.locator('[data-generation-purpose="image"]')
    await expect(imageRow.getByRole('combobox')).toBeEnabled()
    await imageRow.getByRole('combobox').click()
    await page.locator('.ui-select-dropdown:visible').getByRole('option', { name: 'workflow', exact: true }).click()

    const modal = page.getByRole('dialog', { name: 'Generate images', exact: true })
    await expect(modal).toBeVisible()
    await expect(modal.getByRole('button', { name: 'Import ComfyUI API workflow', exact: true })).toBeVisible()
    const fileInput = modal.locator('input[type="file"]')
    const save = modal.getByRole('button', { name: 'Save changes', exact: true })
    await expect(save).toBeDisabled()

    // Rejects default ComfyUI UI-format workflow with a dedicated message.
    await fileInput.setInputFiles({
      name: 'ui-workflow.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ last_node_id: 9, nodes: [{ id: 6, type: 'CLIPTextEncode' }], links: [] })),
    })
    await expect(modal.getByRole('alert')).toContainText('Save (API Format)')
    await expect(save).toBeDisabled()

    // Accepts a >16 KiB API-format workflow and auto-fills positive prompt, Flux field, and SaveImage output.
    const apiWorkflow = {
      '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, positive: ['6', 0], note: 'p'.repeat(24 * 1024) } },
      '6': { class_type: 'CLIPTextEncodeFlux', _meta: { title: 'Positive Prompt' }, inputs: { clip_l: '', t5xxl: 'old' } },
      '7': { class_type: 'CLIPTextEncode', _meta: { title: 'Negative Prompt' }, inputs: { text: 'bad' } },
      '9': { class_type: 'SaveImage', _meta: { title: 'Save Image' }, inputs: { images: ['8', 0] } },
    }
    await fileInput.setInputFiles({
      name: 'flux-api.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(apiWorkflow)),
    })
    await expect(modal.getByRole('alert')).toHaveCount(0)
    await expect(modal.getByRole('combobox', { name: 'Prompt node ID', exact: true }).locator('..')).toContainText('#6 · Positive Prompt')
    await expect(modal.getByRole('combobox', { name: 'Prompt field', exact: true }).locator('..')).toContainText('t5xxl')
    await expect(modal.getByRole('combobox', { name: 'Output node ID', exact: true }).locator('..')).toContainText('#9 · Save Image')
    await expect(modal.getByRole('switch', { name: 'Randomize sampler seed on each run', exact: true })).toBeChecked()
    await expect(modal.getByRole('switch', { name: 'Comfy Cloud', exact: true })).not.toBeChecked()
    await expect(save).toBeEnabled()
    await save.click()
    await expect(modal).toBeHidden()

    const saved = await vista.api('/model-config')
    expect(saved.generation).toMatchObject([{
      kind: 'image',
      adapter: 'comfy',
      model: 'workflow',
      hasWorkflow: true,
      options: { promptNode: '6', promptField: 't5xxl', outputNode: '9', randomizeSeed: true },
    }])
    expect(JSON.stringify(saved)).not.toContain('p'.repeat(100))

    // Reopening restores saved metadata without requiring a re-upload.
    await imageRow.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(modal).toBeVisible()
    await expect(modal).toContainText('Using the previously saved workflow.')
    await expect(modal.getByLabel('Prompt node ID', { exact: true })).toHaveClass(/\bui-input\b/)
    await expect(modal.getByLabel('Prompt node ID', { exact: true })).toHaveValue('6')
    await expect(modal.getByLabel('Prompt field', { exact: true })).toHaveClass(/\bui-input\b/)
    await expect(modal.getByLabel('Prompt field', { exact: true })).toHaveValue('t5xxl')
    await expect(modal.getByLabel('Output node ID', { exact: true })).toHaveClass(/\bui-input\b/)
    await expect(modal.getByLabel('Output node ID', { exact: true })).toHaveValue('9')
    await modal.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(modal).toBeHidden()

    await closeSettings(page)
    const sender = page.locator('.sender-card textarea')
    await sender.fill('Fixture image')
    await sender.press('Control+Enter')
    const sequence = await mediaSourceSequence(page, vista, 'Fixture image')
    await expect(page.locator('article.assistant[data-reply-sequence]')).toHaveCount(1)
    await reachMediaSource(page, sequence)
    await expect(page.locator('[data-generation-kind="image"]')).toHaveAttribute('data-generation-status', 'succeeded')
    expect(submittedPrompts).toHaveLength(1)
    expect(submittedPrompts[0]!['6'].inputs.t5xxl).toBeTruthy()
    expect(submittedPrompts[0]!['3'].inputs.seed).toBeGreaterThan(0)
    expect(submittedPrompts[0]!['3'].inputs.seed).not.toBe(42)
  } finally {
    fixture.closeAllConnections()
    await new Promise<void>(done => fixture.close(() => done()))
  }
})
