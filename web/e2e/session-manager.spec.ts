import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from '@playwright/test'
import { test, expect, type VistaFixture } from './fixtures'
import { selectSessions, sessionManagerAction } from './session-manager-actions'

test('manager rows share one hover surface and clear menu highlighting after dismissal', { tag: '@desktop-only' }, async ({ page, vista, isMobile }, info) => {
  const open = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Open conversation hover' }) })
  const closed = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Closed conversation hover' }) })
  await vista.api(`/sessions/${closed.id}/close`, { method: 'POST' })
  for (const theme of ['light', 'dark']) {
    await page.goto(vista.origin + '/sessions')
    await page.evaluate(value => localStorage.setItem('vista-appearance', value), theme)
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    const manager = page.locator('.session-manager-page')
    const heading = manager.getByRole('heading', { name: 'Manage sessions', exact: true })
    await expect(manager.locator('.managed-session')).toHaveCount(2)
    for (const id of [open.id, closed.id]) {
      const row = manager.locator(`[data-session-id="${id}"]`)
      const entry = row.locator('.managed-session-entry')
      const menuTrigger = row.locator('.session-menu')
      await heading.hover()
      const resting = await row.evaluate(async element => {
        await Promise.allSettled(element.getAnimations().map(animation => animation.finished))
        return getComputedStyle(element).backgroundColor
      })
      // The whole information region is one target, including space below its title.
      await row.hover({ position: { x: 20, y: (await row.boundingBox())!.height - 8 } })
      await expect(row).not.toHaveCSS('background-color', resting)
      const hovered = await row.evaluate(async element => {
        await Promise.allSettled(element.getAnimations().map(animation => animation.finished))
        return getComputedStyle(element).backgroundColor
      })
      await expect(entry, 'The title must not draw a second button-shaped hover surface').toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await entry.hover()
      await expect(row).toHaveCSS('background-color', hovered)
      await expect(entry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await page.screenshot({ path: info.outputPath(`session-row-hover-${theme}.png`), animations: 'disabled' })
      for (const control of [row.locator('.session-pin'), menuTrigger]) {
        await control.hover()
        await expect(row).toHaveCSS('background-color', hovered)
        await expect(entry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      }
      await menuTrigger.click()
      const popup = page.getByRole('menu')
      await popup.getByRole('menuitem', { name: 'Rename', exact: true }).hover()
      await expect.poll(() => row.evaluate(element => element.matches(':hover'))).toBe(false)
      await expect(row).toHaveCSS('background-color', hovered)
      await heading.click()
      await expect(popup).toHaveCount(0)
      await expect(row).toHaveCSS('background-color', resting)
      await expect(menuTrigger).toHaveCSS('outline-style', 'none')
      await menuTrigger.click()
      await expect(popup).toBeVisible()
      await menuTrigger.click()
      await expect(popup).toHaveCount(0)
      await expect(row).toHaveCSS('background-color', hovered)
      await heading.hover()
      await expect(row).toHaveCSS('background-color', resting)
    }
    await selectSessions(manager)
    await manager.getByRole('checkbox', { name: 'Select all shown', exact: true }).check()
    await heading.hover()
    const selectedRow = manager.locator(`[data-session-id="${open.id}"]`)
    const selectedColor = await selectedRow.evaluate(async element => {
      await Promise.allSettled(element.getAnimations().map(animation => animation.finished))
      return getComputedStyle(element).backgroundColor
    })
    await selectedRow.hover()
    await expect(selectedRow).toHaveCSS('background-color', selectedColor)
  }
})

test('the same row entry opens either session state and retains a recoverable reopen error', async ({ page, vista }) => {
  const open = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Existing open conversation' }) })
  const closed = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Closed conversation entry' }) })
  await vista.api(`/sessions/${closed.id}/close`, { method: 'POST' })
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const row = manager.locator(`[data-session-id="${closed.id}"]`)
  await expect(manager.locator('.managed-session-entry')).toHaveCount(2)
  await expect(manager.getByRole('button', { name: 'Open', exact: true })).toHaveCount(0)
  await expect(row.locator('.managed-session-meta')).toContainText('Closed')
  await sessionManagerAction(page, row, 'Rename')
  await row.getByRole('textbox', { name: 'Session title', exact: true }).press('Escape')
  await row.getByRole('button', { name: 'Pin session', exact: true }).click()
  await expect(page).toHaveURL(vista.origin + '/sessions')
  expect((await vista.api('/sessions?open=false')).some((item: { id: string }) => item.id === closed.id)).toBe(true)
  let attempts = 0
  await page.route(`**/api/sessions/${closed.id}/open`, async route => {
    attempts++
    if (attempts === 1) await route.fulfill({ status: 503, body: 'No capacity to reopen this session' })
    else await route.continue()
  })
  // Whitespace beneath the title uses the same entry as the title itself.
  await row.click({ position: { x: 20, y: (await row.boundingBox())!.height - 8 } })
  await expect(manager.getByRole('alert')).toContainText('No capacity to reopen this session')
  await expect(page).toHaveURL(vista.origin + '/sessions')
  await expect(row.locator('.managed-session-entry')).toBeEnabled()
  await row.locator('.managed-session-entry').click()
  await expect(page).toHaveURL(`${vista.origin}/sessions/${closed.id}`)
  expect(attempts).toBe(2)
  expect((await vista.api('/sessions?open=true')).some((item: { id: string }) => item.id === closed.id)).toBe(true)
  await page.goto(vista.origin + '/sessions')
  await manager.locator(`[data-session-id="${open.id}"] .managed-session-entry`).click()
  await expect(page).toHaveURL(`${vista.origin}/sessions/${open.id}`)
  expect(attempts).toBe(2)
})

test('toolbar sorting orders the full archive, clears page selection and follows SSE changes', async ({ page, vista }, info) => {
  test.setTimeout(60_000)
  for (let i = 0; i < 12; i++) {
    const item = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: `Sorting archive ${i}` }) })
    await vista.api(`/sessions/${item.id}/close`, { method: 'POST' })
  }
  const initial = (await vista.api('/sessions?page=1&pageSize=100')).items as { id: string; title: string }[]
  const pinned = initial.at(-1)!
  await vista.api(`/sessions/${pinned.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: true }) })
  const unpinned = initial.filter(item => item.id !== pinned.id)
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const rows = manager.locator('.managed-session')
  const pager = manager.locator('.list-pagination')
  await expect(rows).toHaveCount(10)
  const sortTrigger = manager.getByRole('button', { name: 'Sort sessions', exact: true })
  await sortTrigger.click()
  const menu = page.getByRole('menu', { name: 'Sort sessions', exact: true })
  await expect(menu).toBeInViewport()
  await expect(menu.getByRole('menuitemradio', { name: 'Created: newest first', exact: true })).toBeChecked()
  await page.keyboard.press('Escape')
  await pager.locator('.ui-pagination-item-2').click()
  await expect(pager.getByRole('status')).toHaveText('11–12 of 12')
  await selectSessions(manager)
  await manager.getByRole('checkbox', { name: 'Select all shown', exact: true }).check()
  await expect(manager.locator('.session-selection-toolbar [role="status"]')).toHaveText('2 selected')
  const reads: URL[] = []
  const unrelated: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (request.method() !== 'GET') return
    if (url.pathname === '/api/sessions' && url.searchParams.has('page')) reads.push(url)
    else if (['/api/models', '/api/status', '/api/sessions'].includes(url.pathname)) unrelated.push(url.pathname + url.search)
  })
  await sortTrigger.click()
  await expect(menu).toBeInViewport()
  await menu.getByRole('menuitemradio', { name: 'Created: oldest first', exact: true }).click()
  await expect(pager.getByRole('status')).toHaveText('1–10 of 12')
  const oldestOrder = [pinned, ...unpinned.slice().reverse()].slice(0, 10).map(item => item.title)
  await expect(rows.locator('.session-name')).toHaveText(oldestOrder)
  await expect(manager.locator('.session-selection-toolbar [role="status"]')).toHaveText('0 selected')
  expect(reads).toHaveLength(1)
  expect(reads[0]!.searchParams.get('sort')).toBe('created-asc')
  expect(reads[0]!.searchParams.get('page')).toBe('1')
  await manager.getByRole('button', { name: 'Done', exact: true }).click()
  const latest = unpinned.at(-1)!
  await vista.api(`/sessions/${latest.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Latest activity from another client' }) })
  await expect(manager).toContainText('Latest activity from another client')
  await sortTrigger.click()
  await menu.getByRole('menuitemradio', { name: 'Updated: newest first', exact: true }).click()
  await expect(rows.nth(0)).toHaveAttribute('data-session-id', pinned.id)
  await expect(rows.nth(1)).toHaveAttribute('data-session-id', latest.id)
  const snapshot = await vista.api('/sessions?page=1&pageSize=10&sort=updated-desc')
  await expect(rows.nth(1).locator('time')).toHaveAttribute('datetime', snapshot.items[1].updatedAt)
  const nextLatest = unpinned.at(-2)!
  await vista.api(`/sessions/${nextLatest.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'A newer conversation update' }) })
  await expect(rows.nth(1)).toHaveAttribute('data-session-id', nextLatest.id)
  await sortTrigger.click()
  await expect(menu.getByRole('menuitemradio', { name: 'Updated: newest first', exact: true })).toBeChecked()
  await page.screenshot({ path: info.outputPath('session-manager-sort-menu.png'), animations: 'disabled' })
  await menu.getByRole('menuitemradio', { name: 'Updated: oldest first', exact: true }).click()
  await expect(rows.nth(0)).toHaveAttribute('data-session-id', pinned.id)
  await expect(rows.nth(1)).not.toHaveAttribute('data-session-id', nextLatest.id)
  expect(unrelated).toEqual([])
  expect(reads.every(url => url.searchParams.get('pageSize') === '10')).toBe(true)
  await expect(page.locator('.state-sync-error')).toHaveCount(0)
})

test('selection mode selects whole rows without navigation and shows only applicable batch actions', async ({ page, vista }) => {
  const open = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Open task' }) })
  const closed = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Retained task' }) })
  await vista.api(`/sessions/${closed.id}/close`, { method: 'POST' })
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const rows = manager.locator('.managed-session')
  await expect(rows).toHaveCount(2)
  await expect(manager.getByRole('checkbox')).toHaveCount(0)
  await expect(manager.locator('.session-bulk-actions')).toHaveCount(0)
  await expect(manager.getByRole('button', { name: 'Session menu', exact: true })).toHaveCount(2)
  await expect(manager.locator('.session-filter-count')).toHaveText(['2', '1', '1'])
  const titleOffsets = await rows.locator('.session-name').evaluateAll(elements => elements.map(element => {
    const range = document.createRange()
    range.selectNodeContents(element)
    return range.getBoundingClientRect().y - element.parentElement!.getBoundingClientRect().y
  }))
  expect(Math.max(...titleOffsets) - Math.min(...titleOffsets), 'Open and closed session titles share the same vertical alignment').toBeLessThanOrEqual(1.1)
  const redundant: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && ['/api/models', '/api/status', '/api/sessions'].includes(path)) redundant.push(request.url())
  })
  await selectSessions(manager)
  const selected = manager.locator('.session-selection-toolbar [role="status"]')
  await expect(selected).toHaveText('0 selected')
  await expect(rows.getByRole('button')).toHaveCount(0)
  const titleElement = rows.filter({ hasText: 'Open task' }).locator('.session-name')
  // ID ordering can put this row below the short landscape viewport.
  await titleElement.scrollIntoViewIfNeeded()
  const title = await titleElement.boundingBox()
  await page.mouse.click(title!.x + title!.width / 2, title!.y + title!.height / 2)
  await expect(selected).toHaveText('1 selected')
  await expect(manager.getByRole('checkbox', { name: 'Select Open task', exact: true })).toBeChecked()
  await expect(manager.getByRole('button', { name: 'Close selected (1)', exact: true })).toBeVisible()
  await expect(manager.getByRole('button', { name: /^Open selected/ })).toHaveCount(0)
  await expect(page).toHaveURL(vista.origin + '/sessions')
  // Both the title and the whitespace at the far edge toggle the same native checkbox.
  const row = rows.filter({ hasText: 'Open task' })
  const bounds = await row.boundingBox()
  await row.click({ position: { x: bounds!.width - 8, y: bounds!.height / 2 } })
  await expect(selected).toHaveText('0 selected')
  await expect(manager.locator('.session-bulk-actions')).toBeHidden()
  await manager.getByRole('checkbox', { name: 'Select Retained task', exact: true }).check()
  await expect(manager.getByRole('button', { name: 'Open selected (1)', exact: true })).toBeVisible()
  await expect(manager.getByRole('button', { name: /^Close selected/ })).toHaveCount(0)
  expect(redundant).toEqual([])
  await manager.getByRole('radio', { name: 'Open sessions', exact: true }).check()
  await expect(rows).toHaveCount(1)
  await expect(selected).toHaveText('0 selected')
  await expect(manager.locator('.session-bulk-actions')).toBeHidden()
  const openFilter = manager.getByRole('radio', { name: 'Open sessions', exact: true })
  await openFilter.focus()
  await openFilter.press('ArrowLeft')
  await expect(manager.getByRole('radio', { name: 'All sessions', exact: true })).toBeChecked()
  await expect(rows).toHaveCount(2)
  await manager.getByRole('radio', { name: 'All sessions', exact: true }).press('ArrowRight')
  await expect(openFilter).toBeChecked()
  await expect(rows).toHaveCount(1)
  await manager.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(manager.getByRole('checkbox')).toHaveCount(0)
  await expect(rows.first().getByRole('button', { name: 'Open task', exact: true })).toBeVisible()
  await vista.api(`/sessions/${open.id}/close`, { method: 'POST' })
  await expect(rows).toHaveCount(0)
  await expect(manager.locator('.session-filter-count')).toHaveText(['2', '0', '2'])
})

test('manager titles save inline on blur and Enter while drafts survive remote reordering', async ({ page, vista }) => {
  const item = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Original title' }) })
  const other = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Another task' }) })
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const row = manager.locator(`[data-session-id="${item.id}"]`)
  const changes: object[] = []
  page.on('request', request => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/sessions/${item.id}`) changes.push(request.postDataJSON())
  })
  await sessionManagerAction(page, row, 'Rename')
  const input = row.getByRole('textbox', { name: 'Session title', exact: true })
  await expect(input).toBeFocused()
  await input.fill('Draft kept across updates')
  await vista.api(`/sessions/${other.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: true }) })
  await vista.api(`/sessions/${item.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Remote title' }) })
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Draft kept across updates')
  await manager.locator('h2').click()
  await expect(row.locator('.session-name')).toHaveText('Draft kept across updates')
  await sessionManagerAction(page, row, 'Rename')
  await input.fill('Saved with Enter')
  await input.press('Enter')
  await expect(row.locator('.session-name')).toHaveText('Saved with Enter')
  await sessionManagerAction(page, row, 'Rename')
  await input.fill('Discard this draft')
  await input.press('Escape')
  await expect(row.locator('.session-name')).toHaveText('Saved with Enter')
  await expect(manager).toBeVisible()
  expect(changes).toEqual([{ title: 'Draft kept across updates' }, { title: 'Saved with Enter' }])
  await sessionManagerAction(page, row, 'Delete')
  const confirmation = page.getByRole('dialog', { name: 'Delete session?', exact: true })
  await expect(confirmation).toContainText('Saved with Enter')
  expect((await vista.api('/sessions')).some((session: { id: string }) => session.id === item.id)).toBe(true)
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(confirmation).toBeHidden()
  await expect(manager).toBeVisible()
  const longTitle = 'W'.repeat(200)
  await vista.api(`/sessions/${item.id}`, { method: 'PATCH', body: JSON.stringify({ title: longTitle }) })
  await expect(row.locator('.session-name')).toHaveText(longTitle)
  await sessionManagerAction(page, row, 'Delete')
  await expect(confirmation).toContainText(longTitle)
  expect(await confirmation.evaluate(element => element.scrollWidth - element.clientWidth), 'An unbroken title must wrap inside the confirmation').toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(confirmation).toBeHidden()
  await expect(manager).toBeVisible()
})

test('fixed manager controls and pagination leave a scrollable list on desktop and phones', { tag: '@smoke' }, async ({ page, vista }, info) => {
  test.setTimeout(60_000)
  const titles = ['Compare gaming phones', 'Plan a weekend trip', 'Fix project tests', 'Organize research notes', 'Prepare interview questions', 'Review a monthly budget', 'Translate a letter', 'Summarize an article', 'Choose a birthday gift', 'Sort downloaded documents', 'Create a workout plan', 'Outline a presentation']
  for (const [index, title] of titles.entries()) {
    const item = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title }) })
    if (index % 3 !== 0) await vista.api(`/sessions/${item.id}/close`, { method: 'POST' })
    if (index === 0) await vista.api(`/sessions/${item.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: true }) })
  }
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const list = manager.locator('.session-manager-content')
  const toolbar = manager.locator('.session-manager-toolbar')
  const pager = manager.locator('.list-pagination')
  await expect(manager.locator('.managed-session')).toHaveCount(10)
  await manager.evaluate(async element => {
    await Promise.allSettled(element.closest('.ui-modal-container')!.getAnimations().map(animation => animation.finished))
  })
  const toolbarBefore = await toolbar.boundingBox()
  const pagerBefore = await pager.boundingBox()
  await list.evaluate(element => { element.scrollTop = element.scrollHeight })
  expect(await toolbar.boundingBox()).toEqual(toolbarBefore)
  expect(await pager.boundingBox()).toEqual(pagerBefore)
  await selectSessions(manager)
  await manager.getByRole('checkbox', { name: 'Select all shown', exact: true }).check()
  const footer = manager.locator('.session-bulk-actions')
  for (const control of [toolbar, pager, footer]) await expect(control).toBeInViewport()
  const layout = await manager.evaluate(element => {
    const list = element.querySelector('.session-manager-content')!
    return { width: element.clientWidth, scrollWidth: element.scrollWidth, height: list.clientHeight,
      listScrolls: list.scrollHeight > list.clientHeight, pageWidth: document.documentElement.scrollWidth, viewport: innerWidth }
  })
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1)
  expect(layout.pageWidth).toBeLessThanOrEqual(layout.viewport + 1)
  expect(layout.height).toBeGreaterThan(50)
  expect(layout.listScrolls).toBe(true)
  for (const button of await footer.getByRole('button').all()) await expect(button).toBeInViewport()
  await page.screenshot({ path: info.outputPath('session-manager-selection.png'), animations: 'disabled' })
  await manager.getByRole('button', { name: 'Done', exact: true }).click()
  await list.evaluate(element => { element.scrollTop = 0 })
  await page.screenshot({ path: info.outputPath('session-manager-default.png'), animations: 'disabled' })
  await page.context().addCookies([{ name: 'vista-language', value: 'zh-CN', url: vista.origin }])
  await page.reload()
  await expect(manager.getByRole('radio', { name: '全部会话', exact: true })).toBeChecked()
  await expect(manager.locator('.managed-session')).toHaveCount(10)
  await page.screenshot({ path: info.outputPath('session-manager-zh-CN.png'), animations: 'disabled' })
  await page.context().addCookies([{ name: 'vista-language', value: 'de', url: vista.origin }])
  await page.addInitScript(() => localStorage.setItem('vista-appearance', 'dark'))
  await page.reload()
  await expect(manager.getByRole('radio', { name: 'Alle Sitzungen', exact: true })).toBeChecked()
  await expect(manager.locator('.managed-session')).toHaveCount(10)
  await manager.getByRole('button', { name: 'Auswählen', exact: true }).click()
  await manager.getByRole('checkbox', { name: 'Alle sichtbaren auswählen', exact: true }).check()
  expect(await manager.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  for (const button of await footer.getByRole('button').all()) await expect(button).toBeInViewport()
  await page.screenshot({ path: info.outputPath('session-manager-dark-de.png'), animations: 'disabled' })
})

async function openLargeManager(page: Page, vista: VistaFixture) {
  // As in session-sidebar, seed inert rows in the fixture DB, not 125 Workers.
  const db = new DatabaseSync(join(vista.stateDirectory, 'vista.db'))
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    const insert = db.prepare('INSERT INTO sessions(id,title,is_open,created_at) VALUES (?,?,?,?)')
    for (let i = 0; i < 125; i++) {
      insert.run(randomUUID(), `Archive ${i} ${'W'.repeat(80)}`, i < 6 ? 1 : 0, new Date(Date.UTC(2025, 0, 1) - i * 1000).toISOString())
    }
    db.exec('COMMIT')
  } finally { db.close() }
  await page.context().addCookies([{ name: 'vista-language', value: 'zh-CN', url: vista.origin }])
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  await expect(manager.locator('.session-filter-count')).toHaveText(['125', '6', '119'])
  await expect(manager.locator('.managed-session')).toHaveCount(10)
  await manager.evaluate(async element => {
    await Promise.allSettled(element.closest('.ui-modal-container')!.getAnimations().map(animation => animation.finished))
  })
  return manager
}

test('large archive keeps filter labels and page controls intact on first and middle pages', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  const manager = await openLargeManager(page, vista)
  const pager = manager.locator('.list-pagination')
  const initial = page.viewportSize()!
  const portrait = initial.width < initial.height
  const sizes = portrait ? [{ width: 360, height: 740 }, { width: 320, height: 568 }, initial] : [initial]
  await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled()
  for (const current of [1, 7]) {
    if (current === 7) {
      await pager.getByRole('button', { name: '第 3 页' }).click()
      for (let i = 3; i < 7; i++) {
        await expect(pager.getByRole('button', { name: `第 ${i} 页` })).toHaveAttribute('aria-current', 'page')
        await pager.getByRole('button', { name: '下一页' }).click()
      }
    }
    await expect(pager.getByRole('status')).toHaveText(current === 1 ? '第 1–10 条，共 125 条' : '第 61–70 条，共 125 条')
    await expect(pager.getByRole('button', { name: `第 ${current} 页` })).toHaveAttribute('aria-current', 'page')
    await expect(pager.getByRole('button', { name: '第 13 页' })).toBeEnabled()
    for (const size of sizes) {
      await page.setViewportSize(size)
      const layout = await manager.evaluate(element => {
        const rect = (selector: string) => element.querySelector(selector)!.getBoundingClientRect()
        const buttons = [...element.querySelectorAll('.ui-pagination button')].map(button => button.getBoundingClientRect())
        const labels = [...element.querySelectorAll('.session-filter-label')]
        const search = rect('.session-manager-search')
        return {
          actionsBesideSearch: rect('.session-manager-actions').left >= search.right && rect('.session-manager-actions').top < search.bottom,
          split: labels.filter(label => label.clientHeight > parseFloat(getComputedStyle(label).lineHeight) + 1).map(label => label.textContent),
          overflow: element.scrollWidth - element.clientWidth,
          pagerHeight: rect('.list-pagination').height,
          rows: new Set(buttons.map(button => button.top)).size,
          pageBottom: buttons[0]!.bottom,
          minButton: Math.min(...buttons.map(button => Math.min(button.width, button.height))),
          stats: rect('.list-pagination [role=status]').toJSON(), size: rect('.list-page-size').toJSON(),
        }
      })
      expect(layout.split, `${size.width}px: filter words and counts stay together`).toEqual([])
      expect(layout.overflow).toBeLessThanOrEqual(1)
      expect(layout.rows).toBe(1)
      expect(layout.pagerHeight).toBeLessThanOrEqual(90)
      expect(layout.actionsBesideSearch).toBe(true)
      expect(layout.minButton).toBeGreaterThanOrEqual(isMobile ? 36 : 32)
      if (portrait) {
        expect(layout.size.top).toBeGreaterThanOrEqual(layout.pageBottom)
        expect(layout.stats.top).toBeGreaterThanOrEqual(layout.size.top)
        expect(layout.stats.bottom).toBeLessThanOrEqual(layout.size.bottom)
      }
    }
    if (isMobile) expect(await pager.locator('.ui-pagination-item').count()).toBeLessThanOrEqual(4)
    else await expect(pager.locator('.ui-pagination-item')).toHaveCount(current === 1 ? 6 : 5)
  }
  await pager.getByRole('combobox', { name: '每页条数' }).click()
  await page.getByRole('option', { name: '20', exact: true }).click()
  await expect(pager.getByRole('status')).toHaveText('第 1–20 条，共 125 条')
})

test('large archive mixed selection leaves usable rows above the keyboard and in landscape', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const portrait = page.viewportSize()!.width < page.viewportSize()!.height
  await page.context().addCookies([{ name: 'vista-debug-mode', value: 'true', url: vista.origin }])
  const manager = await openLargeManager(page, vista)
  const list = manager.locator('.session-manager-content')
  await manager.getByRole('button', { name: '排序', exact: true }).tap()
  await expect(page.getByRole('menuitemradio', { name: '创建时间：由新到旧' })).toBeChecked()
  await page.keyboard.press('Escape')
  await manager.getByRole('button', { name: '多选', exact: true }).tap()
  await manager.getByRole('checkbox', { name: '全选当前列表' }).check()
  await expect(manager.getByRole('button', { name: '批量打开 (4)' })).toBeVisible()
  await expect(manager.getByRole('button', { name: '批量关闭 (6)' })).toBeVisible()
  const checkSelection = async (height: number) => {
    if (page.viewportSize()!.width <= 830) await expect(manager).toHaveCSS('height', `${height}px`)
    else await expect.poll(() => manager.evaluate(element => element.clientHeight)).toBeGreaterThanOrEqual(height - 16)
    await expect(manager.locator('.session-manager-workers')).toBeInViewport({ ratio: 1 })
    await expect(manager.locator('.session-bulk-actions')).toBeInViewport({ ratio: 1 })
    await expect(manager.locator('.list-pagination')).toBeInViewport({ ratio: 1 })
    expect(await manager.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1)
    expect(await manager.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    expect(await list.evaluate(element => element.clientHeight)).toBeGreaterThanOrEqual(height < 350 ? 80 : 100)
    await list.evaluate(element => { element.scrollTop = element.scrollHeight })
    const last = list.locator('.managed-session').last()
    await last.tap()
    await expect(last.getByRole('checkbox')).not.toBeChecked()
    await last.tap()
    await expect(last.getByRole('checkbox')).toBeChecked()
  }
  const sizes = portrait ? [[320, 568], [360, 740], [390, 450], [390, 844]] : [[568, 320], [667, 375], [844, 390]]
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height })
    await expect(manager.locator(width > 830 ? '.ui-modal-close' : '.ui-modal-back')).toBeVisible()
    await expect(page.locator('.ui-modal-mask:visible')).toHaveCount(width > 830 ? 1 : 0)
    await checkSelection(height)
  }
  if (portrait) {
    await manager.getByRole('textbox', { name: '搜索会话' }).focus()
    // Software keyboards can shrink and pan only the visual viewport.
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      Object.defineProperties(viewport, { height: { value: 450 }, offsetTop: { value: 20 } })
      viewport.dispatchEvent(new Event('resize'))
    })
    await checkSelection(450)
    expect((await manager.boundingBox())!.y).toBe(20)
  }
})
