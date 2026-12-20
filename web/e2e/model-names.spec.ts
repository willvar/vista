import { closeSettings } from './settings-navigation'
import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'

test('catalog names and raw model IDs are searchable in Settings without a composer picker', async ({ page, vista }, testInfo) => {
  const catalog = await vista.api('/models')
  const model = catalog.models.find((item: { key: string }) => item.key === catalog.default)
  expect(model.id).toBe(vista.modelId)
  expect(model.modelName).toBeTruthy()
  expect(model.modelName).not.toBe(model.id)
  const label = `${model.name} · ${model.modelName}`
  const authHeaders: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/') && request.headers().authorization) {
      authHeaders.push(request.headers().authorization!)
    }
  })
  const checkSearch = async (selector: ReturnType<typeof page.locator>, option: string) => {
    await selector.click()
    const input = selector.locator('input')
    for (const query of [model.id, model.modelName]) {
      await input.fill(query)
      const dropdown = page.locator('.ui-select-dropdown:visible')
      const group = dropdown.getByRole('group', { name: model.name, exact: true })
      await expect(group).toBeVisible()
      await expect(group.locator('.ui-select-group-label')).toHaveText(model.name)
      await expect(group.locator('.ui-select-item-option-content')).toHaveText([option])
      const lines = await group.locator('.ui-select-item-option-content').evaluate(element => {
        const range = document.createRange()
        range.selectNodeContents(element)
        return range.getClientRects().length
      })
      expect(lines, 'The short model name stays on one line in the expanded picker').toBe(1)
      const heading = await group.locator('.ui-select-group-label').boundingBox()
      const row = await group.getByRole('option').boundingBox()
      expect(heading!.y + heading!.height).toBeLessThanOrEqual(row!.y + 1)
      await expect(dropdown.locator('.ui-select-option-group')).toHaveCount(0)
    }
    await page.locator('.ui-select-dropdown:visible .ui-select-item-option').click()
  }
  await page.goto(vista.origin + '/settings/models')
  const defaultSelector = page.locator('.default-model-setting .ui-select')
  await expect(defaultSelector).toContainText(label)
  await checkSearch(defaultSelector, model.modelName)
  await expect(defaultSelector).toContainText(label)
  await page.reload()
  await expect(defaultSelector).toContainText(label)
  await closeSettings(page)
  const sender = page.locator('.sender-card')
  await expect(sender.locator('.composer-model')).toHaveCount(0)
  const viewport = page.viewportSize()!
  await expect(sender.getByRole('combobox', { name: 'Reasoning effort' })).toHaveCount(0)
  if (viewport.width <= 830) {
    await page.setViewportSize({ ...viewport, width: 320 })
    await expect(sender.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    await page.setViewportSize(viewport)
  }
  await sender.locator('textarea').fill('Hi')
  await sender.getByRole('button', { name: 'Send', exact: true }).click()
  const reply = page.locator('article.assistant').filter({ hasText: 'Mock reply: Hi' })
  await expect(reply.locator('.reply-footer .message-model-name')).toContainText(label)
  const session = new URL(page.url()).pathname
  const messages = await vista.api(`${session}/messages`)
  expect(messages.find((item: { role: string }) => item.role === 'assistant').modelId).toBe(model.id)
  await page.reload()
  await expect(sender.locator('.composer-model')).toHaveCount(0)
  expect(new URL(page.url()).hash).toBe('')
  expect(await page.evaluate(() => sessionStorage.getItem('vista-token'))).toBeNull()
  expect(authHeaders).toEqual([])
  await page.screenshot({ path: testInfo.outputPath('catalog-model-name.png'), animations: 'disabled' })
  if (viewport.width <= 830) {
    const longName = 'Model with a very long name '.repeat(8).trim()
    await page.route('**/api/models', route => route.fulfill({ json: {
      ...catalog, models: catalog.models.map((item: { key: string }) => item.key === model.key ? { ...item, modelName: longName } : item),
    } }))
    await page.goto(vista.origin + '/settings/models')
    await expect(defaultSelector.locator('.ui-select-selection-item')).toContainText(longName)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
  }
})

test.describe('provider-declared reasoning effort', () => {
  test.use({ providerOutput: 'refuseless', replyWithPrompt: true })

  test('offers official effort levels and sends off literally', { tag: '@responsive' }, async ({ page, vista }) => {
    await expect.poll(async () => {
      const catalog = await vista.api('/models')
      return catalog.models.find((row: { id: string }) => row.id === vista.modelId)?.reasoningOptions
    }).toEqual(['default', 'off', 'low', 'high', 'max'])
    await page.goto(vista.origin)
    await page.getByRole('button', { name: 'Response options', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Response options', exact: true })
    await panel.getByRole('combobox', { name: 'Reasoning effort', exact: true }).click()
    await expect(page.getByRole('option', { name: 'Medium', exact: true })).toHaveCount(0)
    await expect(page.getByRole('option', { name: 'Extra high', exact: true })).toHaveCount(0)
    await page.getByRole('option', { name: 'Off', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    const sender = page.locator('.sender-card .ui-sender-input')
    await sender.fill('Use the selected effort')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect.poll(() => vista.modelRequests.at(-1)?.reasoning_effort).toBe('off')
  })
})

test.describe('catalog reasoning effort on a custom connection', () => {
  test.use({ configuredProvider: false, providerOutput: 'responses' })

  test('uses the exact model ID and sends the selected effort to the custom endpoint', { tag: '@responsive' }, async ({ page, vista }) => {
    await vista.api('/provider-config', { method: 'POST', body: JSON.stringify({
      name: 'Custom Responses', provider: 'openai-responses', providerId: 'custom',
      credentialMode: 'bearer', baseUrl: vista.modelEndpoint, apiKey: 'test-key', ids: [vista.modelId],
    }) })
    await expect.poll(async () => {
      const catalog = await vista.api('/models')
      const model = catalog.models.find((row: { key: string }) => row.key === (catalog.conversationDefault || catalog.default))
      return model && { provider: model.providerId, id: model.id, options: model.reasoningOptions }
    }).toEqual({ provider: 'custom', id: vista.modelId, options: ['default', 'low', 'medium', 'high', 'xhigh', 'max'] })

    await page.goto(vista.origin)
    const sender = page.locator('.sender-card .ui-sender-input')
    const send = page.getByRole('button', { name: 'Send', exact: true })
    const options = page.getByRole('button', { name: 'Response options', exact: true })
    const panel = page.getByRole('dialog', { name: 'Response options', exact: true })
    await options.click()
    await panel.getByRole('combobox', { name: 'Reasoning effort', exact: true }).click()
    await page.getByRole('option', { name: 'Max', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await sender.fill('Use the catalog effort on this connection')
    await send.click()
    await expect.poll(() => vista.modelRequests.find(request => request.reasoning?.effort === 'max')?.model).toBe(vista.modelId)
    await expect(page).toHaveURL(/\/sessions\/[^/?#]+$/)
    const session = new URL(page.url()).pathname
    await expect.poll(async () => (await vista.api(`${session}/messages`))
      .some((row: { role: string; content: string }) => row.role === 'assistant' && row.content === 'Cited answer.')).toBe(true)
    // Terminal provider steps may fill the retained landscape viewport after the reply.
    // Read it through the conversation's scroll range and verify the actual visible text.
    const answer = await scrollToConversationEntry(page, 'article.assistant .markdown')
    await expect(answer).toHaveText('Cited answer.')

    await options.click()
    await panel.getByRole('combobox', { name: 'Reasoning effort', exact: true }).click()
    await page.getByRole('option', { name: 'Service default', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    const before = vista.modelRequests.length
    await sender.fill('Use the service default on the same connection')
    await send.click()
    await expect.poll(() => vista.modelRequests[before]?.model).toBe(vista.modelId)
    expect(vista.modelRequests[before]?.reasoning?.effort).toBeUndefined()
  })
})

test.describe('historical model labels', () => {
  const id = 'google/gemini-4-neon'
  test.use({ configuredProvider: false, additionalModelIDs: [id], replyWithPrompt: true })

  test('removed custom connection uses localized catalog labels live and after reload', async ({ page, vista }) => {
    await page.context().addCookies([{ name: 'vista-language', value: 'zh-CN', url: vista.origin }])
    const settings = await vista.api('/provider-config', { method: 'POST', body: JSON.stringify({
      name: 'Gateway', provider: 'openai-chat', providerId: 'custom', baseUrl: vista.modelEndpoint,
      credentialMode: 'bearer', apiKey: 'test-key', ids: [id],
    }) })
    const key = settings.models[0].connectionKey
    const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Catalog history', modelOverrideKey: settings.models[0].key }) })
    await page.goto(`${vista.origin}/sessions/${session.id}`)
    await expect(page.locator('.sender-card textarea')).toBeEnabled()
    await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Hello' }) })
    const label = page.locator('.reply-footer .message-model-name')
    await expect(label).toHaveText('Gateway · Gemini 4 Neon')
    const impact = await vista.api(`/provider-config/impact?${new URLSearchParams({ key })}`)
    await vista.api('/provider-config', { method: 'DELETE', body: JSON.stringify({ key, revision: impact.settingsRevision,
      expectedClearsDefault: impact.clearsDefault, expectedReplacement: impact.replacement?.key ?? '' }) })
    await expect(label).toHaveText('自定义 · Gemini 4 Neon')
    await page.reload()
    await expect(label).toHaveText('自定义 · Gemini 4 Neon')
    await page.context().addCookies([{ name: 'vista-language', value: 'en', url: vista.origin }])
    await page.reload()
    await expect(label).toHaveText('Custom · Gemini 4 Neon')
  })
})
