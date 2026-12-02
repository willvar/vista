import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'
import type { Message } from '@vista/client'

test.use({ replyWithPrompt:true })

test('Profiles isolate setup and two active conversations across tabs', { tag: '@responsive' }, async ({ page, vista }, info) => {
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
  const trigger = navigation.getByRole('button', { name: 'Profiles', exact: true })
  await expect(trigger).toHaveText('Default Profile')
  const manageBox = (await navigation.locator('.manage-sessions-link').boundingBox())!
  const profileBox = (await trigger.boundingBox())!
  const settingsBox = (await navigation.getByRole('button', { name: 'Settings', exact: true }).boundingBox())!
  expect(manageBox.y + manageBox.height).toBeLessThanOrEqual(profileBox.y + 1)
  expect(profileBox.x + profileBox.width).toBeLessThanOrEqual(settingsBox.x + 1)
  expect(Math.abs(profileBox.y - settingsBox.y)).toBeLessThan(1)
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Profiles', exact: true })
  await expect(picker.locator('.profile-current')).toContainText('Default Profile')
  // The positioner parks the panel above the viewport until it measures the trigger.
  const viewportHeight = page.viewportSize()!.height
  await expect.poll(async () => {
    const box = await picker.boundingBox()
    return box !== null && box.y >= -1 && box.y + box.height <= viewportHeight + 1
  }, { message: 'Profile switcher fits after positioning' }).toBe(true)
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await trigger.click()
  await picker.getByRole('button', { name: 'New Profile', exact: true }).click()
  const name = picker.getByRole('textbox', { name: 'Profile name' })
  await expect(name).toBeFocused()
  await name.fill('Research')
  await picker.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect(picker.locator('.profile-current')).toContainText('Default Profile')
  await expect(picker.getByRole('button', { name: /^(Archive|Restore|Manage profiles)$/ })).toHaveCount(0)
  const link = picker.getByRole('link', { name: 'Research', exact: true })
  const prefix = (await link.getAttribute('href'))!.replace(/\/$/, '')
  expect(prefix).toMatch(/^\/profiles\/[0-9a-f-]+$/)
  const research = picker.locator('.profile-choice').filter({ has: page.getByRole('link', { name: 'Research', exact: true }) })
  await expect(research.getByRole('button', { name: 'Rename', exact: true })).toBeFocused()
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
    expect((await page.request.patch(`${vista.origin}/api/profiles/${id}`, {data:{archived:true}})).status()).toBe(400)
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
  await call('',`/profiles/${id}`,{name:'Writing'},'PATCH')
  const researchHistory: Message[] = await call(prefix, `/sessions/${other.id}/messages`)
  const saved = researchHistory.find(message => message.role === 'assistant' && message.content.includes('Answer from Research'))
  expect(saved).toBeDefined()
  await second.reload()
  await scrollToConversationEntry(second, `article[data-reply-sequence="${saved!.sequence}"]`, saved!.sequence)
  await expect(second.locator('article.assistant').filter({ hasText: 'Answer from Research' })).toHaveCount(1)
  await expect(page).toHaveURL(vista.origin + `/sessions/${session.id}` + (info.project.name === 'desktop' ? '' : '?layer=sessions-drawer:'))
  await trigger.click()
  await page.locator('html').evaluate(el => { el.dataset.profileDocument = 'original' })
  await picker.getByRole('link', { name: 'Writing', exact: true }).click()
  await expect(page).toHaveURL(vista.origin + prefix + '/')
  await expect(page.locator('html')).toHaveAttribute('data-profile-document', 'original')
})


test('Profile controls stay reachable on short screens and long names have room', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const post = (path: string, data: object) => vista.api(path, { method: 'POST', body: JSON.stringify(data) })
  const longName = 'Research and long-term planning workspace'
  const current = await post('/profiles', { name: longName })
  for (let index = 1; index <= 8; index++) await post('/profiles', { name: `Workspace ${index}` })
  const base = `/profiles/${current.id}`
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
  const trigger = sidebar.getByRole('button', { name: 'Profiles', exact: true })
  await expect(trigger.locator('.profile-name')).toHaveText(longName)
  await expect(sidebar.locator('.session-card')).toHaveCount(5)
  await expect(trigger).toBeInViewport({ ratio: 1 })
  await expect(sidebar.getByRole('button', { name: 'Settings', exact: true })).toBeInViewport({ ratio: 1 })
  expect((await trigger.locator('.profile-name').boundingBox())!.width).toBeGreaterThanOrEqual(90)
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
  const picker = page.getByRole('dialog', { name: 'Profiles', exact: true })
  await expect(picker.locator('.profile-current')).toContainText(longName)
  await expect.poll(async () => {
    const [popup, anchor] = await Promise.all([picker.boundingBox(), trigger.boundingBox()])
    return !!popup && !!anchor && popup.y >= 0 && popup.y + popup.height <= anchor.y - 2
  }, { message: 'The picker stays above its trigger without covering it' }).toBe(true)
  await expect(picker.getByRole('button', { name: 'New Profile', exact: true })).toBeInViewport({ ratio: 1 })
  const choices = picker.locator('.profile-choices')
  const rows = choices.locator('.profile-choice')
  await expect(rows).toHaveCount(10)
  const smallestGap = await rows.evaluateAll(items => Math.min(...items.slice(1).map((item, i) =>
    item.getBoundingClientRect().top - items[i]!.getBoundingClientRect().bottom)))
  expect(smallestGap, 'Adjacent Profile rows have visible spacing').toBeGreaterThanOrEqual(4)
  const last = choices.getByRole('link', { name: 'Workspace 8', exact: true })
  await expect(last).toBeVisible()
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport({ ratio: 1 })
  await expect(picker.locator('.profile-picker-header')).toBeInViewport({ ratio: 1 })
  await expect(picker.getByRole('button', { name: 'New Profile', exact: true })).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden()
})


test('Profile rename stays in its row and retains the input on failure', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const user = await vista.api('/profiles', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
  for (let n = 0; n < 6; n++) await vista.api('/profiles', { method: 'POST', body: JSON.stringify({ name: `Workspace ${n + 1}` }) })
  await page.goto(vista.origin + '/')
  if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
  const trigger = page.locator('.sidebar-navigation').getByRole('button', { name: 'Profiles', exact: true })
  await trigger.click()
  const picker = page.getByRole('dialog', { name: 'Profiles', exact: true })
  const row = picker.locator(`.profile-choice[data-profile-id="${user.id}"]`)
  const rename = row.getByRole('button', { name: 'Rename', exact: true })
  let writes = 0
  await page.route(`**/api/profiles/${user.id}`, async route => {
    if (route.request().method() !== 'PATCH') return route.continue()
    if (++writes === 1) return route.fulfill({ status: 500, body: 'synthetic save failure' })
    return route.continue()
  })
  await rename.click()
  const input = row.getByRole('textbox', { name: 'Profile name' })
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Research')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await expect.poll(() => input.evaluate((element: HTMLInputElement) => element.selectionEnd! - element.selectionStart!)).toBe('Research'.length)
  await input.fill('Discard this edit')
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
  await expect(picker).toBeVisible()
  await expect(rename).toBeFocused()
  expect(writes).toBe(0)
  await rename.click()
  await input.fill('Edited profile name')
  await input.press('Enter')
  await expect(row.getByRole('alert')).toHaveText('Could not save the name. Your input is still here.')
  await expect(input).toHaveValue('Edited profile name')
  // An outside click keeps the desktop editor open. On mobile it closes the
  // containing drawer; reopening the same popover must restore the draft.
  await page.mouse.click(page.viewportSize()!.width - 2, 2)
  if (info.project.name !== 'desktop') {
    await expect(picker).toBeHidden()
    await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
    await trigger.click()
  }
  await expect(input).toHaveValue('Edited profile name')
  expect(writes).toBe(1)
  await row.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(row.getByRole('link', { name: 'Edited profile name', exact: true })).toBeVisible()
  await expect(rename).toBeFocused()
  expect(writes).toBe(2)
  await expect(page).toHaveURL(vista.origin + '/' + (info.project.name === 'desktop' ? '' : '?layer=sessions-drawer:'))
  await expect(picker.locator('[aria-current="true"]')).toContainText('Default Profile')
})

test.describe('Chinese user wording', () => {
  test.use({ locale: 'zh-CN' })
  test('the Chinese user switcher is one popover', { tag: '@responsive' }, async ({ page, vista }, info) => {
    await page.goto(vista.origin + '/')
    if (info.project.name !== 'desktop') await page.locator('.mobile-sessions-trigger').click()
    await page.locator('.sidebar-navigation').getByRole('button', { name: '用户', exact: true }).click()
    const picker = page.getByRole('dialog', { name: '用户', exact: true })
    await expect(picker.getByText('当前用户', { exact: true })).toBeVisible()
    await expect(picker).toContainText('不同用户分别保存会话、模型连接和设置。')
    await expect(picker).not.toContainText('无需重新登录')
    await picker.getByRole('button', { name: '新建用户', exact: true }).click()
    const input = picker.getByRole('textbox', { name: '用户名称' })
    await expect(input).toBeFocused()
    await input.fill('日常写作')
    await input.dispatchEvent('compositionstart')
    await input.press('Enter')
    await expect(input).toHaveValue('日常写作')
    await input.dispatchEvent('compositionend')
    await picker.getByRole('button', { name: '创建', exact: true }).click()
    await expect(picker.getByRole('link', { name: '日常写作', exact: true })).toBeVisible()
    await expect(picker.locator('[aria-current="true"]')).toContainText('默认用户')
    await expect(page.getByRole('dialog')).toHaveCount(1)
  })
})


test('Same tab Profile switching retains the document, draft, and running work', { tag: '@responsive' }, async ({ page, vista }, info) => {
  const post = (path: string, body: object) => vista.api(path, { method: 'POST', body: JSON.stringify(body) })
  const session = await post('/sessions', { title: 'Running in default Profile' })
  const research = await post('/profiles', { name: 'Research' })
  const path = `/profiles/${research.id}`
  const response = await page.request.post(`${vista.origin}${path}/api/sessions`, { data: { title: 'Only in Research' } })
  expect(response.ok()).toBe(true)
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await page.locator('html').evaluate(el => { el.dataset.profileDocument = 'original' })
  let documents = 0
  page.on('request', request => { if (request.resourceType() === 'document') documents++ })
  const release = vista.pauseModelReplies(true)
  try {
    await post(`/sessions/${session.id}/messages`, { content: 'Continue working while profiles switch' })
    await expect.poll(async () => (await vista.api('/status')).sessions.running).toBe(1)
    const draft = page.locator('.sender-card textarea')
    await draft.fill('Unsent draft for the default user')
    if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Profiles', exact: true }).click()
    await page.getByRole('dialog', { name: 'Profiles', exact: true }).getByRole('link', { name: 'Research', exact: true }).click()
    await expect(page).toHaveURL(`${vista.origin}${path}/`)
    await expect(page.locator('html')).toHaveAttribute('data-profile-document', 'original')
    const sidebar = page.locator('#sessions-panel')
    await expect(sidebar.locator('.session-name')).toHaveText(['Only in Research'])
    expect((await vista.api('/status')).sessions.running).toBe(1)
    expect((await vista.api(`/drafts/${session.id}`)).text).toBe('Unsent draft for the default user')

    // A named in-app route must keep the same Profile prefix, too.
    await page.locator('.sender-setup').click()
    await expect(page).toHaveURL(`${vista.origin}${path}/settings/models`)
    await page.goBack()
    await expect(page).toHaveURL(`${vista.origin}${path}/`)
    await expect(sidebar.locator('.session-name')).toHaveText(['Only in Research'])
    await page.goBack()
    await expect(page).toHaveURL(`${vista.origin}/sessions/${session.id}`)
    await expect(sidebar.locator('.session-name')).toHaveText(['Running in default Profile'])
    await expect(draft).toHaveValue('Unsent draft for the default user')
    await page.goForward()
    await expect(page).toHaveURL(`${vista.origin}${path}/`)
    await expect(sidebar.locator('.session-name')).toHaveText(['Only in Research'])
    expect(documents).toBe(0)
  } finally { release() }
})


test('Profile loading does not shift the workspace', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  const profile = await vista.api('/profiles', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
  const address = `${vista.origin}/profiles/${profile.id}`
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
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Profiles', exact: true }).click()
    await page.getByRole('dialog', { name: 'Profiles', exact: true }).getByRole('link', { name: 'Research', exact: true }).click()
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


test('Early return from a Profile aborts its loading preferences and keeps the original draft', async ({ page, vista }) => {
  const research = await vista.api('/profiles', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
  const prefix = `/profiles/${research.id}`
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
  const input = 'The unsaved text belongs to the default Profile'
  await sender.fill(input)
  const loading = page.waitForRequest(preferences)
  try {
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Profiles', exact: true }).click()
    await page.getByRole('dialog', { name: 'Profiles', exact: true }).getByRole('link', { name: 'Research', exact: true }).click()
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

test.describe('Profile attachment drafts', () => {
  test.use({ imageModel: true })
  test('A Profile switch does not discard an attachment that failed to upload', async ({ page, vista }) => {
    const research = await vista.api('/profiles', { method: 'POST', body: JSON.stringify({ name: 'Research' }) })
    const route = /\/api\/drafts\/home\/attachments\?/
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
    await page.locator('.sidebar-navigation').getByRole('button', { name: 'Profiles', exact: true }).click()
    const link = page.getByRole('dialog', { name: 'Profiles', exact: true }).getByRole('link', { name: 'Research', exact: true })
    await link.click()
    await expect(page.locator('.app-shell > .error')).toHaveText('Could not save the draft. Your changes are still in this tab.')
    await expect(page).toHaveURL(vista.origin + '/')
    await expect(attachment).toHaveCount(1)
    await expect(sender.locator('textarea')).toHaveValue(text)
    await page.unroute(route)
    await link.click()
    await expect(page).toHaveURL(`${vista.origin}/profiles/${research.id}/`)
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
