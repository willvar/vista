import type { Locator, Page } from '@playwright/test'
import { scrollToMessage } from './conversation-scroll'
import { test, expect } from './fixtures'
import { selectSessions } from './session-manager-actions'

test.use({ questionTool: true, replyWithPrompt: true })

// These cases specifically exercise the independent branch path.
test.beforeEach(async ({ vista }) => {
  await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ branching: true }) })
})

test('activity in another branch reorders both session lists without a reload', async ({ page, vista }) => {
  const post = (path: string, body: object = {}) => vista.api(path, { method: 'POST', body: JSON.stringify(body) })
  const root = await post('/sessions', { title: 'Branched conversation' })
  const { message: original } = await post(`/sessions/${root.id}/messages`, { content: 'Original message' })
  await expect.poll(async () => (await vista.api(`/sessions/${root.id}/checkpoint`)).session.executing).toBe(false)
  const { session: child } = await post(`/sessions/${root.id}/messages/${original.id}/revert`)
  const peer = await post('/sessions', { title: 'Peer conversation' })
  await vista.api(`/sessions/${peer.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Newer peer' }) })

  const sortByUpdate = async (tab: Page, panel: Locator) => {
    await panel.getByRole('button', { name: 'Sort sessions', exact: true }).click()
    await tab.getByRole('menuitemradio', { name: 'Updated: newest first', exact: true }).click()
  }
  const manager = await page.context().newPage()
  try {
    await Promise.all([page.goto(vista.origin + '/'), manager.goto(vista.origin + '/sessions')])
    const sidebar = page.locator('.sessions-panel')
    const managerList = manager.locator('.session-manager-page')
    const sidebarRows = sidebar.locator('.session-card')
    const managedRows = managerList.locator('.managed-session')
    await Promise.all([sortByUpdate(page, sidebar), sortByUpdate(manager, managerList)])
    await expect(sidebarRows.first()).toHaveAttribute('data-session-id', peer.id)
    await expect(managedRows.first()).toHaveAttribute('data-session-id', peer.id)

    // Keep the reply paused to verify that the committed user message alone
    // moves the group in both existing views.
    const release = vista.pauseModelReplies()
    try {
      const { message } = await post(`/sessions/${child.id}/messages`, { content: 'Continue only in the child' })
      await expect(sidebarRows.first()).toHaveAttribute('data-session-id', root.id)
      await expect(managedRows.first()).toHaveAttribute('data-session-id', root.id)
      await expect(sidebarRows).toHaveCount(2)
      await expect(managedRows).toHaveCount(2)
      await expect.poll(async () => Date.parse((await managedRows.first().locator('time').getAttribute('datetime')) ?? ''))
        .toBeGreaterThanOrEqual(Date.parse(message.createdAt))
    } finally { release() }
  } finally { await manager.close() }
})

test('a saved branch preference follows the Profile while group activity opens its own branch', { tag: '@responsive' }, async ({ page, browser, vista }, info) => {
  test.setTimeout(55_000)
  const post = (path: string, body: object = {}) => vista.api(path, { method: 'POST', body: JSON.stringify(body) })
  const root = await post('/sessions', { title: 'Branch workspace' })
  const elsewhere = await post('/sessions', { title: 'Elsewhere' })
  const sent = await post(`/sessions/${root.id}/messages`, { content: 'A message with alternatives' })
  await expect.poll(async () => (await vista.api(`/sessions/${root.id}/checkpoint`)).session.executing).toBe(false)
  const fork = () => post(`/sessions/${root.id}/messages/${sent.message.id}/revert`)
  const { session: preferred } = await fork()
  await post(`/sessions/${preferred.id}/messages`, { content: 'Preferred alternative' })
  await expect.poll(async () => (await vista.api(`/sessions/${preferred.id}/checkpoint`)).session.executing).toBe(false)
  const { session: attention } = await fork()
  const url = (id: string) => `${vista.origin}/sessions/${id}`
  const row = (tab: Page, id: string) => tab.locator(`.session-card[data-session-id="${id}"]`)
  const showSidebar = async (tab: Page) => {
    if (info.project.name !== 'desktop' && !await tab.locator('#sessions-panel.mobile-open').count()) {
      await tab.getByRole('button', { name: 'Open sessions', exact: true }).click()
    }
  }
  const enter = async (tab: Page, id: string, target = id) => {
    await showSidebar(tab)
    await row(tab, id).click()
    await expect(tab).toHaveURL(url(target))
  }
  const entryId = async () => (await vista.api('/sessions?open=true')).find((item: { id: string }) => item.id === root.id)?.branchGroup?.entryId
  const device = await browser.newContext({ viewport: info.project.use.viewport, isMobile: info.project.use.isMobile, hasTouch: info.project.use.hasTouch, locale: 'en-US' })
  const other = await device.newPage()
  try {
    await page.goto(url(root.id))
    await other.goto(url(root.id))
    await scrollToMessage(other, sent.message.sequence)
    await expect(other.locator('article.user')).toContainText('A message with alternatives')
    await expect.poll(entryId).toBe(attention.id) // Forking made the newest branch current.
    await scrollToMessage(page, sent.message.sequence)
    await page.locator('article.user').getByRole('button', { name: 'Next branch', exact: true }).click()
    await expect(page).toHaveURL(url(preferred.id))
    await expect.poll(entryId).toBe(preferred.id)

    // This reply begins with a question tool call, not streamed text.
    // Hold it before output so the executing badge stays observable.
    const release = vista.pauseModelReplies()
    try {
      await post(`/sessions/${attention.id}/messages`, { content: 'Ask me about the setup' })
      await showSidebar(other)
      await expect(row(other, root.id).getByRole('button', { name: 'Executing', exact: true })).toBeVisible()
      // The other device did not switch branches; on mobile its drawer is still open.
      await expect(other).toHaveURL(url(root.id) + (info.project.name === 'desktop' ? '' : '?layer=sessions-drawer:'))
      await enter(other, elsewhere.id)
      await enter(other, root.id, preferred.id)
      await expect(row(other, root.id)).toHaveAttribute('aria-current', 'page')
      await expect(row(other, preferred.id)).toHaveCount(0)
    } finally { release() }

    await showSidebar(other)
    const awaiting = row(other, root.id).getByRole('button', { name: 'Waiting for your answer', exact: true })
    if (info.project.name === 'desktop') {
      await awaiting.hover()
      await expect(awaiting).toHaveCSS('text-decoration-line', 'none')
    }
    await awaiting.click()
    await expect(other).toHaveURL(url(attention.id))
    await expect(other.locator('.sender-card .question-form')).toBeVisible()
    expect(await entryId()).toBe(preferred.id)
    await other.goto(url(root.id))
    await other.reload()
    await scrollToMessage(other, sent.message.sequence)
    await expect(other.locator('article.user')).toContainText('A message with alternatives')
    expect(await entryId()).toBe(preferred.id) // Exact URLs and reloads don't write preferences.

    await post(`/sessions/${preferred.id}/close`)
    await other.goto(url(elsewhere.id))
    await enter(other, root.id)
    expect((await vista.api(`/sessions/${preferred.id}/checkpoint`)).session.open).toBe(false)
    await post(`/sessions/${root.id}/close`)
    await other.goto(url(elsewhere.id))
    await enter(other, root.id, attention.id)
    await expect(row(other, root.id)).toHaveAttribute('aria-current', 'page')
    expect((await vista.api(`/sessions/${root.id}/checkpoint`)).session.open).toBe(false)
    await other.goto(`${vista.origin}/sessions`)
    const managed = other.locator(`.managed-session[data-session-id="${root.id}"]`)
    await expect(managed.locator('.managed-session-meta')).not.toContainText('Closed')
    await managed.locator('.managed-session-entry').click()
    await expect(other).toHaveURL(url(attention.id))
  } finally {
    await device.close()
  }
})


test('closing and deleting a conversation apply once to every branch', { tag: '@responsive' }, async ({ page, context, vista, isMobile }) => {
  test.setTimeout(55_000)
  const post = (path: string, body: object = {}) => vista.api(path, { method: 'POST', body: JSON.stringify(body) })
  const root = await post('/sessions', { title: 'One conversation, several versions' })
  const other = await post('/sessions', { title: 'Unrelated conversation' })
  const sent = await post(`/sessions/${root.id}/messages`, { content: 'Original saved input', modelKey: 'test' })
  const checkpoint = (id: string) => vista.api(`/sessions/${id}/checkpoint`)
  await expect.poll(async () => (await checkpoint(root.id)).session.executing).toBe(false)
  const fork = async () => (await post(`/sessions/${root.id}/messages/${sent.message.id}/revert`)).session
  const active = await fork()
  const closed = await fork()
  // Use the compatibility endpoint to stage an already closed root and a
  // closed branch. The WebUI still manages one complete conversation.
  await post(`/sessions/${root.id}/close`)
  await post(`/sessions/${closed.id}/close`)
  const ids = [root.id, active.id, closed.id]
  const row = page.locator(`.session-card[data-session-id="${root.id}"]`)
  const openSidebar = async () => {
    if (isMobile && !await page.locator('#sessions-panel.mobile-open').count()) {
      await page.getByRole('button', { name: 'Open sessions', exact: true }).tap()
    }
  }
  const mutations: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'DELETE' || request.method() === 'POST' && path.endsWith('/close')) mutations.push(path)
  })
  const observe = await context.newPage()
  await page.goto(`${vista.origin}/sessions/${active.id}`)
  await observe.goto(`${vista.origin}/sessions/${active.id}`)
  const release = vista.pauseModelReplies()
  try {
    await post(`/sessions/${active.id}/messages`, { content: 'A branch with live work', modelKey: 'test' })
    await expect.poll(async () => (await checkpoint(active.id)).session.executing).toBe(true)
    await expect(observe.locator('article.user')).toContainText('A branch with live work')
    await openSidebar()
    await row.getByRole('button', { name: 'Session menu', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Close', exact: true }).click()
    const confirmation = page.getByRole('dialog', { name: 'Close session?', exact: true })
    expect(mutations).toEqual([])
    await expect(confirmation).toContainText('every branch')
    await confirmation.getByRole('button', { name: 'Close and stop', exact: true }).click()
    await expect(confirmation).toBeHidden()
    await expect(row).toHaveCount(0)
    await expect(page).toHaveURL(vista.origin + '/')
    for (const id of ids) expect((await checkpoint(id)).session).toMatchObject({ open: false, executing: false })
    await expect(observe.locator('.sender-card')).toHaveCount(0)
    await expect(observe.locator('article.user')).toContainText('A branch with live work')
    expect((await vista.api('/status')).workerMetrics.every((worker: { sessionId: string }) => !ids.includes(worker.sessionId))).toBe(true)
  } finally { release() }
  await openSidebar()
  await page.getByRole('button', { name: 'Manage sessions', exact: true }).click()
  const manager = page.locator('.session-manager-page')
  const group = manager.locator(`.managed-session[data-session-id="${root.id}"]`)
  await expect(group).toBeVisible()
  await group.locator('.managed-session-entry').click()
  await expect(page).toHaveURL(`${vista.origin}/sessions/${root.id}`)
  expect((await checkpoint(active.id)).session.open).toBe(false)
  await scrollToMessage(page, sent.message.sequence)
  const next = page.locator('article.user').getByRole('button', { name: 'Next branch', exact: true })
  if (isMobile) await next.tap()
  else await next.click()
  await expect(page).toHaveURL(`${vista.origin}/sessions/${active.id}`)
  await expect(page.locator('article.user')).toContainText('A branch with live work')
  expect((await checkpoint(active.id)).session).toMatchObject({ open: true, executing: false })
  expect((await checkpoint(closed.id)).session.open).toBe(false)
  // Delete the group from the manager while a derived conversation is visible.
  await openSidebar()
  await page.getByRole('button', { name: 'Manage sessions', exact: true }).click()
  await expect(page).toHaveURL(url => url.pathname === '/sessions' && url.searchParams.get('session') === active.id)
  await selectSessions(manager)
  await group.getByRole('checkbox').check()
  await manager.getByRole('button', { name: 'Delete selected', exact: true }).click()
  const deleteConfirm = page.getByRole('dialog', { name: 'Delete selected', exact: true })
  await expect(deleteConfirm).toContainText('All branches will be permanently deleted.')
  expect(mutations).toEqual([`/api/sessions/${root.id}/group/close`])
  await deleteConfirm.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(group).toHaveCount(0)
  await expect(page).toHaveURL(url => url.pathname === '/sessions' && !url.searchParams.has('session'))
  await expect(observe).toHaveURL(vista.origin + '/')
  for (const id of ids) expect((await page.request.get(`${vista.origin}/api/sessions/${id}/checkpoint`)).status()).toBe(404)
  expect((await checkpoint(other.id)).session.open).toBe(true)
  expect(mutations).toEqual([`/api/sessions/${root.id}/group/close`, `/api/sessions/${root.id}/group`])
})

test('all branches display and edit one title across clients and reconnects', { tag: '@responsive' }, async ({ page, browser, vista, isMobile }, info) => {
  const post = (path: string, body: object = {}) => vista.api(path, { method: 'POST', body: JSON.stringify(body) })
  const patch = (id: string, title: string) => vista.api(`/sessions/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) })
  const root = await post('/sessions', { title: 'Title at fork time' })
  const { message } = await post(`/sessions/${root.id}/messages`, { content: 'A saved message to branch from' })
  await expect.poll(async () => (await vista.api(`/sessions/${root.id}/checkpoint`)).session.executing).toBe(false)
  const { session: branch } = await post(`/sessions/${root.id}/messages/${message.id}/revert`)
  await vista.api(`/sessions/${branch.id}/branch-preference`, { method: 'PUT' })
  await patch(root.id, 'Title after the fork')
  const url = (id: string) => `${vista.origin}/sessions/${id}`
  const header = page.locator('.conversation-header')
  const title = (tab: Page) => tab.locator('.conversation-header h2')
  const otherContext = await browser.newContext({ viewport: info.project.use.viewport, isMobile, hasTouch: info.project.use.hasTouch, locale: 'en-US' })
  try {
    const other = await otherContext.newPage()
    await other.goto(url(root.id))
    await page.goto(vista.origin + '/')
    if (isMobile) await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
    const rootRow = page.locator(`.session-card[data-session-id="${root.id}"]`)
    await expect(rootRow.locator('.session-name')).toHaveText('Title after the fork')
    await rootRow.click()
    await expect(page).toHaveURL(url(branch.id))
    await expect(title(page)).toHaveText('Title after the fork')
    await expect(title(other)).toHaveText('Title after the fork')

    await header.getByRole('button', { name: 'Rename', exact: true }).click()
    await header.getByRole('textbox', { name: 'Session title', exact: true }).fill('Renamed in the branch')
    await page.locator('.sender-card textarea').click()
    await expect(title(page)).toHaveText('Renamed in the branch')
    await expect(title(other)).toHaveText('Renamed in the branch')
    await expect(other).toHaveURL(url(root.id))
    await scrollToMessage(other, message.sequence)
    await expect(other.locator('article.user')).toContainText('A saved message to branch from')

    await otherContext.setOffline(true)
    await patch(branch.id, 'Title during disconnect')
    await expect(title(page)).toHaveText('Title during disconnect')
    await otherContext.setOffline(false)
    await other.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(title(other)).toHaveText('Title during disconnect')
    await page.reload()
    await expect(title(page)).toHaveText('Title during disconnect')
    await page.goto(url(root.id))
    await expect(title(page)).toHaveText('Title during disconnect')
  } finally {
    await otherContext.close()
  }
})

test.describe('current branch list status after failure', () => {
  test.use({
    questionTool: false,
    replyWithPrompt: true,
    modelFailure: { status: 403, attempts: 1, body: { error: { message: 'Synthetic initial failure' } } },
  })

  test('forking from a failed branch updates the current branch and clears the sidebar failure badge @responsive', async ({ page, vista, isMobile }) => {
    const post = (path: string, body: object = {}) => vista.api(path, { method: 'POST', body: JSON.stringify(body) })
    const root = await post('/sessions', { title: 'Recover by branching' })
    await post(`/sessions/${root.id}/messages`, { content: 'Trigger initial failure' })
    await expect.poll(async () => (await vista.api(`/sessions/${root.id}/checkpoint`)).session.latestRunStatus).toBe('failed')

    const showSidebar = async () => {
      if (isMobile && !await page.locator('#sessions-panel.mobile-open').count()) {
        await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
      }
    }
    await page.goto(`${vista.origin}/sessions/${root.id}`)
    const row = page.locator(`.session-card[data-session-id="${root.id}"]`)
    await showSidebar()
    await expect(row.locator('.session-indicator.failed')).toHaveText('Execution failed')
    if (isMobile) await page.getByRole('button', { name: 'Close session list', exact: true }).click()

    // Edit and resend the failed user prompt to fork a healthy branch.
    await page.locator('article.user').getByRole('button', { name: 'Edit message', exact: true }).click()
    await page.locator('.sender-card textarea').fill('Healthy forked prompt')
    await page.locator('.sender-card .composer-send').click()
    await expect(page).not.toHaveURL(`${vista.origin}/sessions/${root.id}`)
    const healthyId = new URL(page.url()).pathname.split('/').pop()!
    await expect(page.locator('article.assistant')).toContainText('Mock reply: Healthy forked prompt')

    // Sidebar switches entryId to the new branch and clears the old root's Execution failed badge.
    await expect.poll(async () => (await vista.api('/sessions?open=true')).find((item: { id: string }) => item.id === root.id)?.branchGroup?.entryId).toBe(healthyId)
    await showSidebar()
    await expect(row.locator('.session-indicator.failed')).toHaveCount(0)
    if (isMobile) await page.getByRole('button', { name: 'Close session list', exact: true }).click()

    // Switching back to the failed root via branch arrows restores its failure badge; switching forward clears it again.
    await page.locator('article.user').getByRole('button', { name: 'Previous branch', exact: true }).click()
    await expect(page).toHaveURL(`${vista.origin}/sessions/${root.id}`)
    await showSidebar()
    await expect(row.locator('.session-indicator.failed')).toHaveText('Execution failed')
    if (isMobile) await page.getByRole('button', { name: 'Close session list', exact: true }).click()
    await page.locator('article.user').getByRole('button', { name: 'Next branch', exact: true }).click()
    await expect(page).toHaveURL(`${vista.origin}/sessions/${healthyId}`)
    await showSidebar()
    await expect(row.locator('.session-indicator.failed')).toHaveCount(0)
  })
})
