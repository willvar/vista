import { test, expect } from './fixtures'

test('response options fit the viewport and keep the composer clear', { tag: ['@smoke', '@responsive'] }, async ({ page, vista }, testInfo) => {
  const catalog = await vista.api('/models')
  const model = catalog.models.find((item: { key: string }) => item.key === catalog.default)
  const choices: string[] = model.reasoningOptions
  await page.reload()
  for (const location of ['homepage', 'conversation']) {
    if (location === 'conversation') {
      const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
      await page.goto(`${vista.origin}/sessions/${session.id}`)
    }
    const toolbar = page.locator(location === 'homepage' ? '.welcome-toolbar' : '.conversation-header')
    const trigger = toolbar.getByRole('button', { name: 'Response options', exact: true })
    const panel = page.getByRole('dialog', { name: 'Response options', exact: true })
    const reasoning = panel.getByRole('combobox', { name: 'Reasoning effort', exact: true })
    const sender = page.locator('.sender-card')
    const draft = sender.locator('textarea')
    const small = page.viewportSize()!.width <= 830
    await draft.fill('Draft stays ready while adjusting the next response.')
    await expect(sender.getByRole('combobox', { name: 'Reasoning effort' })).toHaveCount(0)
    await expect(panel).toBeHidden()
    if (small) await trigger.tap()
    else await trigger.press('Enter')
    await expect(panel).toBeVisible()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await expect.poll(async () => {
      const [anchor, popup] = await Promise.all([trigger.boundingBox(), panel.boundingBox()])
      const viewport = page.viewportSize()!
      return !!anchor && !!popup && popup.x >= 0 && popup.x + popup.width <= viewport.width
        && popup.y >= anchor.y + anchor.height - 1 && popup.y + popup.height <= viewport.height
        && Math.abs(popup.x + popup.width - anchor.x - anchor.width) <= 2
    }).toBe(true)
    await expect(reasoning).toBeVisible()
    await expect(panel.getByRole('slider')).toHaveCount(0)
    if (small) await reasoning.tap()
    else {
      await page.keyboard.press('Tab')
      await expect(reasoning).toBeFocused()
      await reasoning.press('ArrowDown')
    }
    const list = page.locator('.ui-select-dropdown:visible')
    await expect(list.getByRole('option')).toHaveCount(choices.length + 1)
    await page.keyboard.press('Escape')
    await expect(list).toBeHidden()
    await expect(panel).toBeVisible()
    if (small) await draft.tap()
    else {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: testInfo.outputPath(`reasoning-${location}-${colorScheme}.png`), animations: 'disabled' })
      }
      await page.keyboard.press('Escape')
      await expect(trigger).toBeFocused()
    }
    await expect(panel).toBeHidden()
    await expect(draft).toHaveValue('Draft stays ready while adjusting the next response.')
  }
})

test('model defaults update following conversations without replacing independent effort choices', { tag: '@responsive' }, async ({ page, vista }) => {
  const catalog = await vista.api('/models')
  const key = catalog.conversationDefault
  const chat = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(`${vista.origin}/sessions/${chat.id}`)
  const trigger = page.getByRole('button', { name: 'Response options', exact: true })
  const indicator = trigger.locator('.response-options-override-dot')
  const effort = page.getByRole('combobox', { name: 'Reasoning effort', exact: true })
  const settings = await page.context().newPage()
  await settings.goto(`${vista.origin}/settings/models`)
  const binding = settings.locator('[data-generation-purpose="chat"]')
  const model = binding.getByRole('combobox', { name: 'Conversation model', exact: true })
  const setting = binding.getByRole('combobox', { name: 'Default reasoning effort', exact: true })
  await expect(setting).toBeEnabled()
  await expect(binding.getByRole('combobox')).toHaveCount(2)
  const [modelBox, effortBox] = await Promise.all([model.boundingBox(), setting.boundingBox()])
  expect(effortBox!.x).toBeGreaterThan(modelBox!.x + modelBox!.width)
  expect(effortBox!.y).toBeCloseTo(modelBox!.y, 0)
  const chooseDefault = async (label: string) => {
    await setting.click()
    await settings.getByRole('option', { name: label, exact: true }).click()
    await expect(setting).toHaveValue(label)
  }
  await trigger.click()
  await expect(effort).toHaveValue('Follow default')
  await chooseDefault('High')
  await expect(effort).toHaveValue('Follow default')
  await expect(indicator).toHaveCount(0)
  await effort.click()
  await page.getByRole('option', { name: 'High', exact: true }).click()
  const selection = async () => (await vista.api(`/sessions/${chat.id}/checkpoint`)).session.manualReasoningEffort
  await expect.poll(selection).toBe('high')
  await expect(indicator).toBeVisible()
  expect((await vista.api('/preferences')).reasoningByModelKey[key]).toBe('high')
  await chooseDefault('Max')
  await expect(effort).toHaveValue('High')
  await effort.click()
  await page.getByRole('option', { name: 'Follow default', exact: true }).click()
  await expect.poll(selection).toBe('')
  await expect(indicator).toHaveCount(0)
  await page.reload()
  await trigger.click()
  await expect(effort).toHaveValue('Follow default')
  await expect(page.getByRole('dialog', { name: 'Response options', exact: true }).getByText('Max', { exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.locator('.sender-card textarea').fill('Follow the model default')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => vista.modelRequests.at(-1)?.reasoning_effort).toBe('max')
  expect(await selection()).toBe('')
  await settings.close()
})

test.describe('explicit reasoning budgets and toggles', () => {
  test.use({ budgetModel: true, replyWithPrompt: true })

  test('saved controls survive reload and reach provider requests and recorded results', async ({ page, vista }) => {
    const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
    const catalog = await vista.api('/models')
    const model = catalog.models.find((item: { key: string }) => item.key === catalog.default)
    const choices: string[] = model.reasoningOptions
    expect(choices).toContain('budget:8192')
    expect(choices.slice(0, 2)).toEqual(['off', 'on'])
    expect(choices).not.toContain('high')
    await page.goto(`${vista.origin}/sessions/${session.id}`)
    const trigger = page.getByRole('button', { name: 'Response options', exact: true })
    const picker = page.getByRole('dialog', { name: 'Response options', exact: true }).getByRole('combobox', { name: 'Reasoning effort', exact: true })
    const choose = async (choice: string, label: string) => {
      await trigger.click()
      await picker.click()
      await page.locator('.ui-select-dropdown:visible').getByRole('option', { name: label, exact: true }).click()
      await expect(picker).toHaveValue(label)
      await expect.poll(async () => (await vista.api(`/sessions/${session.id}/checkpoint`)).session.manualReasoningEffort).toBe(choice)
      expect((await vista.api('/preferences')).reasoningByModelKey[model.key]).toBeUndefined()
    }
    for (const [choice, label, wire] of [
      ['budget:8192', '8192 tokens', { max_tokens: 8192 }],
      ['off', 'Off', { enabled: false }],
      ['on', 'On', { enabled: true }],
    ] as const) {
      await choose(choice, label)
      await page.reload()
      await trigger.click()
      await expect(picker).toHaveValue(label)
      await page.keyboard.press('Escape')
      await expect(picker).toBeHidden()
      await page.locator('.sender-card textarea').fill(`Use ${choice}`)
      await page.locator('.sender-card textarea').press('Control+Enter')
      await expect(page.locator('article.assistant').last()).toContainText(`Mock reply: Use ${choice}`)
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
      expect(vista.modelRequests.at(-1)?.reasoning).toEqual(wire)
      expect(vista.modelRequests.at(-1)?.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: `Use ${choice}` }),
        ]) }),
      ]))
      await expect.poll(async () => {
        const messages = await vista.api(`/sessions/${session.id}/messages`)
        return messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.modelResults?.at(-1)?.reasoningEffort
      }).toBe(choice)
    }
  })
})

test.describe('conversation model override', () => {
  test.use({ additionalModelIDs: ['gpt-6-astra'] })

  test('chooses a conversation model in response options without replacing its active run', { tag: '@responsive' }, async ({ page, vista }) => {
    const before = await vista.api('/models')
    const defaultKey = before.conversationDefault || before.default
    const original = before.models.find((model: { key: string }) => model.key === defaultKey)
    expect(original).toBeTruthy()
    const otherID = 'gpt-6-astra'
    await vista.api('/provider-config', { method: 'POST', body: JSON.stringify({ name: 'Alternate for this conversation',
      provider: 'openai-chat', providerId: 'custom', credentialMode: 'bearer', baseUrl: vista.modelEndpoint, apiKey: 'test-key', ids: [otherID],
    }) })
    await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ showUnrecognizedModels: true }) })
    const catalog = await vista.api('/models')
    const alternate = catalog.models.find((model: { id: string; key: string }) => model.id === otherID && model.key !== defaultKey)
    expect(alternate).toBeTruthy()
    const alternateName = alternate.modelName || otherID
    const dropdown = page.locator('.ui-select-dropdown:visible')
    // The same model can appear under more than one connection.
    const modelOption = (model: { name: string; id: string; modelName?: string }) => dropdown.getByRole('group', { name: model.name, exact: true })
      .getByRole('option', { name: model.modelName || model.id, exact: true })
    const geometry = () => dropdown.evaluate(element => {
      const { left, right, width } = element.getBoundingClientRect()
      return { width, inside: left >= 0 && right <= innerWidth + 1 }
    })
    await page.goto(`${vista.origin}/settings/models`)
    const binding = page.locator('[data-generation-purpose="chat"]')
    const primary = binding.getByRole('combobox', { name: 'Conversation model', exact: true })
    const defaultEffort = binding.locator('.default-reasoning-setting').getByRole('combobox', { name: 'Default reasoning effort', exact: true })
    await expect(defaultEffort).toBeEnabled()
    await expect(binding.getByRole('combobox')).toHaveCount(2)
    await expect(binding).not.toContainText('Applies to this model on this connection.')
    await expect.poll(() => binding.evaluate(element => {
      const model = element.querySelector('.default-model-setting .ui-select')?.getBoundingClientRect()
      const effort = element.querySelector('.default-reasoning-setting .ui-select')?.getBoundingClientRect()
      const bounds = element.getBoundingClientRect()
      return !!model && !!effort && model.width > 0 && effort.width > 0 && model.right < effort.left
        && Math.abs(model.top - effort.top) <= 1 && model.left >= bounds.left - 1 && effort.right <= bounds.right + 1
    }), { message: 'Default model and its reasoning effort have aligned, side-by-side pickers' }).toBe(true)
    const originalEffort = await defaultEffort.inputValue()
    await primary.click()
    await modelOption(alternate).click()
    await expect(primary).toHaveValue(`${alternate.name} · ${alternateName}`)
    await defaultEffort.click()
    await dropdown.getByRole('option', { name: 'High', exact: true }).click()
    await expect(defaultEffort).toHaveValue('High')
    expect((await vista.api('/preferences')).reasoningByModelKey[alternate.key]).toBe('high')
    expect((await vista.api('/models')).conversationDefault).toBe(alternate.key)
    await primary.click()
    await modelOption(original).click()
    await expect(primary).toHaveValue(`${original.name} · ${original.modelName || original.id}`)
    await expect(defaultEffort).toHaveValue(originalEffort)
    await primary.click()
    await expect.poll(async () => (await geometry()).inside).toBe(true)
    const settingsWidth = (await geometry()).width
    const expectSameWidth = async () => {
      await expect.poll(async () => Math.abs((await geometry()).width - settingsWidth),
        { message: 'The conversation model dropdown matches Settings width' }).toBeLessThanOrEqual(1)
      await expect.poll(async () => (await geometry()).inside).toBe(true)
    }
    const sessionCount = (await vista.api('/sessions')).length
    await page.goto(vista.origin)
    const trigger = page.getByRole('button', { name: 'Response options', exact: true })
    const indicator = trigger.locator('.response-options-override-dot')
    const panel = page.getByRole('dialog', { name: 'Response options', exact: true })
    const picker = panel.getByRole('combobox', { name: 'Model', exact: true })
    const draft = page.locator('.sender-card textarea')
    const choice = (name: string | RegExp) => page.locator('.ui-select-dropdown:visible').getByRole('option', { name })
    const first = 'Start a conversation with the alternate model'
    await draft.fill(first)
    await trigger.click()
    await expect(picker).toHaveValue('Follow default')
    await expect(trigger).toHaveText('')
    await expect(trigger).toHaveAttribute('title', 'Response options')
    await expect(indicator).toHaveCount(0)
    await picker.click()
    await expectSameWidth()
    await choice(/astra/i).click()
    await expect(picker).toHaveValue(/astra/i)
    await expect(draft).toHaveValue(first)
    expect((await vista.api('/sessions')).length).toBe(sessionCount)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(indicator).toBeVisible()
    await expect(trigger).toHaveText('')
    const release = vista.pauseModelReplies()
    let id = ''
    try {
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(() => vista.modelRequests.at(-1)?.model).toBe(otherID)
      expect(vista.modelRequests.at(-1)?.reasoning_effort).toBe('high')
      await expect(page).toHaveURL(/\/sessions\/[^/]+$/)
      id = new URL(page.url()).pathname.split('/').at(-1)!
      const active = { modelOverrideKey: alternate.key, modelKey: alternate.key, executing: true }
      await expect.poll(async () => (await vista.api(`/sessions/${id}/checkpoint`)).session).toMatchObject(active)
      await page.reload()
      await expect(indicator).toBeVisible()
      await expect(trigger).toHaveText('')
      await trigger.click()
      await expect(picker).toHaveValue(/astra/i)
      await picker.click()
      await expectSameWidth()
      await choice('Follow default').click()
      await expect(picker).toHaveValue('Follow default')
      await expect(indicator).toHaveCount(0)
      await expect(trigger).toHaveAttribute('title', 'Response options')
      const point = await vista.api(`/sessions/${id}/checkpoint`)
      expect(point.session).toMatchObject({ modelKey: alternate.key, executing: true })
      expect(point.session.modelOverrideKey).toBeUndefined()
      expect(vista.modelRequests.at(-1)?.model).toBe(otherID)
    } finally { release() }
    await expect.poll(async () => (await vista.api(`/sessions/${id}/checkpoint`)).session.executing).toBe(false)
    await page.reload()
    await trigger.click()
    await expect(picker).toHaveValue('Follow default')
    await expect(indicator).toHaveCount(0)
    await page.keyboard.press('Escape')
    await draft.fill('Continue using the default model')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect.poll(() => vista.modelRequests.at(-1)?.model).toBe(vista.modelId)
    const after = await vista.api('/models')
    expect(after.conversationDefault || after.default).toBe(defaultKey)
  })
})
