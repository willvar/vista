import { coreSnapshot, installConversationStream, messageWindowResponse, patchSessionPage } from './conversation-fixture'
import { scrollToConversationEntry } from './conversation-scroll'
import { closeSettings } from './settings-navigation'
import type { Page } from '@playwright/test'
import type { Message, QueuedInput, StreamEvent } from '@vista/client'
import { test, expect } from './fixtures'

type Submission = { content: string; draft?: { key: string; revision: number } }
type FixtureAPI = {
  origin: string
  modelId: string
  api: (path: string, options?: RequestInit) => Promise<any>
}

async function mockConversation(page: Page, vista: FixtureAPI, options: { cancelFailures?: number; compactionStatus?: boolean; messages?: Pick<Message, 'role' | 'content'>[] } = {}) {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const runId = 'follow-up-fixture-run'
  const user = {
    id: 'follow-up-fixture-user', runId, sequence: 1, role: 'user',
    content: 'Controlled follow-up fixture', createdAt: new Date().toISOString(),
  }
  const messages = options.messages?.map((message, index) => ({ ...user, ...message, id: `recall-message-${index}`, sequence: index + 1 })) || [user]
  const modelRequest = {
    sequence: 2, kind: 'model_request',
    data: { runId, turn: 1, provider: 'openai-chat', id: vista.modelId, key: 'test' },
  }
  const events: StreamEvent[] = [modelRequest]
  const inputs: QueuedInput[] = []
  let sequence = Math.max(modelRequest.sequence, ...messages.map(message => message.sequence))
  const sent: Submission[] = []
  let executing = true
  let readSequence = 0
  let cancelRequests = 0
  let cancelFailures = options.cancelFailures || 0
  const cancelPaths: string[] = []
  const snapshot = () => coreSnapshot({ ...session, executing, readSequence }, messages, events, inputs)
  const publish = await installConversationStream(page, snapshot)

  await page.route(url => url.pathname === '/api/sessions' || url.pathname.startsWith('/api/sessions/'), async route => {
    const request = route.request()
    const { pathname: path, searchParams } = new URL(request.url())
    if (request.method() === 'POST' && path === `/api/sessions/${session.id}/messages`) {
      const input = request.postDataJSON() as Submission
      sent.push(input)
      // The intercepted message still acknowledges the submitted draft version.
      // Apply that same compare-and-clear to the real fixture's draft endpoint.
      if (input.draft) {
        const { key, revision } = input.draft
        expect(key).toBe(session.id)
        const response = await page.request.put(`${vista.origin}/api/drafts/${encodeURIComponent(key)}`, { data: { revision, text: '', images: [] } })
        expect([200, 409]).toContain(response.status())
      }
      if (executing) {
        const queued = { id: `follow-up-input-${sent.length}`, status: 'queued', content: input.content }
        const event = { sequence: ++sequence, kind: 'input_queued', data: { ...queued } }
        inputs.push(queued); events.push(event)
        await route.fulfill({ status: 202, json: { input: queued, event } })
        await publish(event)
        return
      }
      return route.fulfill({ json: {
        message: { ...user, id: `idle-input-${sent.length}`, sequence: sent.length + 3, content: input.content },
      } })
    }
    if (request.method() === 'POST' && path === `/api/sessions/${session.id}/cancel`) {
      cancelRequests++
      cancelPaths.push(path)
      if (cancelFailures > 0) { cancelFailures--; return route.fulfill({ status: 503, body: 'Synthetic cancel failure' }) }
      executing = false
      await publish({ sequence: snapshot().throughSequence + 1, kind: 'run_finished', data: { runId, status: 'canceled' } })
      return route.fulfill({ status: 204, body: '' })
    }
    // Keep every model submission local to this mock, including unexpected ones.
    if (request.method() === 'POST' && /\/(messages|cancel)$/.test(path)) {
      if (path.endsWith('/cancel')) cancelPaths.push(path)
      return route.abort()
    }
    // A read receipt for mocked history must not mutate the real empty
    // session and broadcast its idle status over the fixture's running state.
    if (request.method() === 'POST' && path === `/api/sessions/${session.id}/read`) {
      readSequence = Math.max(readSequence, request.postDataJSON().sequence)
      return route.fulfill({ json: { readSequence } })
    }
    if (request.method() !== 'GET') return route.continue()
    if (path === '/api/sessions') return patchSessionPage(route, session.id, executing)
    if (path === `/api/sessions/${session.id}/snapshot`) return route.fulfill({ json: snapshot() })
    if (path === `/api/sessions/${session.id}/checkpoint`) {
      const { session, throughSequence } = snapshot()
      return route.fulfill({ json: { session, throughSequence } })
    }
    if (path === `/api/sessions/${session.id}/runs/${runId}/overview`) {
      const after = Number(searchParams.get('after'))
      const through = Number(searchParams.get('through')) || sequence
      const visible = events.filter(event => after < event.sequence && event.sequence <= through)
      return route.fulfill({ json: { modelCalls: visible.filter(event => event.kind === 'model_request').length,
        throughSequence: sequence, startedAt: user.createdAt, events: visible } })
    }
    if (path === `/api/sessions/${session.id}/message-window`) return route.fulfill({ json: messageWindowResponse(messages, searchParams) })
    if (path === `/api/sessions/${session.id}/messages`) return route.fulfill({ json: messages })
    if (path.includes('/runs/') && path.endsWith('/main-outputs')) return route.fulfill({ json: [] })
    if (options.compactionStatus && path === `/api/sessions/${session.id}/context`) return route.fulfill({ json: { runId, manual: false, phase: 'compacted', sequence: 2 } })
    if (path === `/api/sessions/${session.id}/event-page`) {
      const after = Number(searchParams.get('after')), through = Number(searchParams.get('through')) || sequence
      const before = Number(searchParams.get('before')) || Infinity
      return route.fulfill({ json: events.filter(event => after < event.sequence && event.sequence <= through && event.sequence < before) })
    }
    return route.continue()
  })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const invitation = page.getByRole('button', { name: 'Skip for now', exact: true })
  if (await invitation.isVisible()) await invitation.click()
  await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeEnabled()
  return { session, sent, cancelPaths, cancellations: () => cancelRequests, setExecuting: (value: boolean) => { executing = value } }
}

async function assertSend(
  page: Page, sent: Submission[], content: string, action: 'click' | 'Enter' | 'Control+Enter' | 'Meta+Enter',
) {
  const previous = sent.length
  const textarea = page.locator('.sender-card textarea')
  await textarea.fill(content)
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toBeEnabled()
  if (action === 'click') await send.click()
  else await textarea.press(action)
  await expect.poll(() => sent.length).toBe(previous + 1)
  expect(sent.at(-1)).toMatchObject({ content })
  expect(sent.at(-1)).not.toHaveProperty('mode')
  await expect(textarea).toHaveValue('')
  await expect(page.locator('.error')).toHaveCount(0)
}

test('running composer allows newlines and delivers each explicit send at the next decision boundary', { tag: '@responsive' }, async ({ page, vista, hasTouch }) => {
  if (hasTouch) await expect(page.locator('.composer-hint')).toBeHidden()
  else await expect(page.locator('.composer-hint')).toBeVisible()
  const fixture = await mockConversation(page, vista)
  // A narrow desktop window keeps desktop shortcuts.
  if (!hasTouch) await page.setViewportSize({ width: 390, height: 844 })
  const textarea = page.locator('.sender-card textarea')
  await textarea.fill('First lineSecond line')
  await textarea.evaluate(input => (input as HTMLTextAreaElement).setSelectionRange('First line'.length, 'First line'.length))
  await textarea.press(hasTouch ? 'Enter' : 'Shift+Enter')
  await expect(textarea).toHaveValue('First line\nSecond line')
  expect(fixture.sent).toHaveLength(0)
  if (hasTouch) await expect(textarea).toHaveAttribute('enterkeyhint', 'enter')

  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toHaveAttribute('title', /steer/i)
  await expect(page.getByRole('button', { name: 'Queue', exact: true })).toHaveCount(0)
  if (hasTouch) {
    await send.tap()
    await expect.poll(() => fixture.sent.length).toBe(1)
    expect(fixture.sent[0]).toMatchObject({ content: 'First line\nSecond line' })
    expect(fixture.sent[0]).not.toHaveProperty('mode')
    await expect(textarea).toHaveValue('')
  } else {
    await assertSend(page, fixture.sent, 'Default Send steers', 'click')
    await assertSend(page, fixture.sent, 'Default Enter steers', 'Enter')
  }
  await assertSend(page, fixture.sent, 'Control Enter sends immediately', 'Control+Enter')
  await assertSend(page, fixture.sent, 'Command Enter sends immediately', 'Meta+Enter')
  expect(fixture.cancellations()).toBe(0)
})

test('sending from older history returns the conversation to the latest position', async ({ page, vista }) => {
  const history = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `History entry ${index + 1}. `.repeat(4),
  }))
  const fixture = await mockConversation(page, vista, { messages: history })
  const scroller = page.locator('.messages')
  const distance = () => scroller.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)
  const scrollable = () => scroller.evaluate(element => element.scrollHeight - element.clientHeight)
  await expect.poll(() => scrollable()).toBeGreaterThan(0)
  // Prepending history and measuring traces changes physical offsets. What
  // matters is reaching an actual old row before sending from that viewport.
  const old = await scrollToConversationEntry(page, '[data-timeline-key="recall-message-3"]', 4)
  await expect(old).toBeInViewport()
  await expect.poll(distance).toBeGreaterThan(3)

  await assertSend(page, fixture.sent, 'Return to the newest message', 'click')
  await expect.poll(distance).toBeLessThanOrEqual(3)
})

test('stale Queue preferences cannot change Send or Enter after refresh', async ({ page, vista }) => {
  const fixture = await mockConversation(page, vista)
  await page.evaluate(() => {
    localStorage.setItem('vista-follow-up-behavior', 'queue')
    document.cookie = 'vista-follow-up-behavior=queue; Path=/; SameSite=Strict'
  })
  const preferenceWrites: Record<string, unknown>[] = []
  await page.route('**/api/preferences', async route => {
    if (route.request().method() === 'GET') {
      const response = await route.fetch()
      return route.fulfill({ response, json: { ...await response.json(), followUpBehavior: 'queue' } })
    }
    preferenceWrites.push(route.request().postDataJSON())
    return route.continue()
  })
  await page.reload()
  await page.goto(`${vista.origin}/settings/general?session=${fixture.session.id}`)
  await expect(page.getByRole('combobox', { name: 'Follow-up behavior', exact: true })).toHaveCount(0)
  await closeSettings(page)
  await assertSend(page, fixture.sent, 'Send still inserts', 'click')
  await assertSend(page, fixture.sent, 'Enter still inserts', 'Enter')
  await expect(page.getByRole('button', { name: 'Queue', exact: true })).toHaveCount(0)
  await assertSend(page, fixture.sent, 'Shortcut also sends immediately', 'Control+Enter')
  expect(preferenceWrites.every(patch => !('followUpBehavior' in patch))).toBe(true)
  expect(fixture.cancellations()).toBe(0)
})

test('empty running composer only stops, and idle shortcuts start immediately', async ({ page, vista }) => {
  const fixture = await mockConversation(page, vista)
  const textarea = page.locator('.sender-card textarea')
  await expect(textarea).toHaveValue('')
  await expect(page.locator('.alternate-delivery')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0)
  const stop = page.getByRole('button', { name: 'Stop current execution', exact: true })
  await expect(stop).toBeEnabled()
  await expect(stop.locator('.composer-send-label')).toHaveText('Stop')
  await stop.click()
  await expect.poll(fixture.cancellations).toBe(1)
  await expect(stop).toHaveCount(0)
  expect(fixture.sent).toHaveLength(0)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()

  await textarea.fill('Idle line one')
  await textarea.press('End')
  await textarea.press('Shift+Enter')
  await textarea.pressSequentially('Idle line two')
  await expect(textarea).toHaveValue('Idle line one\nIdle line two')
  expect(fixture.sent).toHaveLength(0)
  await expect(page.locator('.alternate-delivery')).toHaveCount(0)
  await assertSend(page, fixture.sent, 'Idle Send starts immediately', 'click')
  await assertSend(page, fixture.sent, 'Idle Enter starts immediately', 'Enter')
  await assertSend(page, fixture.sent, 'Idle Ctrl+Enter starts immediately', 'Control+Enter')
  await expect(page.locator('.alternate-delivery')).toHaveCount(0)
  expect(fixture.cancellations()).toBe(1)
})


test('Escape stops only the current running session, preserves drafts, and ignores idle, repeated, or IME keys', async ({ page, vista }) => {
  const fixture = await mockConversation(page, vista)
  const textarea = page.locator('.sender-card textarea')
  const original = page.locator('.messages article.user .markdown')
  for (const draft of ['', 'Keep this unsent draft\n第二行仍然保留']) {
    if (fixture.cancellations()) {
      fixture.setExecuting(true)
      await page.reload()
      await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeEnabled()
    }
    await textarea.fill(draft)
    await textarea.focus()
    const before = fixture.cancellations()
    await textarea.dispatchEvent('keydown', { key: 'Escape', code: 'Escape', repeat: true })
    await textarea.dispatchEvent('compositionstart')
    await textarea.press('Escape')
    await textarea.dispatchEvent('compositionend')
    await textarea.press('Escape')
    await textarea.dispatchEvent('keydown', { key: 'Escape', code: 'Escape', isComposing: true })
    await textarea.dispatchEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 229, which: 229 })
    await page.waitForTimeout(250)
    expect(fixture.cancellations(), 'Repeated or IME Escape must not cancel a task').toBe(before)
    await textarea.press('Escape')
    await expect.poll(fixture.cancellations).toBe(before + 1)
    await expect(page.locator('.alternate-delivery')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toHaveCount(0)
    await expect(page.locator('.conversation-execution')).toHaveCount(0)
    await expect(textarea).toHaveValue(draft)
    await expect(original).toHaveText('Controlled follow-up fixture')
    await textarea.press('Escape')
    await page.waitForTimeout(100)
    expect(fixture.cancellations(), 'Idle Escape must not create another cancellation').toBe(before + 1)
  }
  expect(fixture.cancelPaths).toEqual(Array(2).fill(`/api/sessions/${fixture.session.id}/cancel`))
  expect(fixture.sent).toHaveLength(0)
})

test('Escape dismisses settings, the context popup, or the title editor before stopping execution', { tag: '@responsive' }, async ({ page, vista }) => {
  test.setTimeout(60_000)
  const fixture = await mockConversation(page, vista, { compactionStatus: true })
  const textarea = page.locator('.sender-card textarea')
  const header = page.locator('.workspace:not(.modal-page) > .conversation-header')
  const overlays = ['settings', 'context', 'title'] as const
  for (const overlay of overlays) {
    if (fixture.cancellations()) {
      fixture.setExecuting(true)
      await page.reload()
      await expect(page.locator('.conversation-execution-current')).not.toBeEmpty()
    }
    const draft = `Preserve draft while closing ${overlay}`
    await textarea.fill(draft)
    const before = fixture.cancellations()
    if (overlay === 'settings') {
      const mobileDrawer = page.locator('.mobile-sessions-trigger:visible')
      if (await mobileDrawer.count()) {
        await mobileDrawer.click()
        await expect(page.locator('.sessions-panel')).toHaveClass(/mobile-open/)
      }
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await expect(page.locator('.settings-page')).toBeVisible()
    } else if (overlay === 'context') {
      await header.getByRole('button', { name: 'Context', exact: true }).click()
      const panel = page.getByRole('dialog', { name: 'Context', exact: true })
      await expect(panel.locator('.context-usage-estimate')).toBeVisible()
      await expect(panel.getByRole('button', { name: 'Compact context', exact: true })).toBeDisabled()
    } else {
      await header.getByRole('button', { name: 'Rename', exact: true }).click()
      await header.getByRole('textbox', { name: 'Session title', exact: true }).fill('Do not save this title')
    }
    await page.keyboard.press('Escape')
    if (overlay === 'settings') await expect(page.locator('.settings-page')).toBeHidden()
    else if (overlay === 'context') await expect(page.getByRole('dialog', { name: 'Context', exact: true })).toBeHidden()
    else await expect(header.locator('.session-rename')).toHaveCount(0)
    expect(fixture.cancellations(), `First Escape closes ${overlay} without stopping the run`).toBe(before)
    await expect(textarea).toHaveValue(draft)
    await textarea.focus()
    await page.keyboard.press('Escape')
    await expect.poll(fixture.cancellations).toBe(before + 1)
    await expect(page.locator('.alternate-delivery')).toHaveCount(0)
    await expect(textarea).toHaveValue(draft)
    await scrollToConversationEntry(page, 'article.user .markdown')
    await expect(page.locator('.messages article.user .markdown')).toHaveText('Controlled follow-up fixture')
  }
  expect(fixture.cancelPaths).toEqual(overlays.map(() => `/api/sessions/${fixture.session.id}/cancel`))
  expect(fixture.sent).toHaveLength(0)
})

test('Escape can retry cancellation after a failed request without losing the draft', async ({ page, vista }) => {
  const fixture = await mockConversation(page, vista, { cancelFailures: 1 })
  const textarea = page.locator('.sender-card textarea')
  await textarea.fill('Keep the draft after failed cancellation')
  await textarea.press('Escape')
  await expect.poll(fixture.cancellations).toBe(1)
  await expect(page.locator('.error')).toContainText('Synthetic cancel failure')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await expect(textarea).toHaveValue('Keep the draft after failed cancellation')
  await textarea.press('Escape')
  await expect.poll(fixture.cancellations).toBe(2)
  await expect(page.locator('.alternate-delivery')).toHaveCount(0)
  await expect(textarea).toHaveValue('Keep the draft after failed cancellation')
  expect(fixture.cancelPaths).toEqual(Array(2).fill(`/api/sessions/${fixture.session.id}/cancel`))
  expect(fixture.sent).toHaveLength(0)
})


test('ArrowUp recalls only the latest user message into the current empty draft without sending or changing history', async ({ page, vista }) => {
  const latest = 'Last user request\n最后一行，请保留。'
  const history = [
    { role: 'user', content: 'First user request' },
    { role: 'assistant', content: 'Reply to the first user request' },
    { role: 'user', content: latest },
    { role: 'assistant', content: 'Newest assistant reply is not a user draft' },
  ]
  const fixture = await mockConversation(page, vista, { messages: history })
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    // Opening a conversation can mark its replies as read without changing its messages.
    if (request.method() === 'POST' && !path.endsWith('/read')) requests.push(path)
  })
  const textarea = page.locator('.sender-card textarea')
  const messages = page.locator('.messages article .markdown')
  await expect(messages).toHaveText(history.map(message => message.content))
  await expect(textarea).toHaveValue('')
  await expect(textarea).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(textarea).toHaveValue(latest)
  const cursor = await textarea.evaluate(element => ({ start: (element as HTMLTextAreaElement).selectionStart, end: (element as HTMLTextAreaElement).selectionEnd, focused: document.activeElement === element }))
  expect(cursor).toEqual({ start: latest.length, end: latest.length, focused: true })
  await expect(messages).toHaveText(history.map(message => message.content))
  await textarea.fill('')
  const second = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const secondText = 'Only the second session request'
  await installConversationStream(page, coreSnapshot(second, [{ id: 'second-user', runId: 'second-run', sequence: 1, role: 'user', content: secondText, createdAt: new Date().toISOString() }]))
  await page.route(`**/api/sessions/${second.id}/messages`, route => route.fulfill({ json: [{ id: 'second-user', runId: 'second-run', sequence: 1, role: 'user', content: secondText, createdAt: new Date().toISOString() }] }))
  await page.route(url => url.pathname === `/api/sessions/${second.id}/snapshot`, route => route.fulfill({ json: coreSnapshot(second, [{ id: 'second-user', runId: 'second-run', sequence: 1, role: 'user', content: secondText, createdAt: new Date().toISOString() }]) }))
  await page.goto(`${vista.origin}/sessions/${second.id}`)
  await expect(page.locator('.messages article.user .markdown')).toHaveText(secondText)
  await expect(textarea).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(textarea).toHaveValue(secondText)
  await textarea.fill('')
  await page.goto(vista.origin + '/')
  await expect(page.locator('.welcome')).toBeVisible()
  await textarea.press('ArrowUp')
  await expect(textarea).toHaveValue('')
  let releaseModels!: () => void
  const delayedModels = new Promise<void>(resolve => { releaseModels = resolve })
  await page.route('**/api/models', async route => { await delayedModels; return route.continue() })
  try {
    await page.goto(`${vista.origin}/sessions/${fixture.session.id}`)
    // The readable tail can show before the model catalog or remaining rows.
    // Verify the composer is still absent until that catalog is released.
    await expect(messages.last()).toHaveText(history.at(-1)!.content)
    await expect(textarea).toHaveCount(0)
  } finally { releaseModels() }
  await expect(textarea).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(textarea).toHaveValue(latest)
  await expect(messages.last()).toHaveText(history.at(-1)!.content)
  // The page need not remount every old row when the composer is revealed.
  // All displayed messages still have the original text and order.
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
  const shown = (await messages.allTextContents()).map(normalize)
  expect(shown).toEqual(history.map(message => normalize(message.content)).filter(text => shown.includes(text)))
  expect(requests).toEqual([])
  expect(fixture.sent).toHaveLength(0)
  expect(fixture.cancellations()).toBe(0)
})

test('ArrowUp leaves existing text, whitespace, attachments, and modified or IME input untouched', async ({ page, vista }) => {
  await page.route('**/api/models', async route => {
    const response = await route.fetch()
    const catalog = await response.json()
    return route.fulfill({ response, json: { ...catalog, models: catalog.models.map((model: object) => ({ ...model, inputModalities: ['text', 'image'] })) } })
  })
  const fixture = await mockConversation(page, vista)
  const textarea = page.locator('.sender-card textarea')
  for (const value of ['Existing draft\nDo not overwrite', '   ', '\n']) {
    await textarea.fill(value)
    await textarea.press('ArrowUp')
    await expect(textarea).toHaveValue(value)
  }
  await textarea.fill('')
  for (const key of ['Shift+ArrowUp', 'Control+ArrowUp', 'Meta+ArrowUp', 'Alt+ArrowUp']) {
    await textarea.press(key)
    await expect(textarea).toHaveValue('')
  }
  await textarea.dispatchEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', repeat: true })
  await expect(textarea).toHaveValue('')
  await textarea.dispatchEvent('compositionstart')
  await textarea.press('ArrowUp')
  await expect(textarea).toHaveValue('')
  await textarea.dispatchEvent('compositionend')
  await textarea.press('ArrowUp')
  await expect(textarea).toHaveValue('')
  await textarea.dispatchEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', isComposing: true })
  await textarea.dispatchEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', keyCode: 229, which: 229 })
  await expect(textarea).toHaveValue('')
  await page.waitForTimeout(250)
  await textarea.press('ArrowUp')
  await expect(textarea).toHaveValue('Controlled follow-up fixture')
  await textarea.fill('')
  await page.locator('.sender-attach input[type=file]').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl8CE8AAAAASUVORK5CYII=', 'base64') })
  await expect(page.locator('.sender-attachment')).toHaveCount(1)
  await textarea.press('ArrowUp')
  await expect(textarea).toHaveValue('')
  await expect(page.locator('.sender-attachment')).toHaveCount(1)
  await expect(page.locator('.messages article.user .markdown')).toHaveText('Controlled follow-up fixture')
  expect(fixture.sent).toHaveLength(0)
  expect(fixture.cancellations()).toBe(0)
})
