import { coreSnapshot, installConversationStream, patchSessionPage } from './conversation-fixture'
import { closeSettings } from './settings-navigation'
import type { Page } from '@playwright/test'
import type { StreamEvent } from '@vista/client'
import { test, expect } from './fixtures'

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

async function activateSession(page: Page, title: string) {
  const drawer = page.locator('.mobile-sessions-trigger')
  if (await drawer.isVisible()) await drawer.click()
  await page.locator('.session-card').filter({ hasText: title }).click()
}

function message(id: string, runId: string, sequence: number, role: string, content: string) {
  return { id, runId, sequence, role, content, createdAt: new Date().toISOString() }
}

test('a direct conversation opens while its workspace list is held', { tag: '@responsive' }, async ({ page, vista }) => {
  const target = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Direct conversation' }) })
  const path = `/sessions/${target.id}`
  await vista.api(`${path}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Saved direct-route request' }) })
  await expect.poll(async () => (await vista.api(`${path}/checkpoint`)).session.executing).toBe(false)
  const held = gate()
  const requested = gate()
  await page.route(url => url.pathname === '/api/sessions' && url.searchParams.has('page'), async route => {
    requested.release()
    await held.wait
    await route.continue()
  })
  const reads: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.pathname.startsWith(`/api${path}/`)) reads.push(url.pathname)
  })
  try {
    await page.goto(vista.origin + path)
    await requested.wait
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    const reply = page.locator('.messages article.assistant:not(.main-output) .markdown')
    await expect(reply).toHaveText('Mock reply: Hi')
    await expect(reply).toBeInViewport()
    expect(reads.filter(value => value.endsWith('/snapshot'))).toHaveLength(1)
    expect(reads.filter(value => value.endsWith('/checkpoint'))).toHaveLength(0)
  } finally { held.release() }
})

test.describe('conversation links in replies', () => {
  test.use({ replyWithPrompt: true })

  test('a same-service conversation link reuses the workspace and preserves the draft', { tag: '@responsive' }, async ({ page, context, vista, hasTouch }) => {
    const archive = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Linked archive' }) })
    const target = `/sessions/${archive.id}`
    await vista.api(`${target}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Previously saved reply' }) })
    await expect.poll(async () => {
      const { session } = await vista.api(`${target}/checkpoint`)
      return !session.executing && !!session.latestReplySequence
    }).toBe(true)
    await vista.api(`${target}/close`, { method: 'POST' })
    const entry = `${vista.origin}${target}?history=1`
    const source = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Link source' }) })
    const path = `/sessions/${source.id}`
    await vista.api(`${path}/messages`, { method: 'POST', body: JSON.stringify({
      content: `[Read saved history](${entry})`,
    }) })
    await page.goto(vista.origin + path)
    const link = page.locator('.messages article.assistant .markdown').getByRole('link', { name: 'Read saved history' })
    const draft = page.locator('.sender-card textarea')
    await expect(link).toBeVisible()
    await draft.fill('Keep this source draft')
    await expect.poll(async () => (await vista.api(`/drafts/${source.id}`)).text).toBe('Keep this source draft')

    const openedAt = await page.evaluate(() => performance.timeOrigin)
    const documentRequests: string[] = [], snapshots: string[] = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (request.resourceType() === 'document') documentRequests.push(url.pathname)
      if (url.pathname === `/api${target}/snapshot`) snapshots.push(request.method())
    })
    const pagesBefore = context.pages().length
    await link.click()
    await expect(page).toHaveURL(entry)
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Mock reply: Previously saved reply')
    await expect(page.locator('.messages article.assistant .markdown')).toBeInViewport()
    await expect(page.locator('.sender-card')).toHaveCount(0)
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(openedAt)
    expect(context.pages()).toHaveLength(pagesBefore)
    expect(documentRequests).toEqual([])
    expect(snapshots).toEqual(['GET'])
    expect((await vista.api(`${target}/checkpoint`)).session.open).toBe(false)

    await page.goBack()
    await expect(page).toHaveURL(vista.origin + path)
    await expect(draft).toHaveValue('Keep this source draft')
    if (!hasTouch) {
      const [tab] = await Promise.all([
        context.waitForEvent('page'),
        link.click({ modifiers: ['ControlOrMeta'] }),
      ])
      try {
        await expect(tab).toHaveURL(entry)
        await expect(page).toHaveURL(vista.origin + path)
      } finally { await tab.close() }
    }
    await page.goForward()
    await expect(page).toHaveURL(entry)
    await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Mock reply: Previously saved reply')
  })
})

test('switching sessions ignores a delayed history response and keeps the new draft', { tag: '@smoke' }, async ({ page, vista }) => {
  const first = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const second = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await vista.api(`/sessions/${first.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Delayed session A' }) })
  await vista.api(`/sessions/${second.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Current session B' }) })
  const requested = gate()
  const releaseHistory = gate()
  const handled = gate()
  await installConversationStream(page, coreSnapshot({ ...second, title: 'Current session B' }, [message('current-b', 'run-b', 1, 'assistant', 'Current session B reply')]))
  await page.route('**/api/sessions/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && path.endsWith('/main-outputs')) return route.fulfill({ json: [] })
    if (request.method() !== 'GET') return route.continue()
    if (path === `/api/sessions/${first.id}/snapshot`) {
      requested.release()
      await releaseHistory.wait
      try {
        await route.fulfill({ json: coreSnapshot({ ...first, title: 'Delayed session A' }, [message('late-a', 'run-a', 1, 'assistant', 'Late session A history')]) })
      } finally { handled.release() }
      return
    }
    if (path === `/api/sessions/${second.id}/snapshot`) {
      return route.fulfill({ json: coreSnapshot({ ...second, title: 'Current session B' }, [message('current-b', 'run-b', 1, 'assistant', 'Current session B reply')]) })
    }
    if (path.endsWith('/event-page')) return route.fulfill({ json: [] })
    return route.continue()
  })
  try {
    await page.goto(`${vista.origin}/sessions/${first.id}`)
    await requested.wait
    await activateSession(page, 'Current session B')
    await expect(page).toHaveURL(url => url.pathname === `/sessions/${second.id}`)
    await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Current session B reply')
    await page.locator('.sender-card textarea').fill('Draft belongs to session B')
    releaseHistory.release()
    await handled.wait
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await expect(page.locator('.conversation-header h2')).toHaveText('Current session B')
    await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Current session B reply')
    await expect(page.locator('.messages')).not.toContainText('Late session A history')
    await expect(page.locator('.sender-card textarea')).toHaveValue('Draft belongs to session B')
    await expect(page.locator('.error')).toHaveCount(0)
  } finally { releaseHistory.release() }
})

test('settings overlay keeps the current session stream alive and closes back to it', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const runId = 'overlay-stream-run'
  const user = message('overlay-user', runId, 1, 'user', 'Controlled stream fixture')
  const reply = { ...message('overlay-reply', runId, 6, 'assistant', 'First fragment. Second fragment.'), outputTurn: 1 }
  let streamRequests = 0
  let executing = true
  const events: StreamEvent[] = []
  const snapshot = () => coreSnapshot({ ...session, executing }, executing ? [user] : [user, reply], events)
  const publish = await installConversationStream(page, () => { streamRequests++; return snapshot() })
  streamRequests = 0
  async function publishEvents(additions: StreamEvent[]) {
    events.push(...additions)
    for (const event of additions) await publish(event)
  }
  await page.route('**/api/sessions**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && path.endsWith('/main-outputs')) return route.fulfill({ json: [] })
    if (request.method() !== 'GET') return route.continue()
    if (path === '/api/sessions') return patchSessionPage(route, session.id, executing)
    if (path === `/api/sessions/${session.id}/snapshot`) return route.fulfill({ json: snapshot() })
    if (path === `/api/sessions/${session.id}/messages`) return route.fulfill({ json: executing ? [user] : [user, reply] })
    if (path === `/api/sessions/${session.id}/event-page`) return route.fulfill({ json: events })
    if (path === `/api/sessions/${session.id}/runs/${runId}/model-output`) {
      const content = 'First fragment. '
      return route.fulfill({ json: { content, offset: 0, nextOffset: content.length, availableBytes: content.length, lastSequence: 3 } })
    }
    return route.continue()
  })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeEnabled()
  await expect.poll(() => streamRequests).toBe(1)
  await publishEvents([
      { sequence: 2, kind: 'model_request', data: { runId, provider: 'openai-chat', id: vista.modelId, key: 'test', turn: 1 } },
      { sequence: 3, kind: 'model_delta', data: { runId, turn: 1, content: 'First fragment. ' } },
  ])
  await expect(page.locator('.live-response .markdown')).toHaveText('First fragment.')
  const drawer = page.locator('.mobile-sessions-trigger')
  if (await drawer.isVisible()) await drawer.click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.locator('.settings-page')).toBeVisible()
  await expect(page).toHaveURL(url => url.pathname === (page.viewportSize()!.width <= 830 ? '/settings' : '/settings/general') && url.searchParams.get('session') === session.id)
  await publishEvents([{ sequence: 4, kind: 'model_delta', data: { runId, turn: 1, content: 'Second fragment.' } }])
  await expect(page.locator('.live-response .markdown')).toHaveText('First fragment. Second fragment.')
  await expect(page.locator('.settings-page')).toBeVisible()
  await closeSettings(page)
  await expect(page).toHaveURL(url => url.pathname === `/sessions/${session.id}`)
  await expect(page.locator('.live-response .markdown')).toHaveText('First fragment. Second fragment.')
  executing = false
  await publishEvents([
        { sequence: 5, kind: 'model_result', data: { runId, turn: 1, modelResult: { provider: 'openai-chat', id: vista.modelId, finishReason: 'completed', durationMs: 200, usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, reasoningTokens: 0 } } } },
        { sequence: 6, kind: 'run_finished', data: { runId, status: 'succeeded', message: reply } },
  ])
  await expect(page.locator('.messages article.assistant .markdown')).toHaveText(reply.content)
  await expect(page.locator('.live-response')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await expect(page.locator('.error')).toHaveCount(0)
  expect(streamRequests, 'Settings must retain the same conversation stream').toBe(1)
})

test('cancelling execution restores Send and allows the next message', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const runId = 'cancel-fixture-run'
  const user = message('cancel-user', runId, 1, 'user', 'Cancellation fixture')
  const initialEvents = [{ sequence: 2, kind: 'model_request', data: { runId, turn: 1, provider: 'openai-chat', id: vista.modelId, key: 'test' } }]
  let executing = true
  let cancelRequests = 0
  const sent: { content: string }[] = []
  const publish = await installConversationStream(page, () => coreSnapshot({ ...session, executing }, [user], initialEvents))
  await page.route('**/api/sessions**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && path.endsWith('/main-outputs')) return route.fulfill({ json: [] })
    if (path === `/api/sessions/${session.id}/cancel` && request.method() === 'POST') {
      cancelRequests++
      executing = false
      await publish({ sequence: 3, kind: 'run_finished', data: { runId, status: 'canceled', reason: 'Cancellation fixture' } })
      return route.fulfill({ status: 204, body: '' })
    }
    if (path === `/api/sessions/${session.id}/messages` && request.method() === 'POST') {
      sent.push(request.postDataJSON())
      return route.fulfill({ json: { message: message('after-cancel', 'next-run', 4, 'user', 'After cancellation') } })
    }
    if (request.method() !== 'GET') return route.continue()
    if (path === '/api/sessions') return patchSessionPage(route, session.id, executing)
    if (path === `/api/sessions/${session.id}/snapshot`) return route.fulfill({ json: coreSnapshot({ ...session, executing }, [user], initialEvents) })
    if (path === `/api/sessions/${session.id}/messages`) return route.fulfill({ json: [user] })
    if (path === `/api/sessions/${session.id}/event-page`) return route.fulfill({ json: initialEvents })
    return route.continue()
  })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const stop = page.getByRole('button', { name: 'Stop current execution', exact: true })
  await stop.scrollIntoViewIfNeeded()
  await expect(stop).toBeEnabled()
  await stop.click()
  await expect.poll(() => cancelRequests).toBe(1)
  await expect(stop).toHaveCount(0)
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toBeDisabled()
  await page.locator('.sender-card textarea').fill('After cancellation')
  await send.scrollIntoViewIfNeeded()
  await expect(send).toBeEnabled()
  await send.click()
  await expect(page.locator('.messages article.user .markdown').last()).toHaveText('After cancellation')
  expect(sent).toHaveLength(1)
  expect(sent[0].content).toBe('After cancellation')
  await expect(page.locator('.sender-card textarea')).toHaveValue('')
  await expect(page.locator('.error')).toHaveCount(0)
})
