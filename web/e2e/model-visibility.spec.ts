import { createServer } from 'node:http'
import { test, expect, type VistaFixture } from './fixtures'
import { closeSettings, openSettingsSection } from './settings-navigation'
import type { ModelCatalog, ModelSettings } from '@vista/client'
import { deferClickFrames } from './deferred-frames'
import { settleLayout } from './layout-ready'

async function inventory(vista: VistaFixture, rows: object[], name = 'Metadata test') {
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: rows }))
  })
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('Missing inventory address')
  try {
    await vista.api('/provider-config', { method: 'POST', body: JSON.stringify({
      provider: 'openai-chat', providerId: 'custom', name,
      baseUrl: `http://127.0.0.1:${address.port}/v1`, credentialMode: 'none',
    }) })
  } catch (error) {
    upstream.closeAllConnections()
    upstream.close()
    throw error
  }
  return () => new Promise<void>(done => { upstream.closeAllConnections(); upstream.close(() => done()) })
}

test('model choices keep connection headings before their models while searching and selecting', async ({ page, vista }, testInfo) => {
  const models = [
    { id: 'private-alpha', name: 'Alpha model', input_modalities: ['text'] },
    { id: 'private-shared', name: 'Shared model', input_modalities: ['text'] },
  ]
  const stopFirst = await inventory(vista, models, 'Connection A')
  const stopSecond = await inventory(vista, models, 'Connection B')
  try {
    await page.goto(vista.origin + '/settings/models')
    const picker = page.locator('.default-model-setting').getByRole('combobox')
    const popup = page.locator('.ui-select-dropdown:visible')
    await picker.click()
    await expect(popup.locator('.ui-select-group-label')).toHaveText(['Connection A', 'Connection B', 'Layout test'])
    await settleLayout(page)
    for (const name of ['Connection A', 'Connection B']) {
      const group = popup.getByRole('group', { name, exact: true })
      await expect(group.getByRole('option')).toHaveText(['Alpha model', 'Shared model'])
      // Sample both edges together; popup repositioning between measurements
      // is not spacing between the heading and its first option.
      const { headingBottom, firstTop } = await group.evaluate(element => ({
        headingBottom: element.querySelector('.ui-select-group-label')!.getBoundingClientRect().bottom,
        firstTop: element.querySelector('[role="option"]')!.getBoundingClientRect().top,
      }))
      expect(headingBottom).toBeLessThanOrEqual(firstTop + 1)
    }
    await page.screenshot({ path: testInfo.outputPath('model-groups.png'), animations: 'disabled' })
    await picker.fill('Connection B')
    await expect(popup.locator('.ui-select-group-label')).toHaveText(['Connection B'])
    await picker.press('Home')
    await picker.press('ArrowDown')
    await picker.press('Enter')
    await expect(page.locator('.default-model-setting .ui-select-selection-item')).toHaveText('Connection B · Shared model')
    await picker.click()
    await picker.fill('no matching model')
    await expect(popup.locator('.ui-select-group-label')).toHaveCount(0)
    await expect(popup.getByRole('option')).toHaveCount(0)
    await expect(popup.locator('.ui-select-empty')).toBeVisible()
  } finally { await stopSecond(); await stopFirst() }
})

test('conversation visibility synchronizes without redundant reads and removes a hidden selected model', { tag: '@responsive' }, async ({ page, vista }) => {
  const stop = await inventory(vista, [
    { id: 'private-bare' },
    { id: 'private-vision', name: 'Private Vision', input_modalities: ['text', 'image'], supported_reasoning_levels: ['low', 'high'] },
  ])
  try {
    await expect.poll(async () => (await vista.api('/models')).models.length).toBe(3)
    await page.goto(vista.origin + '/settings/models')
    const setting = page.locator('[data-generation-purpose="chat"]').getByRole('switch', { name: 'Show unrecognized conversation models', exact: true })
    await expect(setting).not.toBeChecked()
    await expect(page.locator('.configured-provider')).toHaveCount(2)
    const reads: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'GET' && ['/api/models', '/api/model-config', '/api/sessions', '/api/status'].includes(path)) reads.push(path)
    })
    await setting.click()
    await expect(setting).toBeChecked()
    expect(reads).toEqual([])
    await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ showUnrecognizedModels: false }) })
    await expect(setting).not.toBeChecked()
    expect(reads).toEqual([])
    const picker = page.locator('.default-model-setting').getByRole('combobox')
    const popup = page.locator('.ui-select-dropdown:visible')
    await picker.click()
    await expect(popup.getByText('Private Vision', { exact: true })).toBeVisible()
    await expect(popup.getByText('private-bare', { exact: true })).toHaveCount(0)
    await picker.press('Escape')
    await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ showUnrecognizedModels: true }) })
    await expect(setting).toBeChecked()
    await picker.click()
    await popup.getByText('private-bare', { exact: true }).click()
    await expect(page.locator('.default-model-setting')).toContainText('private-bare')
    await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ showUnrecognizedModels: false }) })
    await expect(page.locator('.default-model-setting')).not.toContainText('private-bare')
    await picker.click()
    await expect(popup.getByText('private-bare', { exact: true })).toHaveCount(0)
    await expect(popup.getByText('Private Vision', { exact: true })).toBeVisible()
    await picker.press('Escape')
    await closeSettings(page)
    await expect(page.locator('.composer-model')).toHaveCount(0)
    await expect(page.locator('.sender-setup')).toBeVisible()
  } finally { await stop() }
})

test('large model inventories render a bounded list and retain keyboard and search selection', async ({ page, vista }) => {
  const stop = await inventory(vista, Array.from({ length: 240 }, (_, index) => ({
    id: `private-${String(index).padStart(3, '0')}`, name: `Private model ${String(index).padStart(3, '0')}`,
    input_modalities: ['text'],
  })))
  try {
    await page.goto(vista.origin + '/settings/models')
    const picker = page.locator('.default-model-setting').getByRole('combobox')
    const popup = page.locator('.ui-select-dropdown:visible')
    const release = await deferClickFrames(picker)
    await picker.click()
    await expect(popup).toHaveAttribute('data-virtualized', 'true')
    await expect.poll(() => popup.getByRole('option').count()).toBeGreaterThan(0)
    expect(await popup.getByRole('option').count()).toBeLessThan(40)
    await picker.press('Home')
    await picker.press('ArrowDown')
    const first = popup.getByRole('option', { name: 'Private model 000', exact: true })
    await expect(first).toHaveAttribute('data-highlighted', '')
    // An opening frame must not restore the selected option after these keys.
    await release()
    await settleLayout(page)
    await expect(first).toHaveAttribute('data-highlighted', '')
    await picker.press('End')
    const last = popup.getByRole('option').filter({ hasText: 'Private model 239' })
    await expect(last).toBeVisible()
    await expect(last).toHaveAttribute('data-highlighted', '')
    await expect(popup.getByRole('group', { name: 'Metadata test', exact: true }).getByRole('option').filter({ hasText: 'Private model 239' })).toBeVisible()
    await picker.press('Enter')
    await expect(popup).toBeHidden()
    await expect(page.locator('.default-model-setting')).toContainText('Private model 239')
    await picker.click()
    await picker.fill('private-005')
    await expect(popup.getByRole('option')).toHaveCount(1)
    await expect(popup.locator('.ui-select-group-label')).toHaveText(['Metadata test'])
    await picker.press('ArrowDown')
    await picker.press('Enter')
    await expect(page.locator('.default-model-setting')).toContainText('Private model 005')
  } finally { await stop() }
})

test('deferred opening frames preserve filtered keyboard selection @responsive', async ({ page, vista }) => {
  const stop = await inventory(vista, [
    { id: 'private-old', name: 'Previous model', input_modalities: ['text'] },
    { id: 'private-next', name: 'Next model', input_modalities: ['text'] },
  ])
  try {
    await page.goto(vista.origin + '/settings/models')
    const picker = page.locator('.default-model-setting').getByRole('combobox')
    const popup = page.locator('.ui-select-dropdown:visible')
    await picker.click()
    await popup.getByRole('option', { name: 'Previous model', exact: true }).click()
    await expect(popup).toBeHidden()
    // The confirmed default reaches this view separately from closing the list.
    await expect(page.locator('.default-model-setting .ui-select-selection-item')).toContainText('Previous model')
    const release = await deferClickFrames(picker)
    await picker.click()
    await expect(popup.getByRole('option', { name: 'Previous model', exact: true })).toHaveAttribute('data-highlighted', '')
    await picker.fill('private-next')
    await expect(popup.getByRole('option')).toHaveText(['Next model'])
    await picker.press('ArrowDown')
    await expect(popup.getByRole('option', { name: 'Next model', exact: true })).toHaveAttribute('data-highlighted', '')
    await release()
    await expect(popup.getByRole('option', { name: 'Next model', exact: true })).toHaveAttribute('data-highlighted', '')
    await picker.press('Enter')
    await expect(popup).toBeHidden()
    await expect(page.locator('.default-model-setting')).toContainText('Next model')
  } finally { await stop() }
})

test.describe('unrecognized-only connection', () => {
test.use({ configuredProvider: false })
test('an all-hidden inventory disables selection until enabled in settings', async ({ page, vista }) => {
  const stop = await inventory(vista, [{ id: 'only-unknown' }])
  try {
    await page.goto(vista.origin + '/')
    await expect(page.locator('.composer-model')).toHaveCount(0)
    await expect(page.locator('.sender-setup')).toBeVisible()
    await page.goto(vista.origin + '/settings/models')
    const setting = page.locator('[data-generation-purpose="chat"]').getByRole('switch', { name: 'Show unrecognized conversation models', exact: true })
    await setting.click()
    await expect(setting).toBeChecked()
    await closeSettings(page)
    await expect(page.getByRole('textbox', { name: 'Send a message', exact: true })).toBeEnabled()
    await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ showUnrecognizedModels: false }) })
    await expect(page.locator('.sender-setup')).toBeVisible()
    await page.reload()
    await expect(page.locator('.sender-setup')).toBeVisible()
  } finally { await stop() }
})
})

test('disabling a connection replaces the default, clears session overrides and does not restore them on enable @responsive', async ({ page, vista }) => {
  const stop = await inventory(vista, [
    { id: 'private-a', name: 'Private Alpha', input_modalities: ['text'] },
    { id: 'private-b', name: 'Private Beta', input_modalities: ['text'] },
  ])
  const conversation = await page.context().newPage()
  try {
    const settings = `${vista.origin}/settings/models`
    await page.goto(settings)
    const picker = page.locator('.default-model-setting').getByRole('combobox')
    const options = page.locator('.ui-select-dropdown:visible')
    await picker.click()
    await options.getByRole('option', { name: 'Private Alpha', exact: true }).click()
    await expect(picker).toHaveValue('Metadata test · Private Alpha')

    const { models }: ModelCatalog = await vista.api('/models')
    const fallback = models.find(model => model.name === 'Layout test')!
    const fallbackLabel = `Layout test · ${fallback.modelName || fallback.id}`
    const override = models.find(model => model.id === 'private-b')!
    const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ modelOverrideKey: override.key }) })
    await conversation.goto(`${vista.origin}/sessions/${session.id}`)
    const responseOptions = conversation.getByRole('button', { name: 'Response options', exact: true })
    const indicator = responseOptions.locator('.response-options-override-dot')
    await expect(indicator).toBeVisible()
    await page.bringToFront()

    const writes: { method: string; body: unknown }[] = []
    const previews: string[] = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname === '/api/provider-config/impact') previews.push(url.searchParams.get('key')!)
      if (url.pathname === '/api/provider-config' && ['PATCH', 'DELETE'].includes(request.method())) {
        writes.push({ method: request.method(), body: request.postDataJSON() })
      }
    })
    const config: ModelSettings = await vista.api('/model-config')
    const key = config.models.find(model => model.name === 'Metadata test')!.connectionKey!
    const toggle = page.getByRole('switch', { name: 'Enable Metadata test', exact: true })
    const remaining = page.getByRole('switch', { name: 'Enable Layout test', exact: true })
    const row = page.locator('.configured-provider').filter({ hasText: 'Metadata test' })
    const dialog = page.getByRole('dialog', { name: 'Disable provider connection', exact: true })
    const confirm = dialog.getByRole('button', { name: 'Disable provider connection', exact: true })
    const scroll = () => toggle.evaluate(el => el.closest('.settings-content')!.scrollTop)
    await expect(toggle).toBeChecked()
    await toggle.scrollIntoViewIfNeeded()
    await toggle.focus()
    const at = await scroll()
    await toggle.press('Space')
    await expect(dialog).toBeFocused()
    await expect(dialog.getByText(`The default conversation model will change to ${fallbackLabel}.`, { exact: true })).toBeVisible()
    await expect(dialog.getByText('Any sessions using this connection will follow the default conversation model.', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(toggle).toBeFocused()
    expect(await scroll()).toBe(at)
    await expect(page).toHaveURL(settings)
    await expect(toggle).toBeChecked()
    expect(writes).toEqual([])

    const previewResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/provider-config/impact')
    await toggle.click()
    const impact = await (await previewResponse).json()
    expect(impact.replacement.key).toBe(fallback.key)
    await confirm.click()
    await expect(dialog).toBeHidden()
    await expect(toggle).not.toBeChecked()
    await expect(row.getByText('Disabled', { exact: true })).toHaveCount(0)
    await expect(row).toHaveClass(/settings-card-off/)
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await expect(row.getByRole('button', { name: 'Usage statistics', exact: true })).toBeVisible()
    await expect(remaining).toBeChecked()
    await expect(picker).toHaveValue(fallbackLabel)
    await expect(indicator).toHaveCount(0)
    await expect(conversation.getByRole('textbox', { name: 'Send a message', exact: true })).toBeEnabled()
    expect(writes).toEqual([{ method: 'PATCH', body: { key, disabled: true, revision: impact.settingsRevision, expectedReplacement: fallback.key, expectedClearsDefault: false } }])
    expect((await vista.api('/model-config')).default).toBe(fallback.key)
    expect((await vista.api(`/sessions/${session.id}/checkpoint`)).session.modelOverrideKey || '').toBe('')

    await picker.click()
    await expect(options.locator('.ui-select-group-label')).toHaveText(['Layout test'])
    await picker.press('Escape')

    // Reload both views, then enable without a preview; previous selections stay cleared.
    await Promise.all([page.reload(), conversation.reload()])
    await page.bringToFront()
    await expect(toggle).not.toBeChecked()
    await expect(picker).toHaveValue(fallbackLabel)
    await expect(indicator).toHaveCount(0)
    const previousPreviews = previews.length
    await toggle.click()
    await expect(toggle).toBeChecked()
    await expect(row).not.toHaveClass(/settings-card-off/)
    expect(previews).toHaveLength(previousPreviews)
    expect(writes).toHaveLength(2)
    expect(writes[1]).toEqual({ method: 'PATCH', body: { key, disabled: false, revision: expect.any(String) } })
    await expect(picker).toHaveValue(fallbackLabel)
    await picker.click()
    await expect(options.getByRole('option', { name: 'Private Alpha', exact: true })).toBeVisible()
    await expect(options.getByRole('option', { name: 'Private Beta', exact: true })).toBeVisible()
    await conversation.bringToFront()
    await responseOptions.click()
    await expect(conversation.getByRole('combobox', { name: 'Model', exact: true })).toHaveValue('Follow default')
    expect((await vista.api(`/sessions/${session.id}/checkpoint`)).session.modelOverrideKey || '').toBe('')

    // The advanced Layout test connection supports disabling but not removal.
    // Leave the editable Metadata connection as the sole active one to test removal.
    await page.bringToFront()
    if (await options.isVisible()) await picker.press('Escape')
    await remaining.click()
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(remaining).not.toBeChecked()
    const emptyDefault = 'The default conversation model will be cleared. A usable model is required to start a new conversation. ' +
      'Any sessions using this connection will follow the default conversation model.'
    const setup = conversation.getByRole('link', { name: 'Connect a provider to get started', exact: true })
    const composer = conversation.getByRole('textbox', { name: 'Send a message', exact: true })
    await toggle.click()
    await expect(dialog.locator('.provider-change-summary > p').filter({ hasText: emptyDefault })).toBeVisible()
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(toggle).not.toBeChecked()
    await expect(setup).toBeVisible()
    await expect(composer).toHaveCount(0)
    await expect(page.locator('.provider-empty-state')).toHaveCount(0)
    await expect(page.locator('.generation-settings')).toBeVisible()
    await expect(picker).toBeDisabled()
    expect((await vista.api('/model-config')).default).toBe('')
    expect((await vista.api('/models')).conversationDefault).toBe('')
    expect(writes.at(-1)?.body).toMatchObject({ key, disabled: true, expectedReplacement: '', expectedClearsDefault: true })

    await toggle.click()
    await expect(toggle).toBeChecked()
    await expect(composer).toBeEnabled()
    await expect(picker).toHaveValue('Metadata test · Private Alpha')
    await row.getByRole('button', { name: 'Remove provider connection', exact: true }).click()
    const remove = page.getByRole('dialog', { name: 'Remove provider connection', exact: true })
    await expect(remove.locator('.provider-change-summary > p').filter({ hasText: emptyDefault })).toBeVisible()
    await remove.getByRole('button', { name: 'Remove provider connection', exact: true }).click()
    await expect(row).toHaveCount(0)
    await expect(setup).toBeVisible()
    expect(writes.at(-1)).toMatchObject({ method: 'DELETE', body: { key, expectedReplacement: '', expectedClearsDefault: true } })
    expect((await vista.api('/model-config')).default).toBe('')
  } finally {
    await conversation.close()
    await stop()
  }
})

test('provider confirmation cancels pending previews and requires a fresh review after a conflict @responsive', async ({ page, vista }) => {
  let previews = 0
  const writes: unknown[] = []
  let releasePreview = () => {}
  const pending = new Promise<void>(resolve => { releasePreview = resolve })
  const impactPath = '**/api/provider-config/impact?*'
  await page.route(impactPath, async route => {
    const revision = ++previews
    if (revision === 1) {
      await pending
      await route.fulfill({ json: { settingsRevision: 'cancelled', purposes: [], clearsDefault: true } }).catch(() => {})
      return
    }
    const replacement = { key: `fallback-${revision}`, id: 'fallback-id', name: 'Standby', modelName: `Standby model ${revision}` }
    await route.fulfill({ json: { settingsRevision: `fixture:${revision}`, replacement,
      purposes: ['image', 'video', 'decision'], clearsDefault: false } })
  })
  await page.route('**/api/provider-config', async route => {
    if (route.request().method() !== 'PATCH') return route.continue()
    writes.push(route.request().postDataJSON())
    await route.fulfill({ status: writes.length === 1 ? 409 : 400,
      json: { code: writes.length === 1 ? 'settings_conflict' : 'provider_change_failed', message: 'Internal fixture error' } })
  })
  try {
    await page.goto(`${vista.origin}/settings`)
    await openSettingsSection(page, 'models')
    const settings = page.url()
    const cursor = () => page.evaluate(() => ({ position: history.state.position, length: history.length }))
    const settingsEntry = await cursor()
    const toggle = page.getByRole('switch', { name: 'Enable Layout test', exact: true })
    const dialog = page.getByRole('dialog', { name: 'Disable provider connection', exact: true })
    const confirm = dialog.getByRole('button', { name: 'Disable provider connection', exact: true })
    const replacement = (revision: number) => dialog.getByText(`The default conversation model will change to Standby · Standby model ${revision}.`, { exact: true })
    await toggle.press('Space')
    await expect.poll(() => previews).toBe(1)
    await expect(dialog).toBeFocused()
    await expect(dialog.getByRole('status')).toHaveText('Checking which model selections will be affected…')
    await expect(confirm).toBeDisabled()
    const aborted = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/provider-config/impact')
    await page.keyboard.press('Escape')
    await aborted
    await expect(dialog).toBeHidden()
    await expect(toggle).toBeFocused()
    await expect(page).toHaveURL(settings)
    expect(writes).toEqual([])

    await toggle.click()
    await expect(replacement(2)).toBeVisible()
    releasePreview()
    await expect(dialog.getByRole('listitem')).toHaveText(['Generate images', 'Generate videos', 'Classification and scoring'])
    await expect(confirm).toBeInViewport({ ratio: 1 })
    await confirm.click()
    await expect(dialog.getByText('Model settings changed. Check the impact again before confirming.', { exact: true })).toBeVisible()
    await expect(dialog.getByText('Internal fixture error', { exact: true })).toHaveCount(0)
    await expect(confirm).toBeDisabled()
    await expect(replacement(2)).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(replacement(3)).toBeVisible()
    expect(writes).toEqual([{ key: 'test', disabled: true, revision: 'fixture:2', expectedReplacement: 'fallback-2', expectedClearsDefault: false }])
    await confirm.click()
    await expect(dialog.getByText('Vista couldn’t change this connection.', { exact: true })).toBeVisible()
    await expect(dialog.getByText('Internal fixture error', { exact: true })).toBeVisible()
    await expect(confirm).toBeDisabled()
    expect(writes[1]).toEqual({ key: 'test', disabled: true, revision: 'fixture:3', expectedReplacement: 'fallback-3', expectedClearsDefault: false })

    // A transient confirmation never contributes a history entry or reopens on restoration.
    await page.goBack()
    await expect(dialog).toBeHidden()
    // On narrow screens the first Back dismisses only the top confirmation.
    if (page.viewportSize()!.width <= 830) {
      await expect(page).toHaveURL(settings)
      expect(await cursor()).toEqual(settingsEntry)
      await expect(toggle).toBeFocused()
      await page.goBack()
      await expect(page).toHaveURL(`${vista.origin}/settings`)
    } else await expect(page).not.toHaveURL(settings)
    await page.goForward()
    await expect(page).toHaveURL(settings)
    await expect(toggle).toBeChecked()
    await expect(dialog).toBeHidden()
    await page.reload()
    await expect(toggle).toBeChecked()
    await expect(dialog).toBeHidden()
    expect(previews).toBe(3)
    expect(writes).toHaveLength(2)
  } finally { releasePreview() }
})
