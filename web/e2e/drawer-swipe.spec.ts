import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'

type Session = { id: string; title: string; open: boolean }
type Vista = { origin: string; api: (path: string, options?: RequestInit) => Promise<any> }

async function prepareSessions(page: Page, vista: Vista, extraRows = 0) {
  const active: Session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Current conversation' }) })
  const other: Session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Other conversation' }) })
  const rows = [active, other, ...Array.from({ length: extraRows }, (_, index) => ({
    ...other, id: `scroll-fixture-${index}`, title: `Scrollable conversation ${index + 1}`,
  }))]
  // Keep both real conversations in a stable order; the extra rows only supply scrollable content.
  await page.route('**/api/sessions?*', async route => {
    const params = new URL(route.request().url()).searchParams
    if (route.request().method() !== 'GET' || params.get('open') !== 'true') return route.continue()
    const response = await route.fetch()
    const result = await response.json()
    const page = Math.min(Number(params.get('page')), Math.ceil(rows.length / result.pageSize))
    const offset = (page - 1) * result.pageSize
    return route.fulfill({ response, json: { ...result, page, total: rows.length, items: rows.slice(offset, offset + result.pageSize) } })
  })
  await page.goto(`${vista.origin}/sessions/${active.id}`)
  await expect(page.locator('.conversation-header h2')).toHaveText(active.title)
  await expect(page.locator('.sender-card textarea')).toBeEnabled()
  return { active, other }
}

async function openDrawer(page: Page) {
  const panel = page.locator('.sessions-panel')
  await page.locator('.mobile-sessions-trigger:visible').tap()
  await expect(panel).toHaveClass(/mobile-open/)
  await expect.poll(() => panel.evaluate(element => Math.round(element.getBoundingClientRect().x))).toBe(0)
  return panel
}

test('one Back closes the drawer and choosing a destination does not reopen it', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const { active, other } = await prepareSessions(page, vista)
  const original = page.url()
  const draft = page.locator('.sender-card textarea')
  await draft.fill('Keep this conversation draft')
  const drawer = await openDrawer(page)
  const drawerURL = page.url()
  await page.goBack()
  await expect(page).toHaveURL(original)
  await expect(drawer).not.toHaveClass(/mobile-open/)
  await expect(draft).toHaveValue('Keep this conversation draft')
  await expect(page.locator('.mobile-sessions-trigger:visible')).toBeFocused()

  await page.goForward()
  await expect(drawer).toHaveClass(/mobile-open/)
  const viewport = page.viewportSize()!
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(drawer).not.toHaveClass(/mobile-open/)
  await expect(page).toHaveURL(drawerURL)
  await page.setViewportSize(viewport)
  await expect(drawer).toHaveClass(/mobile-open/)
  await expect(page).toHaveURL(drawerURL)
  await drawer.locator(`[data-session-id="${other.id}"] .session-name`).tap()
  await expect(page).toHaveURL(`${vista.origin}/sessions/${other.id}`)
  await expect(drawer).not.toHaveClass(/mobile-open/)
  await page.goBack()
  await expect(page).toHaveURL(original)
  await expect(drawer).not.toHaveClass(/mobile-open/)
  await expect(draft).toHaveValue('Keep this conversation draft')

  await openDrawer(page)
  await drawer.locator('.settings-trigger').tap()
  await expect(page).toHaveURL(url => url.pathname === '/settings' && url.searchParams.get('session') === active.id)
  await expect(page.locator('.settings-page')).toBeVisible()
  await page.goBack()
  await expect(page.locator('.settings-page')).toHaveCount(0)
  await expect(page).toHaveURL(original)
  await expect(drawer).not.toHaveClass(/mobile-open/)
})

async function touchInput(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  // Browser touch input exercises touch-action, native scrolling, pointer cancellation and clicks.
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, radiusX: 1, radiusY: 1, force: 1, id: 1 }],
  })
  return {
    start: (x: number, y: number) => send('touchStart', x, y),
    move: (x: number, y: number) => send('touchMove', x, y),
    end: () => send('touchEnd'),
  }
}

async function visibleCardPoint(page: Page, card: Locator) {
  await card.scrollIntoViewIfNeeded()
  const box = (await card.boundingBox())!
  const list = (await page.locator('.sessions-panel ul').boundingBox())!
  const top = Math.max(box.y, list.y)
  const bottom = Math.min(box.y + box.height, list.y + list.height)
  expect(bottom - top, 'The gesture must start on visible card content').toBeGreaterThan(10)
  return { x: box.x + box.width - 55, y: (top + bottom) / 2 }
}

async function backdropStrength(page: Page) {
  return page.locator('.mobile-sessions-backdrop').evaluate(element => {
    const style = getComputedStyle(element)
    const color = style.backgroundColor.match(/[\d.]+/g)!.map(Number)
    return Number(style.opacity) * (color[3] ?? 1)
  })
}

async function expectCurrentSession(page: Page, vista: Vista, active: Session, other: Session) {
  await expect(page).toHaveURL(url => url.pathname === `/sessions/${active.id}`)
  await expect(page.locator('.session-card.selected .session-name')).toHaveText(active.title)
  const sessions: Session[] = await vista.api('/sessions')
  expect(sessions.map(({ id, open }) => ({ id, open })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
    [active, other].map(({ id }) => ({ id, open: true })).sort((a, b) => a.id.localeCompare(b.id)),
  )
}

test.describe('attention badge', () => {
  test.use({ modelFailure: { status: 400, body: { error: {
    type: 'invalid_request_error', message: 'Synthetic provider failure for badge positioning',
  } } } })

  test('stays anchored across navigation and dismisses failures only after their errors are read', { tag: '@mobile-only' }, async ({ page, vista }, testInfo) => {
    const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Failed conversation' }) })
    const other = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Other conversation' }) })
    await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Create a failed run', modelKey: 'test' }) })
    await expect.poll(async () => (await vista.api('/sessions')).find((item: { id: string }) => item.id === session.id)?.latestRunStatus).toBe('failed')
    await page.goto(vista.origin + '/')
    const card = page.locator(`.sessions-panel [data-session-id="${session.id}"]`)
    const badge = page.locator('.mobile-sessions-trigger:visible .session-attention-dot')
    const reads: string[] = []

    async function expectBadgeInsideTrigger() {
      const trigger = page.locator('.mobile-sessions-trigger:visible')
      await expect(trigger.locator('.session-attention-dot')).toBeVisible()
      const bounds = await trigger.evaluate(element => {
        const button = element.getBoundingClientRect()
        const badge = element.querySelector('.session-attention-dot')!.getBoundingClientRect()
        return {
          left: badge.left - button.left, top: badge.top - button.top,
          right: button.right - badge.right, bottom: button.bottom - badge.bottom,
        }
      })
      for (const [edge, inset] of Object.entries(bounds)) {
        expect(inset, `The badge's ${edge} edge stays inside the session button`).toBeGreaterThanOrEqual(0)
      }
    }

    await expect(page.locator('.workspace.welcome')).toBeVisible()
    await expectBadgeInsideTrigger()
    // Count navigation reads after the initial workspace has synchronized.
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'GET' && ['/api/sessions', '/api/status', '/api/models'].includes(path)) reads.push(path)
    })
    await page.screenshot({ path: testInfo.outputPath('home-attention-badge.png'), animations: 'disabled' })
    const panel = await openDrawer(page)
    await panel.locator(`[data-session-id="${other.id}"] .session-name`).tap()
    await expect(page).toHaveURL(url => url.pathname === `/sessions/${other.id}`)
    await expect(page.locator('.conversation-header h2')).toBeVisible()
    await expectBadgeInsideTrigger()
    await page.screenshot({ path: testInfo.outputPath('conversation-attention-badge.png'), animations: 'disabled' })
    await openDrawer(page)
    await panel.locator('.sidebar-new-conversation').tap()
    await expect(page.locator('.workspace.welcome')).toBeVisible()
    await expectBadgeInsideTrigger()
    await openDrawer(page)
    await card.locator('.session-name').tap()
    await expect(page.locator('.run-failure-message')).toBeVisible()
    await expect(card.locator('.session-indicator.unread')).toHaveCount(0)
    await expect(badge).toHaveCount(0)
    await expect(card.locator('.session-indicator.failed')).toHaveText('Execution failed')
    expect(reads).toEqual([])
    await page.reload()
    await expect(page.locator('.run-failure-message')).toBeVisible()
    await expect(card.locator('.session-indicator.failed')).toHaveText('Execution failed')
    await expect(badge).toHaveCount(0)
    await openDrawer(page)
    await panel.locator('.sidebar-new-conversation').tap()
    await expect(page.locator('.workspace.welcome')).toBeVisible()
    await expect(badge).toHaveCount(0)

    const previous = (await vista.api(`/sessions/${session.id}/checkpoint`)).session
    reads.length = 0
    await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Create another failed run', modelKey: 'test' }) })
    await expectBadgeInsideTrigger()
    await expect.poll(async () => (await vista.api(`/sessions/${session.id}/checkpoint`)).session.latestReplySequence).toBeGreaterThan(previous.latestReplySequence)
    // A read receipt from another client clears only the reminder, through SSE.
    const latest = (await vista.api(`/sessions/${session.id}/checkpoint`)).session
    await vista.api(`/sessions/${session.id}/read`, { method: 'POST', body: JSON.stringify({ sequence: latest.latestReplySequence }) })
    await expect(badge).toHaveCount(0)
    await expect(card.locator('.session-indicator.failed')).toHaveText('Execution failed')
    expect(reads).toEqual([])
  })
})

test('a slow short left drag follows the finger, fades the backdrop, and springs back', { tag: '@mobile-only' }, async ({ page, vista }, testInfo) => {
  const { active, other } = await prepareSessions(page, vista)
  const panel = await openDrawer(page)
  const card = panel.locator('.session-card').filter({ hasText: other.title })
  const start = await visibleCardPoint(page, card)
  const touch = await touchInput(page)
  const initialBackdrop = await backdropStrength(page)
  await touch.start(start.x, start.y)
  await page.waitForTimeout(100)
  await touch.move(start.x - 30, start.y + 1)
  await expect.poll(() => panel.evaluate(element => element.getBoundingClientRect().x)).toBeLessThan(-15)
  const firstX = await panel.evaluate(element => element.getBoundingClientRect().x)
  await page.waitForTimeout(100)
  await touch.move(start.x - 60, start.y + 2)
  await expect.poll(() => panel.evaluate(element => element.getBoundingClientRect().x)).toBeLessThan(firstX - 15)
  const draggedX = await panel.evaluate(element => element.getBoundingClientRect().x)
  expect(draggedX).toBeGreaterThan(-80)
  expect(await backdropStrength(page)).toBeLessThan(initialBackdrop)
  expect(await backdropStrength(page)).toBeGreaterThan(0)
  await page.screenshot({ path: testInfo.outputPath('drawer-following-finger.png') })
  // Stop moving before release so distance, rather than a fling, decides the result.
  await page.waitForTimeout(250)
  await touch.end()
  await expect(panel).toHaveClass(/mobile-open/)
  await expect.poll(() => panel.evaluate(element => Math.round(element.getBoundingClientRect().x))).toBe(0)
  await expect.poll(() => backdropStrength(page)).toBeCloseTo(initialBackdrop, 2)
  await expectCurrentSession(page, vista, active, other)
})

test('a long left drag and a short fast fling both close without activating a card', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const { active, other } = await prepareSessions(page, vista)
  const touch = await touchInput(page)
  for (const fast of [false, true]) {
    const panel = await openDrawer(page)
    const start = await visibleCardPoint(page, panel.locator('.session-card').filter({ hasText: other.title }))
    await touch.start(start.x, start.y)
    const distance = fast ? 70 : 200
    for (let step = 1; step <= (fast ? 2 : 4); step++) {
      await page.waitForTimeout(fast ? 12 : 85)
      await touch.move(start.x - distance * step / (fast ? 2 : 4), start.y + 1)
    }
    if (!fast) await page.waitForTimeout(200)
    await touch.end()
    await expect(panel, fast ? 'A short fast fling closes the drawer' : 'A long slow drag closes the drawer').not.toHaveClass(/mobile-open/)
    await expect(page.locator('.mobile-sessions-backdrop')).toHaveCount(0)
    await expect.poll(() => panel.evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(0)
    await expectCurrentSession(page, vista, active, other)
  }
})

test('dragging from a menu button preserves the session and the next tap still activates it', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const { active, other } = await prepareSessions(page, vista)
  const panel = await openDrawer(page)
  const card = panel.locator('.session-card').filter({ hasText: other.title })
  const close = card.locator('.session-menu')
  await close.scrollIntoViewIfNeeded()
  const button = (await close.boundingBox())!
  const start = { x: button.x + button.width / 2, y: button.y + button.height / 2 }
  const touch = await touchInput(page)
  await touch.start(start.x, start.y)
  await page.waitForTimeout(100)
  await touch.move(start.x - 30, start.y)
  await page.waitForTimeout(100)
  await touch.move(start.x - 60, start.y)
  await page.waitForTimeout(250)
  await touch.end()
  await expect(panel).toHaveClass(/mobile-open/)
  await expect.poll(() => panel.evaluate(element => Math.round(element.getBoundingClientRect().x))).toBe(0)
  await expectCurrentSession(page, vista, active, other)
  await card.locator('.session-name').tap()
  await expect(page).toHaveURL(url => url.pathname === `/sessions/${other.id}`)
  await expect(page.locator('.conversation-header h2')).toHaveText(other.title)
  await expect(panel).not.toHaveClass(/mobile-open/)
  await expect(page.locator('.sender-card textarea')).toBeFocused()
})

test('vertical touch scrolling keeps the drawer open without switching or closing sessions', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const { active, other } = await prepareSessions(page, vista, 24)
  const panel = await openDrawer(page)
  const list = panel.locator('ul')
  const workspaceTrigger = panel.getByRole('button', { name: 'Workspaces', exact: true })
  await expect(workspaceTrigger).toBeInViewport({ ratio: 1 })
  const footerY = (await workspaceTrigger.boundingBox())!.y
  // The list scrolls independently so footer controls remain reachable.
  await list.evaluate(element => { element.scrollTop = 0 })
  const box = (await list.boundingBox())!
  expect(await list.evaluate(element => element.scrollHeight)).toBeGreaterThan(box.height)
  const bottom = box.y + box.height - 8
  const top = box.y + 8
  const start = { x: box.x + box.width / 2, y: bottom }
  const distance = Math.min(220, bottom - top)
  expect(distance).toBeGreaterThan(25)
  const touch = await touchInput(page)
  await touch.start(start.x, start.y)
  for (let step = 1; step <= 5; step++) {
    await page.waitForTimeout(30)
    await touch.move(start.x - 2, start.y - distance * step / 5)
  }
  await touch.end()
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(15)
  await expect(workspaceTrigger).toBeInViewport({ ratio: 1 })
  expect((await workspaceTrigger.boundingBox())!.y).toBeCloseTo(footerY, 0)
  await expect(panel).toHaveClass(/mobile-open/)
  await expect.poll(() => panel.evaluate(element => Math.round(element.getBoundingClientRect().x))).toBe(0)
  await expectCurrentSession(page, vista, active, other)
})
