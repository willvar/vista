import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { selectSessions, sessionManagerAction } from './session-manager-actions'

async function chooseSize(page: Page, pager: Locator, size: number) {
  await pager.getByRole('combobox', { name: 'Per page', exact: true }).click()
  await page.locator('.ui-select-dropdown:visible .ui-select-item-option-content').filter({ hasText: new RegExp(`^${size}$`) }).click()
}

async function holdManagerPage(page: Page, matches: (params: URLSearchParams) => boolean, failure?: string) {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(url => url.pathname === '/api/sessions' && url.searchParams.get('pageSize') === '10' && matches(url.searchParams),
    async route => {
      await held
      if (failure) await route.fulfill({ status: 503, body: failure })
      else await route.continue()
    }, { times: 1 })
  return release
}

test('session management pages archived summaries, searches all records and limits bulk selection to the current page', async ({ page, vista }, info) => {
  test.setTimeout(60_000)
  for (let i = 0; i < 21; i++) {
    const item = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: `Archive ${String(i).padStart(2, '0')}` }) })
    await vista.api(`/sessions/${item.id}/close`, { method: 'POST' })
  }
  // Creation timestamps have second precision; IDs break ties. Use the
  // authoritative order instead of assuming insertion order within a second.
  const ordered = (await vista.api('/sessions?page=1&pageSize=100&open=false')).items
  const oldestID = ordered.at(-1).id
  const penultimateID = ordered.at(-2).id
  await vista.api(`/sessions/${oldestID}`, { method: 'PATCH', body: JSON.stringify({ title: 'Oldest searchable archive' }) })
  const pages: URL[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.pathname === '/api/sessions' && url.searchParams.has('page')) pages.push(url)
  })
  await page.goto(vista.origin + '/')
  await expect(page.locator('.sender-card textarea')).toBeVisible()
  expect(pages.map(url => url.search)).toEqual(['?page=1&pageSize=20&open=true'])
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const rows = manager.locator('.managed-session')
  const pager = manager.locator('.list-pagination')
  const range = pager.getByRole('status')
  await expect(rows).toHaveCount(10)
  await expect(range).toHaveText('1–10 of 21')
  await expect(pager.getByRole('combobox', { name: 'Per page' })).toBeInViewport()
  await selectSessions(manager)
  await manager.getByRole('checkbox', { name: 'Select all shown', exact: true }).check()
  await expect(manager.locator('.session-selection-toolbar [role="status"]')).toHaveText('10 selected')
  await pager.locator('.ui-pagination-item-2').click()
  await expect(range).toHaveText('11–20 of 21')
  await expect(manager.locator('.session-selection-toolbar [role="status"]')).toHaveText('0 selected')
  await chooseSize(page, pager, 20)
  await expect(rows).toHaveCount(20)
  await expect(range).toHaveText('1–20 of 21')
  await chooseSize(page, pager, 100)
  await expect(rows).toHaveCount(21)
  await expect(range).toHaveText('1–21 of 21')
  await chooseSize(page, pager, 10)
  await expect(rows).toHaveCount(10)
  const search = manager.getByRole('textbox', { name: 'Search sessions', exact: true })
  await search.fill('Oldest searchable')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('Oldest searchable archive')
  await expect(range).toHaveText('1–1 of 1')
  await manager.getByRole('radio', { name: 'Open sessions', exact: true }).check()
  await expect(rows).toHaveCount(0)
  await expect(pager).toBeHidden()
  await manager.getByRole('radio', { name: 'Closed sessions', exact: true }).check()
  await expect(rows).toHaveCount(1)
  await search.fill('')
  await expect(rows).toHaveCount(10)
  await pager.locator('.ui-pagination-item-3').click()
  await expect(rows).toHaveCount(1)
  await expect(range).toHaveText('21–21 of 21')
  await manager.getByRole('checkbox', { name: 'Select all shown', exact: true }).check()
  await manager.getByRole('button', { name: 'Delete selected', exact: true }).click()
  const confirmation = page.getByRole('dialog').filter({ hasText: 'Delete 1 selected sessions and their history?' })
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(range).toHaveText('11–20 of 20')
  await expect(rows).toHaveCount(10)
  await expect(manager.locator('.session-selection-toolbar [role="status"]')).toHaveText('0 selected')
  await manager.getByRole('button', { name: 'Done', exact: true }).click()
  await vista.api(`/sessions/${penultimateID}`, { method: 'PATCH', body: JSON.stringify({ title: 'Updated from another client' }) })
  const updated = rows.filter({ hasText: 'Updated from another client' })
  await expect(updated).toHaveCount(1)
  await sessionManagerAction(page, updated, 'Rename')
  const editor = manager.getByRole('textbox', { name: 'Session title', exact: true })
  await editor.fill('Unsaved title draft')
  const content = manager.locator('.session-manager-content')
  const releaseRefresh = await holdManagerPage(page, params => params.get('page') === '2' && params.get('open') === 'false')
  try {
    await vista.api(`/sessions/${penultimateID}`, { method: 'PATCH', body: JSON.stringify({ title: 'Title changed during editing' }) })
    await expect(content).toHaveAttribute('aria-busy', 'true')
    await expect(range).toHaveText('11–20 of 20')
    await expect(pager.getByRole('combobox', { name: 'Per page', exact: true })).toBeDisabled()
  } finally { releaseRefresh() }
  await expect(content).toHaveAttribute('aria-busy', 'false')
  await expect(editor).toHaveValue('Unsaved title draft')
  await editor.press('Escape')
  await expect(rows.filter({ hasText: 'Title changed during editing' })).toHaveCount(1)
  await page.screenshot({ path: info.outputPath('session-pagination.png'), animations: 'disabled' })
  expect(pages.every(url => Number(url.searchParams.get('pageSize')) <= 100)).toBe(true)
  expect(pages.some(url => url.searchParams.get('search') === 'Oldest searchable')).toBe(true)
  const close = manager.getByRole('button', { name: 'Close session manager', exact: true })
  if (await close.isVisible()) await close.click()
  else await manager.getByRole('button', { name: 'Back to conversation', exact: true }).click()
  await expect(manager).toBeHidden()
  const settled = pages.length
  await vista.api(`/sessions/${penultimateID}`, { method: 'PATCH', body: JSON.stringify({ title: 'Changed after closing manager' }) })
  await page.waitForTimeout(300)
  expect(pages).toHaveLength(settled)
})

test('session management hides stale pagination while a query loads or fails', { tag: '@responsive' }, async ({ page, vista }) => {
  for (const title of [...Array.from({ length: 11 }, (_, i) => `Matching archive ${String(i).padStart(2, '0')}`), 'Unrelated archive']) {
    const item = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title }) })
    await vista.api(`/sessions/${item.id}/close`, { method: 'POST' })
  }
  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const search = manager.getByRole('textbox', { name: 'Search sessions', exact: true })
  const loading = manager.getByText('Loading conversations…', { exact: true })
  const error = manager.getByRole('alert')
  const empty = manager.locator('.session-manager-empty')
  const rows = manager.locator('.managed-session')
  const pager = manager.locator('.list-pagination')
  const range = pager.getByRole('status')
  await expect(range).toHaveText('1–10 of 12')

  const expectPendingQuery = async () => {
    await expect(loading).toBeVisible()
    await expect(pager, 'An unresolved query must not show the previous page controls').toHaveCount(0)
    await expect(rows).toHaveCount(0)
    await expect(empty).toHaveCount(0)
  }
  const term = 'Matching archive'
  const releaseSearch = await holdManagerPage(page, params => params.get('search') === term, 'Controlled session search failure')
  try {
    await search.fill(term)
    await expectPendingQuery()
  } finally { releaseSearch() }
  await expect(error).toContainText('Controlled session search failure')
  await expect(pager).toHaveCount(0)
  await expect(empty).toHaveCount(0)
  await expect(loading).toHaveCount(0)

  // Clearing the failed search returns to the already loaded unfiltered page.
  await search.fill('')
  await expect(range).toHaveText('1–10 of 12')
  await expect(error).toHaveCount(0)
  await search.fill(term)
  await expect(range).toHaveText('1–10 of 11')

  const releaseSort = await holdManagerPage(page, params => params.get('sort') === 'title-asc')
  try {
    await manager.getByRole('button', { name: 'Sort sessions', exact: true }).click()
    await page.getByRole('menuitemradio', { name: 'Title: A–Z', exact: true }).click()
    await expectPendingQuery()
  } finally { releaseSort() }
  await expect(range).toHaveText('1–10 of 11')
  await pager.locator('.ui-pagination-item-2').click()
  await expect(range).toHaveText('11–11 of 11')
  await expect(rows).toHaveText([/Matching archive 10/])

  const releaseFilter = await holdManagerPage(page, params => params.get('open') === 'true')
  try {
    await manager.getByRole('radio', { name: 'Open sessions', exact: true }).check()
    await expectPendingQuery()
  } finally { releaseFilter() }
  await expect(empty).toHaveText('No sessions match this search.')
  await expect(error).toHaveCount(0)
  await expect(pager).toHaveCount(0)
})

test('session management finds an archived message through the existing search box', async ({ page, vista }) => {
  const archive = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Archived conversation' }) })
  await vista.api(`/sessions/${archive.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'ArchiveProbeUnique' }) })
  await expect.poll(async () => (await vista.api(`/sessions/${archive.id}/checkpoint`)).session.latestRunStatus).toBe('succeeded')
  await vista.api(`/sessions/${archive.id}/close`, { method: 'POST' })
  await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Unrelated conversation' }) })
  const modelCalls = vista.modelUserAgents.length

  await page.goto(vista.origin + '/sessions')
  const manager = page.locator('.session-manager-page')
  const rows = manager.locator('.managed-session')
  await expect(rows).toHaveCount(2)
  await manager.getByRole('textbox', { name: 'Search sessions', exact: true }).fill('archiveprobeunique')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('Archived conversation')
  await expect(rows).not.toContainText('ArchiveProbeUnique')
  const found = await vista.api('/sessions?page=1&open=false&search=archiveprobeunique')
  expect(found.items.map((item: { id: string }) => item.id)).toEqual([archive.id])
  expect(found.items[0].open).toBe(false)
  expect(vista.modelUserAgents).toHaveLength(modelCalls)

  const other = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Other workspace' }) })
  const isolated = await page.request.get(`${vista.origin}/workspaces/${other.id}/api/sessions?page=1&search=archiveprobeunique`)
  expect(isolated.ok()).toBe(true)
  expect(await isolated.json()).toMatchObject({ total: 0, items: [] })
})
