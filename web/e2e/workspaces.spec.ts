import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'
import type { Message } from '@vista/client'

test.use({ replyWithPrompt:true })

test('Workspaces isolate setup and two active conversations across tabs', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const call = async (base: string, path: string, body?: object, method = body ? 'POST' : 'GET') => {
    const response = await page.request.fetch(vista.origin + base + '/api' + path, { method, data: body })
    if (!response.ok()) throw Error(`${method} ${path}: ${response.status()} ${await response.text()}`)
    const text = await response.text()
    return text ? JSON.parse(text) : null
  }
  const session = await call('', '/sessions', { title: 'Original history' })
  await page.goto(vista.origin + `/sessions/${session.id}`)
  if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
  const navigation = page.locator('.sidebar-navigation')
  const trigger = navigation.getByRole('button', { name: 'Workspaces', exact: true })
  await expect(trigger).toHaveText('Default workspace')
  const manageBox = (await navigation.locator('.manage-sessions-link').boundingBox())!
  const profileBox = (await trigger.boundingBox())!
  const settingsBox = (await navigation.getByRole('button', { name: 'Settings', exact: true }).boundingBox())!
  expect(manageBox.y + manageBox.height).toBeLessThanOrEqual(profileBox.y + 1)
  expect(profileBox.x + profileBox.width).toBeLessThanOrEqual(settingsBox.x + 1)
  expect(Math.abs(profileBox.y - settingsBox.y)).toBeLessThan(1)
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Workspaces', exact: true })
  await expect(picker.locator('.workspace-current')).toContainText('Default workspace')
  // The positioner parks the panel above the viewport until it measures the trigger.
  const viewportHeight = page.viewportSize()!.height
  await expect.poll(async () => {
    const box = await picker.boundingBox()
    return box !== null && box.y >= -1 && box.y + box.height <= viewportHeight + 1
  }, { message: 'workspace switcher fits after positioning' }).toBe(true)
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await trigger.click()
  await picker.getByRole('button', { name: 'Manage workspaces', exact: true }).click()
  const manager = page.getByRole('dialog', { name: 'Manage workspaces', exact: true })
  await expect(picker).toBeHidden()
  await manager.getByRole('button', { name: 'New workspace', exact: true }).click()
  const form = page.getByRole('dialog', { name: 'New workspace', exact: true })
  const name = form.getByRole('textbox', { name: 'Workspace name' })
  await expect(name).toBeFocused()
  await name.fill('Research')
  await form.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(manager.getByRole('link', { name: 'Research', exact: true }).locator('[data-workspace-icon]')).toHaveAttribute('data-workspace-icon', '')
  await expect(manager.locator('[aria-current="true"]')).toContainText('Default workspace')
  await page.keyboard.press('Escape')
  await expect(manager).toBeHidden()
  await trigger.click()
  await expect(picker.locator('.workspace-current')).toContainText('Default workspace')
  const link = picker.getByRole('link', { name: 'Research', exact: true })
  const prefix = (await link.getAttribute('href'))!.replace(/\/$/, '')
  expect(prefix).toMatch(/^\/workspaces\/[0-9a-f-]+$/)
  const research = picker.locator('.workspace-choice').filter({ has: page.getByRole('link', { name: 'Research', exact: true }) })
  const [second] = await Promise.all([
    page.waitForEvent('popup'), research.getByRole('link', { name: 'Open in new tab', exact: true }).click(),
  ])
  await expect(second).toHaveURL(vista.origin + prefix + '/')
  expect(await call(prefix,'/sessions')).toEqual([])
  expect((await call(prefix,'/models')).models).toEqual([])
  await call(prefix,'/provider-config',{name:'Research model',provider:'openai-chat',providerId:'custom',baseUrl:vista.modelEndpoint,credentialMode:'bearer',apiKey:'test-key',ids:[vista.modelId]})
  await call('', '/agent-settings', {automaticTitles:false}, 'PUT')
  await call(prefix, '/agent-settings', {automaticTitles:false}, 'PUT')
  const other = await call(prefix,'/sessions',{title:'Research history'})
  await second.goto(vista.origin + prefix + `/sessions/${other.id}`)
  const release = vista.pauseModelReplies(true)
  const id = prefix.split('/').at(-1)
  try {
    await Promise.all([call('',`/sessions/${session.id}/messages`,{content:'Answer from default'}),call(prefix,`/sessions/${other.id}/messages`,{content:'Answer from Research'})])
    await expect.poll(async () => [(await call('', '/status')).sessions.running,(await call(prefix, '/status')).sessions.running]).toEqual([1,1])
    expect((await page.request.patch(`${vista.origin}/api/workspaces/${id}`, {data:{archived:true}})).status()).toBe(400)
    expect((await call(prefix, '/status')).sessions.running).toBe(1)
    expect((await page.request.get(`${vista.origin}${prefix}/api/sessions/${session.id}/checkpoint`)).status()).toBe(404)
    expect((await page.request.get(`${vista.origin}/api/sessions/${other.id}/checkpoint`)).status()).toBe(404)
  } finally { release() }
  await expect(second.locator('article.assistant').filter({ hasText: 'Answer from Research' })).toHaveCount(1)
  await expect.poll(async () => (await call(prefix,'/status')).sessions.running).toBe(0)
  await expect.poll(async () => (await call('','/status')).sessions.running).toBe(0)
  const config = await call('', '/memory-config')
  await call('', '/memory-config', { ...config, concurrentRuns: 1 }, 'PUT')
  expect((await call(prefix, '/memory-config')).concurrentRuns).toBe(1)
  const releaseLast = vista.pauseModelReplies(true)
  try {
    const results = await Promise.all([['', session.id], [prefix, other.id]].map(([address, sessionID]) => page.request.post(
      `${vista.origin}${address}/api/sessions/${sessionID}/messages`, { data: { content: 'Compete for the last execution slot' } },
    )))
    expect(results.map(response => response.status()).sort()).toEqual([202,503])
    expect(await results.find(response => response.status() === 503)!.text()).toContain('concurrent execution limit reached')
  } finally { releaseLast() }
  await expect.poll(async () => (await call('', '/status')).sessions.running + (await call(prefix, '/status')).sessions.running).toBe(0)
  await call('',`/workspaces/${id}`,{name:'Writing'},'PATCH')
  const researchHistory: Message[] = await call(prefix, `/sessions/${other.id}/messages`)
  const saved = researchHistory.find(message => message.role === 'assistant' && message.content.includes('Answer from Research'))
  expect(saved).toBeDefined()
  await second.reload()
  await scrollToConversationEntry(second, `article[data-reply-sequence="${saved!.sequence}"]`, saved!.sequence)
  await expect(second.locator('article.assistant').filter({ hasText: 'Answer from Research' })).toHaveCount(1)
  await expect(page).toHaveURL(vista.origin + `/sessions/${session.id}` + (info.project.name === 'desktop' ? '' : '?layer=sessions-drawer:'))
  // The popup tab does not necessarily close the original tab's switcher.
  await page.bringToFront()
  if (await trigger.getAttribute('aria-expanded') === 'false') await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await page.locator('html').evaluate(el => { el.dataset.workspaceDocument = 'original' })
  await picker.getByRole('link', { name: 'Writing', exact: true }).click()
  await expect(page).toHaveURL(vista.origin + prefix + '/')
  await expect(page.locator('html')).toHaveAttribute('data-workspace-document', 'original')
})


test('workspace controls stay reachable on short screens and long names have room', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const post = (path: string, data: object) => vista.api(path, { method: 'POST', body: JSON.stringify(data) })
  const longName = 'Research and long-term planning workspace'
  const current = await post('/workspaces', { name: longName })
  for (let index = 1; index <= 8; index++) await post('/workspaces', { name: `Workspace ${index}` })
  const base = `/workspaces/${current.id}`
  if (info.project.name === 'desktop') {
    await page.context().addCookies([{ url: vista.origin, name: 'vista-sidebar-width', value: '220' }])
  }
  // The old short-height override let these rows push the footer below the viewport.
  for (let index = 1; index <= 5; index++) {
    const response = await page.request.post(`${vista.origin}${base}/api/sessions`, { data: { title: `Fixture conversation ${index}` } })
    expect(response.ok()).toBe(true)
  }
  await page.goto(vista.origin + base + '/')
  if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
  const sidebar = page.locator('#sessions-panel')
  const trigger = sidebar.getByRole('button', { name: 'Workspaces', exact: true })
  await expect(trigger.locator('.workspace-name')).toHaveText(longName)
  await expect(sidebar.locator('.session-card')).toHaveCount(5)
  await expect(trigger).toBeInViewport({ ratio: 1 })
  await expect(sidebar.getByRole('button', { name: 'Settings', exact: true })).toBeInViewport({ ratio: 1 })
  expect((await trigger.locator('.workspace-name').boundingBox())!.width).toBeGreaterThanOrEqual(90)
  if (info.project.name === 'mobile-landscape') {
    const list = sidebar.locator('ul').first()
    const before = (await trigger.boundingBox())!.y
    expect(await list.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true)
    await list.hover()
    await page.mouse.wheel(0, 400)
    await expect.poll(() => list.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
    expect((await trigger.boundingBox())!.y).toBeCloseTo(before, 0)
  }
  if (info.project.name === 'desktop') await trigger.click()
  else await trigger.tap()
  const picker = page.getByRole('dialog', { name: 'Workspaces', exact: true })
  await expect(picker.locator('.workspace-current')).toContainText(longName)
  await expect.poll(async () => {
    const [popup, anchor] = await Promise.all([picker.boundingBox(), trigger.boundingBox()])
    return !!popup && !!anchor && popup.y >= 0 && popup.y + popup.height <= anchor.y - 2
  }, { message: 'The picker stays above its trigger without covering it' }).toBe(true)
  const manage = picker.getByRole('button', { name: 'Manage workspaces', exact: true })
  await expect(manage).toBeInViewport({ ratio: 1 })
  expect(await manage.evaluate(el => {
    const footer = el.parentElement!
    const style = getComputedStyle(footer)
    return Math.abs(el.getBoundingClientRect().width - (footer.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight))) < 2
  })).toBe(true)
  const choices = picker.locator('.workspace-choices')
  const rows = choices.locator('.workspace-choice')
  await expect(rows).toHaveCount(10)
  const smallestGap = await rows.evaluateAll(items => Math.min(...items.slice(1).map((item, i) =>
    item.getBoundingClientRect().top - items[i]!.getBoundingClientRect().bottom)))
  expect(smallestGap, 'Adjacent workspace rows have visible spacing').toBeGreaterThanOrEqual(4)
  const last = choices.getByRole('link', { name: 'Workspace 8', exact: true })
  await expect(last).toBeVisible()
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport({ ratio: 1 })
  await expect(picker.locator('.workspace-picker-header')).toBeInViewport({ ratio: 1 })
  await expect(picker.getByRole('button', { name: 'Manage workspaces', exact: true })).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden()

  await trigger.click()
  await picker.getByRole('button', { name: 'Manage workspaces', exact: true }).click()
  const manager = page.getByRole('dialog', { name: 'Manage workspaces', exact: true })
  const add = manager.locator('header').getByRole('button', { name: 'New workspace', exact: true })
  const entries = manager.locator('.workspace-catalog > li')
  await expect(entries).toHaveCount(10)
  await expect(entries.filter({ hasText: longName })).toContainText('Current workspace')
  await expect(add).toBeEnabled()
  await expect(add).toHaveText('')
  await expect(add.locator('svg')).toHaveClass(/tabler-icon-plus/)
  const close = manager.locator('header').getByRole('button', { name: 'Close', exact: true })
  const mobile = page.viewportSize()!.width <= 830
  await expect(close.locator('svg')).toHaveClass(mobile ? /tabler-icon-arrow-left/ : /tabler-icon-x/)
  const closeBounds = (await close.boundingBox())!, addBounds = (await add.boundingBox())!
  expect(mobile ? closeBounds.x < addBounds.x : closeBounds.x > addBounds.x).toBe(true)
  const body = manager.locator('.ui-modal-body')
  expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  const lastEntry = entries.last().getByRole('button', { name: 'Edit Workspace 8', exact: true })
  await lastEntry.scrollIntoViewIfNeeded()
  await expect(lastEntry).toBeInViewport({ ratio: 1 })
  await expect(manager.getByRole('heading', { name: 'Manage workspaces', exact: true })).toBeInViewport({ ratio: 1 })
  await expect(add).toBeInViewport({ ratio: 1 })
})


test('Editing a workspace saves its name and icon together and keeps the draft on failure', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const entry = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Research', icon: 'flask' }) })
  await page.goto(vista.origin + '/')
  if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
  const trigger = page.locator('.sidebar-navigation').getByRole('button', { name: 'Workspaces', exact: true })
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Workspaces', exact: true })
  await picker.getByRole('button', { name: 'Manage workspaces', exact: true }).click()
  const manager = page.getByRole('dialog', { name: 'Manage workspaces', exact: true })
  const edit = manager.getByRole('button', { name: 'Edit Research', exact: true })
  await expect(edit.locator('svg')).toHaveClass(/tabler-icon-pencil-search/)
  const writes: { name?: string; icon?: string }[] = []
  await page.route(`**/api/workspaces/${entry.id}`, async route => {
    if (route.request().method() !== 'PATCH') return route.continue()
    writes.push(route.request().postDataJSON())
    if (writes.length === 1) return route.fulfill({ status: 500, body: 'synthetic save failure' })
    return route.continue()
  })
  await edit.click()
  const dialog = page.getByRole('dialog', { name: 'Edit workspace', exact: true })
  const input = dialog.getByRole('textbox', { name: 'Workspace name' })
  const robot = dialog.getByRole('radio', { name: 'Robot', exact: true })
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Research')
  await expect(dialog.getByRole('status')).toHaveText('Technology and research · 2/3')
  await expect(dialog.getByRole('radio', { name: 'Flask', exact: true })).toBeChecked()
  await expect(dialog.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect.poll(() => input.evaluate((element: HTMLInputElement) => element.selectionEnd! - element.selectionStart!)).toBe('Research'.length)
  await input.fill('Discard this edit')
  await robot.check()
  await page.keyboard.press('Escape')
  await expect(manager).toBeVisible()
  await expect(edit).toBeFocused()
  expect(writes).toHaveLength(0)
  await edit.click()
  await expect(dialog.getByRole('radio', { name: 'Flask', exact: true })).toBeChecked()
  await input.fill('Edited workspace name')
  await robot.check()
  await input.press('Enter')
  await expect(dialog.getByRole('alert')).toHaveText('Could not save the workspace. Your changes are still here.')
  await expect(input).toHaveValue('Edited workspace name')
  await expect(robot).toBeChecked()
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(manager.getByRole('link', { name: 'Edited workspace name', exact: true }).locator('[data-workspace-icon]')).toHaveAttribute('data-workspace-icon', 'robot')
  await expect(manager.getByRole('button', { name: 'Edit Edited workspace name', exact: true })).toBeFocused()
  expect(writes).toEqual([{ name: 'Edited workspace name', icon: 'robot' }, { name: 'Edited workspace name', icon: 'robot' }])
  await page.goBack()
  await expect(manager).toBeHidden()
  await expect(page).toHaveURL(vista.origin + '/' + (info.project.name === 'desktop' ? '' : '?layer=sessions-drawer:'))
})

test('A legacy workspace file link opens the preview with canonical workspace scope', async ({ page, vista }) => {
  const workspace = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Files' }) })
  const scope = `/workspaces/${workspace.id}`
  const created = await page.request.post(`${vista.origin}${scope}/api/sessions`, { data: { title: 'Scoped file preview' } })
  expect(created.ok()).toBe(true)
  const { id } = await created.json()
  const hash = 'c'.repeat(64)
  const content = 'Preview bytes used only by this workspace.'
  const expectedPath = `${scope}/api/sessions/${id}/resources/${hash}`
  const reads: { path: string; metadata: boolean }[] = []
  await page.route(url => url.pathname.endsWith(`/api/sessions/${id}/resources/${hash}`), async route => {
    const url = new URL(route.request().url())
    const metadata = url.searchParams.has('metadata')
    reads.push({ path: url.pathname, metadata })
    if (metadata) return route.fulfill({ json: { hash, name: 'Scoped note.txt', bytes: content.length, mediaType: 'text/plain' } })
    await route.fulfill({ contentType: 'text/plain', body: content })
  })
  const query = new URLSearchParams({ layer: `file-preview:resource/${hash}` })
  await page.goto(`${vista.origin}/profiles/${workspace.id}/sessions/${id}?${query}`)
  await expect(page).toHaveURL(url => url.pathname === `${scope}/sessions/${id}` && url.searchParams.get('layer') === `file-preview:resource/${hash}`)
  const preview = page.getByRole('dialog', { name: 'Scoped note.txt', exact: true })
  await expect(preview).toContainText(content)
  expect(reads).toEqual([{ path: expectedPath, metadata: true }, { path: expectedPath, metadata: false }])
  await preview.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(preview).toBeHidden()
  await expect(page).toHaveURL(`${vista.origin}${scope}/sessions/${id}`)
})

test('Workspace icons can be canceled, saved and restored across browser reloads', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const setup = async () => {
    if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
    return page.locator('.sidebar-navigation').getByRole('button', { name: 'Workspaces', exact: true })
  }
  const trigger = await setup()
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Workspaces', exact: true })
  await picker.getByRole('button', { name: 'Manage workspaces', exact: true }).click()
  const manager = page.getByRole('dialog', { name: 'Manage workspaces', exact: true })
  const edit = manager.getByRole('button', { name: 'Edit Default workspace', exact: true })
  const editor = page.getByRole('dialog', { name: 'Edit workspace', exact: true })
  const select = async () => {
    await edit.click()
    await expect(editor.getByRole('radio')).toHaveCount(28)
  }
  const currentIcon = manager.locator('[aria-current="true"] [data-workspace-icon]')
  await select()
  const defaultIcon = editor.getByRole('radio', { name: 'Default', exact: true })
  const homeIcon = editor.getByRole('radio', { name: 'Home', exact: true })
  await expect(defaultIcon).toBeChecked()
  await expect(editor.getByRole('textbox', { name: 'Workspace name' })).toBeFocused()
  await expect(editor.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  await defaultIcon.press('ArrowRight')
  await expect(homeIcon).toBeChecked()
  const previous = editor.getByRole('button', { name: 'Previous page', exact: true })
  const next = editor.getByRole('button', { name: 'Next page', exact: true })
  const cells = editor.locator('.workspace-icon-choices > *')
  const assertReservedCells = async () => {
    await expect(cells).toHaveCount(30)
    await expect(cells.nth(28)).toHaveAccessibleName('Previous page')
    await expect(cells.nth(29)).toHaveAccessibleName('Next page')
    const correctlyPlaced = await cells.evaluateAll(items => {
      const tile = items[27]!.getBoundingClientRect()
      const left = items[28]!.getBoundingClientRect()
      const right = items[29]!.getBoundingClientRect()
      const columns = getComputedStyle(items[29]!.parentElement!).gridTemplateColumns.split(' ').length
      const centerX = (r: DOMRect) => r.left + r.width / 2
      const centerY = (r: DOMRect) => r.top + r.height / 2
      const round = (el: Element, r: DOMRect) => r.width >= 24 && Math.abs(r.width - r.height) <= 1 && getComputedStyle(el).borderTopLeftRadius === '50%'
      return Math.abs(centerY(tile) - centerY(left)) <= 1 && Math.abs(centerY(left) - centerY(right)) <= 1
        && Math.abs(centerX(left) - centerX(items[columns - 2]!.getBoundingClientRect())) <= 1
        && Math.abs(centerX(right) - centerX(items[columns - 1]!.getBoundingClientRect())) <= 1
        && round(items[28]!, left) && round(items[29]!, right)
    })
    expect(correctlyPlaced).toBe(true)
  }
  await expect(previous).toBeDisabled()
  await expect(next).toBeEnabled()
  await assertReservedCells()
  await next.click()
  await expect(editor.getByRole('status')).toHaveText('Technology and research · 2/3')
  await expect(editor.getByRole('status')).toHaveClass('visually-hidden')
  await expect(previous).toBeEnabled()
  await expect(next).toBeEnabled()
  await expect(editor.getByRole('radio', { name: 'Code', exact: true })).toBeFocused()
  await expect(editor.getByText('Selected: Home', { exact: true })).toHaveCount(0)
  await assertReservedCells()
  await next.click()
  await expect(editor.getByRole('status')).toHaveText('Creative and interests · 3/3')
  await expect(previous).toBeEnabled()
  await expect(next).toBeDisabled()
  await assertReservedCells()
  await previous.click()
  await previous.click()
  await expect(homeIcon).toBeChecked()
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(currentIcon).toHaveAttribute('data-workspace-icon', '')
  await select()
  await homeIcon.check()
  await editor.getByRole('button', { name: 'Save changes' }).click()
  await expect(currentIcon).toHaveAttribute('data-workspace-icon', 'home')
  await expect(edit).toBeFocused()
  await expect.poll(() => vista.api('/workspaces/default')).toMatchObject({ name: '', icon: 'home' })
  await page.goto(vista.origin + '/')
  const refreshed = await setup()
  await expect(refreshed.locator('[data-workspace-icon]')).toHaveAttribute('data-workspace-icon', 'home')
  await refreshed.click()
  await expect(picker.locator('[aria-current="true"] [data-workspace-icon]')).toHaveAttribute('data-workspace-icon', 'home')
  await picker.getByRole('button', { name: 'Manage workspaces', exact: true }).click()
  await select()
  await expect(homeIcon).toBeChecked()
  await defaultIcon.check()
  await editor.getByRole('button', { name: 'Save changes' }).click()
  await expect(currentIcon).toHaveAttribute('data-workspace-icon', '')
})

test('A committed icon change updates an open switcher through shared state without rereading the list', async ({ page, vista }) => {
  const entry = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
  let listReads = 0
  page.on('request', request => { if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/workspaces') listReads++ })
  const subscribed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/events/subscriptions'
    && response.ok() && response.request().method() === 'PUT' && (response.request().postDataJSON().topics as string[]).includes('workspaces'))
  await page.getByRole('button', { name: 'Workspaces', exact: true }).click()
  await subscribed
  const icon = page.getByRole('link', { name: 'Research', exact: true }).locator('[data-workspace-icon]')
  await expect(icon).toHaveAttribute('data-workspace-icon', '')
  expect(listReads).toBe(1)
  await vista.api(`/workspaces/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ icon: 'flask' }) })
  await expect(icon).toHaveAttribute('data-workspace-icon', 'flask')
  expect(listReads).toBe(1)
})

test('Deleting a workspace requires confirmation and its open tab recovers to the default', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const origin = vista.origin
  const entry = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Disposable workspace' }) })
  const other = await page.context().newPage()
  const destination = `${origin}/workspaces/${entry.id}/`
  const ready = other.waitForResponse(response => response.url().endsWith(`/workspaces/${entry.id}/api/events?${new URLSearchParams({ sessions: 'paged' })}`) && response.ok())
  await other.goto(destination)
  await ready
  // Manage the space in the foreground tab while the scoped tab stays open.
  await page.bringToFront()
  await page.goto(origin + '/')
  if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
  await page.getByRole('button', { name: 'Workspaces', exact: true }).click()
  await page.getByRole('button', { name: 'Manage workspaces', exact: true }).click()
  const manager = page.getByRole('dialog', { name: 'Manage workspaces', exact: true })
  const editor = page.getByRole('dialog', { name: 'Edit workspace', exact: true })
  const remove = editor.getByRole('button', { name: 'Delete workspace', exact: true })
  await manager.getByRole('button', { name: 'Edit Default workspace', exact: true }).click()
  await expect(editor).toBeVisible()
  await expect(remove).toHaveCount(0)
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
  const edit = manager.getByRole('button', { name: 'Edit Disposable workspace', exact: true })
  const confirmation = page.getByRole('dialog', { name: 'Delete workspace?', exact: true })
  await edit.click()
  const nameInput = editor.getByRole('textbox', { name: 'Workspace name' })
  const homeIcon = editor.getByRole('radio', { name: 'Home', exact: true })
  await nameInput.fill('Unsaved testing name')
  await homeIcon.check()
  const save = editor.getByRole('button', { name: 'Save changes', exact: true })
  await expect(remove).toBeInViewport({ ratio: 1 })
  await expect(save).toBeInViewport({ ratio: 1 })
  expect((await remove.boundingBox())!.x).toBeLessThan((await save.boundingBox())!.x)
  await remove.click()
  await expect(confirmation).toContainText('Disposable workspace')
  await expect(confirmation).toContainText('This can’t be undone.')
  await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(nameInput).toHaveValue('Unsaved testing name')
  await expect(homeIcon).toBeChecked()
  await expect(remove).toBeFocused()
  expect(await vista.api(`/workspaces/${entry.id}`)).toMatchObject({ name: 'Disposable workspace' })
  await remove.click()
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.locator('.ui-result-toast:visible')).toHaveText('Workspace deleted')
  await expect(manager.getByRole('button', { name: 'New workspace', exact: true })).toBeVisible()
  await expect(manager.getByRole('link', { name: 'Disposable workspace', exact: true })).toHaveCount(0)
  await expect(other).toHaveURL(origin + '/')
  const bookmark = await other.goto(`${origin}/profiles/${entry.id}/`)
  expect(bookmark?.ok()).toBe(true)
  await expect(other).toHaveURL(origin + '/')
})

test.describe('Chinese workspace wording', () => {
  test.use({ locale: 'zh-CN' })
  test('the switcher and manager keep their separate roles in Chinese', { tag: '@responsive' }, async ({ page, vista }, info) => {
    await page.goto(vista.origin + '/')
    if (info.project.name !== 'desktop') await page.locator('.mobile-sessions-trigger').click()
    await page.locator('.sidebar-navigation').getByRole('button', { name: '空间', exact: true }).click()
    const picker = page.getByRole('dialog', { name: '空间', exact: true })
    await expect(picker.getByText('当前空间', { exact: true })).toBeVisible()
    await expect(picker).toContainText('各空间分别保存会话、模型连接和设置。')
    await picker.getByRole('button', { name: '管理空间', exact: true }).click()
    const manager = page.getByRole('dialog', { name: '管理空间', exact: true })
    await manager.getByRole('button', { name: '新建空间', exact: true }).click()
    const editor = page.getByRole('dialog', { name: '新建空间', exact: true })
    const input = editor.getByRole('textbox', { name: '空间名称' })
    await input.fill('日常写作')
    await input.dispatchEvent('compositionstart')
    await input.press('Enter')
    await expect(input).toHaveValue('日常写作')
    await input.dispatchEvent('compositionend')
    await expect(editor.getByRole('radio')).toHaveCount(28)
    await expect(editor.getByRole('radio', { name: '默认', exact: true })).toBeChecked()
    const next = editor.getByRole('button', { name: '下一页', exact: true })
    await next.click()
    await expect(editor.getByRole('status')).toHaveText('技术与研究 · 2/3')
    await next.click()
    await expect(next).toBeDisabled()
    const lastIcon = editor.getByRole('radio', { name: '咖啡', exact: true })
    await lastIcon.scrollIntoViewIfNeeded()
    await lastIcon.check()
    const create = editor.getByRole('button', { name: '创建', exact: true })
    await expect(create).toBeInViewport({ ratio: 1 })
    await expect(editor.getByRole('button', { name: '取消', exact: true })).toBeInViewport({ ratio: 1 })
    await create.click()
    const saved = manager.getByRole('link', { name: '日常写作', exact: true }).locator('[data-workspace-icon]')
    await expect(saved).toHaveAttribute('data-workspace-icon', 'coffee')
    await expect(manager.locator('[aria-current="true"]')).toContainText('默认空间')
    await manager.getByRole('button', { name: '编辑「日常写作」', exact: true }).click()
    const edit = page.getByRole('dialog', { name: '编辑空间', exact: true })
    await expect(edit.getByRole('textbox', { name: '空间名称' })).toHaveValue('日常写作')
    await expect(edit.getByRole('status')).toHaveText('创作与兴趣 · 3/3')
    await expect(edit.getByRole('radio', { name: '咖啡', exact: true })).toBeChecked()
    await expect(page.getByRole('dialog')).toHaveCount(1)
  })
})

test('Same tab workspace switching retains the document, draft, and running work', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const post = (path: string, body: object) => vista.api(path, { method: 'POST', body: JSON.stringify(body) })
  const session = await post('/sessions', { title: 'Running in default workspace' })
  const research = await post('/workspaces', { name: 'Research' })
  const path = `/workspaces/${research.id}`
  const response = await page.request.post(`${vista.origin}${path}/api/sessions`, { data: { title: 'Only in Research' } })
  expect(response.ok()).toBe(true)
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await page.locator('html').evaluate(el => { el.dataset.workspaceDocument = 'original' })
  let documents = 0
  page.on('request', request => { if (request.resourceType() === 'document') documents++ })
  const release = vista.pauseModelReplies(true)
  try {
    await post(`/sessions/${session.id}/messages`, { content: 'Continue working while profiles switch' })
    await expect.poll(async () => (await vista.api('/status')).sessions.running).toBe(1)
    const draft = page.locator('.sender-card textarea')
    await draft.fill('Unsent draft for the default user')
    if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Workspaces', exact: true }).click()
    await page.getByRole('dialog', { name: 'Workspaces', exact: true }).getByRole('link', { name: 'Research', exact: true }).click()
    await expect(page).toHaveURL(`${vista.origin}${path}/`)
    await expect(page.locator('html')).toHaveAttribute('data-workspace-document', 'original')
    const sidebar = page.locator('#sessions-panel')
    await expect(sidebar.locator('.session-name')).toHaveText(['Only in Research'])
    expect((await vista.api('/status')).sessions.running).toBe(1)
    expect((await vista.api(`/drafts/${session.id}`)).text).toBe('Unsent draft for the default user')

    // A named in-app route must keep the same workspace prefix, too.
    await page.locator('.sender-setup').click()
    await expect(page).toHaveURL(`${vista.origin}${path}/settings/models`)
    await page.goBack()
    await expect(page).toHaveURL(`${vista.origin}${path}/`)
    await expect(sidebar.locator('.session-name')).toHaveText(['Only in Research'])
    await page.goBack()
    await expect(page).toHaveURL(`${vista.origin}/sessions/${session.id}`)
    await expect(sidebar.locator('.session-name')).toHaveText(['Running in default workspace'])
    await expect(draft).toHaveValue('Unsent draft for the default user')
    await page.goForward()
    await expect(page).toHaveURL(`${vista.origin}${path}/`)
    await expect(sidebar.locator('.session-name')).toHaveText(['Only in Research'])
    expect(documents).toBe(0)
  } finally { release() }
})


test('the Vista mark follows work in a different workspace and respects reduced motion @desktop-only', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Activity in default workspace' }) })
  const other = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Vista activity view' }) })
  let releaseArt!: () => void
  const art = new Promise<void>(resolve => { releaseArt = resolve })
  const requestedArt = page.waitForRequest(r => /\/assets\/activity-[^/]+\.svg$/.test(r.url()))
  await page.route(/\/assets\/activity-[^/]+\.svg$/, async route => { await art; await route.continue() })
  await page.goto(`${vista.origin}/workspaces/${other.id}/`, { waitUntil: 'domcontentloaded' })
  const logo = page.locator('.brand-home .vista-mark')
  const animated = logo.locator('.vista-mark-activity')
  await expect(page.locator('.state-sync-loading')).toHaveCount(0)
  await expect(logo.locator('.vista-mark-light, .vista-mark-dark').filter({ visible: true })).toBeVisible()
  await requestedArt // Discovered on navigation, not on the first busy-state update.
  const release = vista.pauseModelReplies(true)
  try {
    await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Work in the other workspace' }) })
    await expect(animated).toHaveCount(1)
    const poster = logo.locator('.vista-mark-light, .vista-mark-dark').filter({ visible: true })
    await expect(poster).toBeVisible()
    expect(await poster.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
    expect(await animated.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(0)
    releaseArt()
    await expect(animated).toBeVisible()
    await expect(poster).toHaveCount(0)
    await expect.poll(() => animated.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(16)
    const asset = await page.request.get(await animated.evaluate(image => (image as HTMLImageElement).currentSrc))
    expect(asset.ok()).toBeTruthy()
    const svg = await asset.text()
    expect(svg).toContain('dur="3.36s" repeatCount="indefinite"')
    const reports: string[] = []
    await page.route('**/__vista_desktop_locale/**', async route => {
      const working = new URL(route.request().url()).searchParams.get('working')
      if (working !== null) reports.push(working)
      await route.fulfill({ status: 204 })
    })
    await page.evaluate(() => {
      Reflect.set(window, '_wails', { flags: { vistaDesktopLocaleOrigin: location.origin } })
      document.documentElement.setAttribute('data-vista-quiet-titlebar', 'activity')
      window.dispatchEvent(new Event('vista:quiet-titlebar-ready'))
    })
    await expect.poll(() => reports.at(-1)).toBe('1')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(animated).toHaveCount(0)
    await expect.poll(() => reports.at(-1)).toBe('0')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expect(animated).toHaveCount(1)
    await expect.poll(() => reports.at(-1)).toBe('1')
    release()
    await expect(animated).toHaveCount(0)
    await expect.poll(() => reports.at(-1)).toBe('0')
  } finally { releaseArt(); release() }
})


test('workspace loading does not shift the workspace', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  const profile = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
  const address = `${vista.origin}/workspaces/${profile.id}`
  const layout = page.locator('.workspace-splitter')
  const loading = page.locator('.state-sync-loading')
  await expect(layout).toBeVisible()
  await expect(loading).toHaveCount(0)
  const before = await layout.boundingBox()
  await page.clock.install()

  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(`${address}/api/preferences`, async route => {
    await held
    await route.continue()
  })
  try {
    if (isMobile) await page.getByRole('button', { name: 'Open sessions', exact: true }).tap()
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Workspaces', exact: true }).click()
    await page.getByRole('dialog', { name: 'Workspaces', exact: true }).getByRole('link', { name: 'Research', exact: true }).click()
    await expect(page).toHaveURL(`${address}/`)
    await expect(loading).toBeVisible()
    await expect(loading).toHaveText('Loading…')
    expect(await layout.boundingBox(), 'Loading must not move or shrink the workspace').toEqual(before)
    await page.clock.fastForward(5_100)
    await expect(loading).toHaveText('Loading is taking longer than usual. Still waiting for Vista…')
    expect(await layout.boundingBox(), 'Slow loading must not move or shrink the workspace').toEqual(before)
    await expect(loading).toHaveCSS('pointer-events', 'none')
  } finally { release() }
  await expect(loading).toHaveCount(0)
  expect(await layout.boundingBox(), 'Finishing loading must not move or shrink the workspace').toEqual(before)
})


test('Early return from a workspace aborts its loading preferences and keeps the original draft', async ({ page, vista }) => {
  const research = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
  const prefix = `/workspaces/${research.id}`
  const preferences = `${vista.origin}${prefix}/api/preferences`
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(preferences, async route => {
    const response = await route.fetch()
    await held
    await route.fulfill({ response }).catch(() => { /* Request cancelled by the workspace. */ })
  })
  await page.route(`${vista.origin}/api/drafts/home`, route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, body: 'Draft save unavailable' }) : route.continue())
  await page.goto(vista.origin + '/')
  const sender = page.locator('.sender-card textarea')
  const input = 'The unsaved text belongs to the default workspace'
  await sender.fill(input)
  const loading = page.waitForRequest(preferences)
  try {
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Workspaces', exact: true }).click()
    await page.getByRole('dialog', { name: 'Workspaces', exact: true }).getByRole('link', { name: 'Research', exact: true }).click()
    await expect(page).toHaveURL(`${vista.origin}${prefix}/`)
    const request = await loading
    const aborted = page.waitForEvent('requestfailed', item => item === request)
    await page.goBack()
    await aborted
    await expect(page).toHaveURL(vista.origin + '/')
    await expect(sender).toHaveValue(input)
    expect(await vista.api('/drafts/home')).toMatchObject({ text: '', revision: 0 })
    const draft = await page.request.get(`${vista.origin}${prefix}/api/drafts/home`)
    expect(draft.ok()).toBe(true)
    expect(await draft.json()).toMatchObject({ text: '', revision: 0 })
  } finally { release() }
})

test.describe('workspace attachment drafts', () => {
  test.use({ imageModel: true })
  test('A workspace switch does not discard an attachment that failed to upload', async ({ page, vista }) => {
    const research = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
    const route = /\/api\/drafts\/home\/uploads$/
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQDmj8DwADogH8oe96jAAAAABJRU5ErkJggg==', 'base64')
    await page.route(route, request => request.fulfill({ status: 503, body: 'Attachment upload unavailable' }))
    await page.goto(vista.origin + '/')
    const sender = page.locator('.sender-card')
    const text = 'A draft with its original attachment'
    await sender.locator('textarea').fill(text)
    await sender.locator('input[type=file]').setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: image })
    const attachment = sender.locator('.sender-attachment img')
    await expect(attachment).toHaveCount(1)
    const previewURL = (await attachment.getAttribute('src'))!
    expect(previewURL).toMatch(/^blob:/)
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Workspaces', exact: true }).click()
    const link = page.getByRole('dialog', { name: 'Workspaces', exact: true }).getByRole('link', { name: 'Research', exact: true })
    await link.click()
    await expect(page.locator('.app-shell > .error')).toHaveText('Could not save the draft. Your changes are still in this tab.')
    await expect(page).toHaveURL(vista.origin + '/')
    await expect(attachment).toHaveCount(1)
    await expect(sender.locator('textarea')).toHaveValue(text)
    await page.unroute(route)
    await link.click()
    await expect(page).toHaveURL(`${vista.origin}/workspaces/${research.id}/`)
    expect(await vista.api('/drafts/home')).toMatchObject({ text, images: [{ name: 'fixture.png' }] })
    // The document still exists, but its old attachment preview must not leak.
    expect(await page.evaluate(async url => {
      try { return (await fetch(url)).ok }
      catch { return false }
    }, previewURL)).toBe(false)
    await page.goBack()
    await expect(attachment).toHaveCount(1)
    await expect(sender.locator('textarea')).toHaveValue(text)
  })
})
