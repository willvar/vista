import { settleLayout } from './layout-ready'
import { coreSnapshot, installConversationStream } from './conversation-fixture'
import { scrollToConversationEntry, scrollToMessage } from './conversation-scroll'
import { test, expect } from './fixtures'

test.beforeEach(async ({ vista }) => {
})

test('reply cache ratios and call statuses use measured usage and plain outcomes @responsive', async ({ page, context, vista }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('vista-language', 'zh-CN'))
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const usage = { inputTokens: 120, outputTokens: 10, cacheReadTokens: 0, reasoningTokens: 0 }
  const scenarios = [
    { id: 'unknown', title: 'Cache telemetry unavailable', usages: [usage], read: '—', write: undefined },
    { id: 'known', title: 'Cache telemetry measured', usages: [
      { ...usage, cacheReadKnown: true, cacheWriteTokens: 0 },
      { ...usage, inputTokens: 150, cacheReadTokens: 90, cacheReadKnown: true, cacheWriteTokens: 30 },
    ], read: '90', rate: '33.3%', write: '30', runDurationMs: 3_725_542, firstTokenMs: [125, 2_500] },
    { id: 'mixed', title: 'Cache telemetry partially available', usages: [
      usage, { ...usage, cacheReadTokens: 40, cacheReadKnown: true, cacheWriteTokens: 0 },
    ], read: '—', write: '—' },
    { id: 'zero', title: 'No cache hits', usages: [
      { ...usage, cacheReadKnown: true, cacheWriteTokens: 20 },
    ], read: '0', rate: '0%', write: '20' },
    { id: 'no-input', title: 'No input tokens', usages: [
      { ...usage, inputTokens: 0, cacheReadKnown: true },
    ], read: '0', write: undefined },
  ]
  const messages = scenarios.map((scenario, index) => ({
    id: scenario.id, sequence: 25 + index * 10, role: 'assistant', content: scenario.title,
    runId: scenario.id, createdAt: new Date().toISOString(), outputTurn: scenario.usages.length,
    provider: 'openai-chat', modelId: vista.modelId, modelKey: 'test', runDurationMs: scenario.runDurationMs,
    modelResults: scenario.usages.map((reported, turn) => ({
      provider: 'openai-chat', id: vista.modelId, depth: 0, runId: scenario.id,
      actualProcessingTier: 'standard',
      firstTokenMs: scenario.firstTokenMs?.[turn],
      sequence: 20 + index * 10 + turn, turn: turn + 1, finishReason: 'completed', usage: reported,
    })),
  }))
  const snapshot = coreSnapshot(session, messages)
  await installConversationStream(page, snapshot)
  await page.route('**/api/sessions/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() !== 'GET') return route.continue()
    if (path === `/api/sessions/${session.id}/snapshot`) return route.fulfill({ json: snapshot })
    if (path === `/api/sessions/${session.id}/messages`) return route.fulfill({ json: messages })
    if (path === `/api/sessions/${session.id}/event-page`) return route.fulfill({ json: [] })
    if (path.includes('/runs/') && path.endsWith('/overview')) {
      const message = messages.find(message => message.runId === path.split('/')[5])!
      return route.fulfill({ json: { modelCalls: message.modelResults.length, firstSequence: message.modelResults[0]!.sequence,
        throughSequence: message.sequence, startedAt: message.createdAt, finishedAt: message.createdAt, events: [] } })
    }
    if (path.includes('/runs/') && path.endsWith('/main-outputs')) return route.fulfill({ json: [] })
    return route.continue()
  })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  for (const [index, scenario] of scenarios.entries()) {
    await scrollToMessage(page, messages[index]!.sequence)
    const reply = page.locator('.messages article.assistant').filter({ hasText: scenario.title })
    const rateText = scenario.rate ? `缓存命中率 ${scenario.rate} · ` : ''
    await expect(reply.locator('.token-usage')).toContainText(`缓存 ${scenario.read} · ${rateText}推理`)
    const trigger = reply.getByRole('button', { name: '模型用量详情', exact: true })
    await trigger.scrollIntoViewIfNeeded()
    await trigger.click()
    const details = page.locator('.usage-popover:visible .usage-details')
    if (scenario.id === 'known') {
      await expect(reply.locator('.model-duration')).toHaveText('· 本轮耗时 1小时2分钟5秒')
      await expect(reply.locator('.model-ttft')).toHaveText('· TTFT 125毫秒')
      await expect(details.locator('.usage-summary')).toContainText('本轮耗时 1小时2分钟5秒')
      await expect(details.locator('.usage-summary')).toContainText('TTFT 125毫秒')
      await expect(details.getByRole('cell', { name: '2.50秒', exact: true })).toBeVisible()
    }
    const totals = details.locator('.usage-summary dl > div')
    await expect(totals.filter({ has: page.locator('dt', { hasText: /^缓存$/ }) }).locator('dd')).toHaveText(scenario.read)
    const cacheHitRate = totals.filter({ has: page.locator('dt', { hasText: /^缓存命中率$/ }) })
    if (scenario.rate) await expect(cacheHitRate.locator('dd')).toHaveText(scenario.rate)
    else await expect(cacheHitRate).toHaveCount(0)
    const header = details.getByRole('columnheader', { name: '缓存写入', exact: true })
    if (scenario.write === undefined) await expect(header).toHaveCount(0)
    else {
      await expect(header).toBeVisible()
      await expect(totals.filter({ has: page.locator('dt', { hasText: /^缓存写入$/ }) }).locator('dd')).toHaveText(scenario.write)
    }
    for (const [index, reported] of scenario.usages.entries()) {
      const cells = details.locator(`tbody tr[data-turn="${index + 1}"] td`)
      await expect(cells.nth(1)).toHaveText('成功')
      await expect(cells.nth(4)).toHaveText('cacheReadKnown' in reported ? String(reported.cacheReadTokens) : '—')
      if (scenario.write !== undefined) await expect(cells.nth(5)).toHaveText('cacheWriteTokens' in reported ? String(reported.cacheWriteTokens) : '—')
    }
    await settleLayout(page)
    const bounds = await details.evaluate(element => {
      const panel = element.getBoundingClientRect()
      return { left: panel.left, right: panel.right, top: panel.top, bottom: panel.bottom,
        width: innerWidth, height: innerHeight, overflow: element.scrollHeight - element.clientHeight }
    })
    expect(bounds.left).toBeGreaterThanOrEqual(0)
    expect(bounds.right).toBeLessThanOrEqual(bounds.width + 2)
    expect(bounds.top).toBeGreaterThanOrEqual(0)
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.height + 2)
    expect(bounds.overflow).toBeLessThanOrEqual(2)
    await page.keyboard.press('Escape')
    await expect(details).toHaveCount(0)
  }

  await test.step('cache tokens and the hit rate can be shown independently', async () => {
    const measured = messages.find(message => message.id === 'known')!
    await scrollToMessage(page, measured.sequence)
    const reply = page.locator('.messages article.assistant').filter({ hasText: measured.content })
    const footer = reply.locator('.token-usage')
    const settings = await context.newPage()
    await settings.goto(`${vista.origin}/settings/general`)
    const fields = settings.getByRole('region', { name: '模型调用摘要', exact: true })
    const cache = fields.getByRole('checkbox', { name: '缓存', exact: true })
    const rate = fields.getByRole('checkbox', { name: '缓存命中率', exact: true })
    const toggle = testInfo.project.use.hasTouch ? 'tap' : 'click'
    await expect(rate).toBeChecked()
    await rate[toggle]()
    await expect(footer).toContainText('缓存 90 · 推理')
    await settings.reload()
    await expect(rate).not.toBeChecked()
    await expect(cache).toBeChecked()
    await rate[toggle]()
    await cache[toggle]()
    await expect(footer).toContainText('输出 20 · 缓存命中率 33.3% · 推理')
    await settings.close()
  })
})

test('message actions and usage retain their footer alignment and spacing', async ({ page, vista }, testInfo) => {
  await page.goto(vista.origin)
  const sender = page.locator('.sender-card')
  await sender.locator('textarea').fill('Check the message footer')
  await sender.getByRole('button', { name: 'Send', exact: true }).click()
  const reply = page.locator('.messages article.assistant').filter({ hasText: 'Mock reply: Hi' })
  await expect(reply.locator('.model-call-count')).toHaveText('· 1 model call')
  const geometry = await reply.locator('.reply-footer').evaluate(footer => {
    const actions = footer.querySelector('.message-actions')!
    const usage = footer.querySelector('.message-model-results')!
    const a = actions.getBoundingClientRect()
    const u = usage.getBoundingClientRect()
    const buttons = [...actions.querySelectorAll(':scope > button, :scope > span')]
      .map(element => element.getBoundingClientRect()).filter(rect => rect.width > 0)
    return { width: innerWidth, gap: u.left - a.right, left: u.left - a.left, aligned: Math.abs(a.top + a.height / 2 - u.top - u.height / 2),
      usageTop: u.top, actionsBottom: a.bottom, actionGap: getComputedStyle(actions).gap,
      overlaps: buttons.some((rect, index) => index > 0 && rect.left < buttons[index - 1]!.right - 1) }
  })
  expect(geometry.actionGap).toBe('8px')
  expect(geometry.overlaps, 'Action buttons must not overlap').toBe(false)
  if (geometry.width > 830 || geometry.usageTop < geometry.actionsBottom) {
    expect(geometry.gap, 'Usage follows the actions instead of being pushed to the far edge').toBeCloseTo(12, 0)
    expect(geometry.aligned).toBeLessThanOrEqual(1)
  } else {
    expect(geometry.usageTop).toBeGreaterThanOrEqual(geometry.actionsBottom)
    expect(geometry.left).toBeCloseTo(0, 0)
  }
  await scrollToConversationEntry(page, 'article.user .message-actions')
  const user = page.locator('.messages article.user').last()
  const userActions = user.locator('.message-actions')
  const copy = userActions.getByRole('button', { name: 'Copy reply', exact: true })
  if (testInfo.project.use.hasTouch) {
    // The user's footer can be above the latest reply on a short screen.
    await userActions.scrollIntoViewIfNeeded()
    await expect(userActions).toHaveCSS('opacity', '1') // Not merely in the DOM before the first tap.
    await expect(userActions.getByRole('button', { name: 'Edit message', exact: true })).toBeInViewport()
    await copy.tap()
    await expect(page.locator('.ui-result-toast[data-state="open"]')).toHaveText('Copied')
  } else {
    await page.mouse.move(1, 1)
    await expect(userActions).toHaveCSS('opacity', '0')
    await user.hover()
    await expect(userActions).toHaveCSS('opacity', '1')
  }
  const alignment = await user.evaluate(article => {
    const content = article.querySelector('.ui-bubble-content')!.getBoundingClientRect()
    const actions = article.querySelector('.message-actions')!.getBoundingClientRect()
    return Math.abs(content.right - actions.right)
  })
  expect(alignment, 'User actions align with the right edge of the user message').toBeLessThanOrEqual(1)
  await page.screenshot({ path: testInfo.outputPath('message-footer.png'), animations: 'disabled' })
})

test('measured TPS and TTFT match persisted model timing and survive refresh @responsive', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const sender = page.locator('.sender-card')
  await expect(sender.getByPlaceholder('Send a message')).toBeEnabled()
  await sender.getByPlaceholder('Send a message').fill('Hi')
  const send = sender.getByRole('button', { name: 'Send', exact: true })
  await send.scrollIntoViewIfNeeded()
  await expect(send).toBeEnabled()
  await send.click()
  const reply = page.locator('.messages article.assistant').filter({ hasText: 'Mock reply: Hi' })
  await expect(reply.locator('.model-tps')).toHaveText(/TPS \d+\.\d/)
  await expect(reply.locator('.model-call-count')).toHaveText('· 1 model call')
  await expect(reply.locator('.model-call-count svg')).toHaveCount(0)
  await expect(reply.locator('.model-ttft + .model-duration')).toHaveText(/Run time \d/)
  const messages = await vista.api(`/sessions/${session.id}/messages`)
  const saved = messages.find((message: { role: string }) => message.role === 'assistant')
  const result = saved?.modelResults?.[0]
  expect(result?.durationMs, 'New model results must retain their measured request time').toBeGreaterThan(0)
  expect(result?.usage?.outputTokens).toBe(5)
  expect(result?.firstTokenMs).toBeGreaterThan(0)
  expect(result.firstTokenMs).toBeLessThanOrEqual(result.durationMs)
  const expectedTTFT = ` · TTFT ${result.firstTokenMs < 1000 ? `${Math.round(result.firstTokenMs)}ms` : `${(result.firstTokenMs / 1000).toFixed(2)}s`}`
  await expect(reply.locator('.model-ttft')).toHaveText(expectedTTFT)
  await expect(reply.locator('.model-ttft')).toHaveAttribute('title', /first text or visible reasoning/)
  const expected = ` · TPS ${(result.usage.outputTokens * 1000 / result.durationMs).toFixed(1)}`
  await expect(reply.locator('.model-tps')).toHaveText(expected)
  await expect(reply.locator('.model-tps')).toHaveAttribute('title', /including time to first token and excluding tool execution/)
  expect(saved.runDurationMs).toBeGreaterThanOrEqual(Math.floor(result.durationMs))
  const duration = saved.runDurationMs < 1000 ? `${saved.runDurationMs}ms` : `${(saved.runDurationMs / 1000).toFixed(2)}s`
  await expect(reply.locator('.model-duration')).toHaveText(`· Run time ${duration}`)
  await page.reload()
  await expect(reply.locator('.model-tps')).toHaveText(expected)
  await expect(reply.locator('.model-ttft')).toHaveText(expectedTTFT)
  await expect(reply.locator('.model-duration')).toHaveText(`· Run time ${duration}`)
})

test('reply summary fields can be hidden without losing model details @responsive', async ({ page, context, vista }, testInfo) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Customize this reply' }) })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const reply = page.locator('.messages article.assistant').filter({ hasText: 'Mock reply: Hi' })
  const summary = reply.locator('.message-model-results')
  await expect(summary.locator('.token-usage')).toContainText('input')
  await expect(summary.locator('.model-duration')).toBeVisible()
  const settings = await context.newPage()
  await settings.goto(`${vista.origin}/settings/general`)
  const fields = settings.getByRole('region', { name: 'Model call summary', exact: true })
  const hide = async (name: string) => {
    const checkbox = fields.getByRole('checkbox', { name, exact: true })
    await expect(checkbox).toBeChecked()
    if (testInfo.project.use.hasTouch) await checkbox.tap()
    else await checkbox.uncheck()
    await expect(checkbox).not.toBeChecked()
  }
  await hide('Input')
  await hide('Number of model calls')
  await expect(summary.locator('.token-usage')).not.toContainText(/input/i)
  await expect(summary.locator('.token-usage')).toContainText('Output 5')
  await expect(summary.locator('.model-call-count')).toHaveCount(0)
  const detailsButton = reply.locator('.reply-footer').getByRole('button', { name: 'Model usage details', exact: true })
  await expect(detailsButton).toHaveClass(/usage-details-action/)
  if (testInfo.project.use.hasTouch) await detailsButton.tap()
  else await detailsButton.click()
  const details = page.locator('.usage-popover:visible .usage-details')
  await expect(details.getByRole('columnheader', { name: 'Input', exact: true })).toBeVisible()
  await expect(details.locator('.usage-summary')).toContainText('Run time')
  await page.keyboard.press('Escape')
  await expect(details).toHaveCount(0)
  for (const name of ['Connection and model', 'Output', 'Cache', 'Cache hit rate', 'Reasoning', 'TPS', 'TTFT', 'Run time']) await hide(name)
  await page.reload()
  await expect(detailsButton).toBeVisible()
  await expect(summary).toHaveCount(0)
  await detailsButton.click()
  await expect(details.getByRole('columnheader', { name: 'TPS', exact: true })).toBeVisible()
  await settings.close()
})

test('missing or partial timing remains visible without invented TPS or TTFT @responsive', async ({ page, vista }, testInfo) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const usage = { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, reasoningTokens: 0 }
  const baseResult = { provider: 'openai-chat', id: vista.modelId, depth: 0, finishReason: 'completed' }
  const createdAt = new Date().toISOString()
  const scenarios = [
    { id: 'historical', title: 'Historical timing fixture', ttft: '—', results: [{ ...baseResult, sequence: 1, turn: 1, usage }] },
    { id: 'mixed', title: 'Partial timing fixture', ttft: '125ms', results: [{ ...baseResult, sequence: 2, turn: 1, usage }, { ...baseResult, sequence: 3, turn: 2, usage, durationMs: 400, firstTokenMs: 125 }] },
    { id: 'missing-usage', title: 'Missing usage fixture', ttft: '1.50s', results: [{ ...baseResult, sequence: 4, turn: 1, durationMs: 2500, firstTokenMs: 1500 }] },
    { id: 'measured', title: 'Measured timing fixture', ttft: '0ms', results: [{ ...baseResult, sequence: 5, turn: 1, usage, durationMs: 400, firstTokenMs: 0 }] },
    { id: 'multi', title: 'Independent request timing fixture', ttft: '250ms', results: [
      { ...baseResult, sequence: 6, turn: 1, depth: 1, taskId: 'main/child', firstTokenMs: 1 },
      { ...baseResult, sequence: 8, turn: 3, firstTokenMs: 1200 },
      { ...baseResult, sequence: 7, turn: 2, firstTokenMs: 250 },
    ] },
    { id: 'invalid', title: 'Invalid timing fixture', ttft: '—', results: [{ ...baseResult, sequence: 9, turn: 1, firstTokenMs: -1 }] },
    { id: 'child-only', title: 'Child timing is not main timing fixture', ttft: '—', results: [
      { ...baseResult, sequence: 10, turn: 1 },
      { ...baseResult, sequence: 11, turn: 2, depth: 1, firstTokenMs: 80 },
    ] },
  ]
  const messages = scenarios.map((scenario, index) => ({
    id: scenario.id, sequence: 10 + index, role: 'assistant', content: scenario.title,
    runId: scenario.id, createdAt, outputTurn: scenario.results.length,
    provider: 'openai-chat', modelId: vista.modelId, modelKey: 'test',
    modelResults: scenario.results.map(result => ({ ...result, runId: scenario.id })),
  }))
  await installConversationStream(page, coreSnapshot(session, messages))
  await page.route('**/api/sessions/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() !== 'GET') return route.continue()
    if (path === `/api/sessions/${session.id}/snapshot`) return route.fulfill({ json: coreSnapshot(session, messages) })
    if (path === `/api/sessions/${session.id}/messages`) return route.fulfill({ json: messages })
    if (path === `/api/sessions/${session.id}/event-page`) return route.fulfill({ json: [] })
    if (path.includes('/runs/') && path.endsWith('/main-outputs')) return route.fulfill({ json: [] })
    return route.continue()
  })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  for (const [index, scenario] of scenarios.entries()) {
    const reply = await scrollToConversationEntry(page, `[data-display-key="${scenario.id}"] article.assistant`, messages[index]!.sequence)
    await expect(reply.locator('.model-ttft')).toHaveText(` · TTFT ${scenario.ttft}`)
    await expect(reply.locator('.model-duration')).toHaveCount(0)
    await expect(reply.locator('.model-tps')).toHaveText(scenario.id === 'measured' ? ' · TPS 25.0' : ' · TPS —')
    await expect(reply.locator('.model-tps')).toHaveAttribute('title', scenario.id === 'measured'
      ? /including time to first token and excluding tool execution/
      : /Request timing or token usage is missing/)
    await expect(reply.locator('.model-call-count')).toHaveText(`· ${scenario.results.length} model call${scenario.results.length === 1 ? '' : 's'}`)
  }
  const mixed = await scrollToConversationEntry(page, '[data-display-key="mixed"] article.assistant', messages.find(message => message.id === 'mixed')!.sequence)
  await mixed.getByRole('button', { name: 'Model usage details', exact: true }).click()
  const details = page.locator('.usage-popover:visible .usage-details')
  await expect(details.getByRole('columnheader', { name: 'TTFT', exact: true })).toBeVisible()
  await expect(details.locator('tbody tr[data-turn="1"] td').nth(6)).toHaveText('—')
  await expect(details.locator('tbody tr[data-turn="2"] td').nth(6)).toHaveText('125ms')
  await expect(details.locator('.usage-summary')).toContainText('TTFT 125ms')
  await expect(details.locator('thead th').last()).toHaveText('TPS')
  await expect(details.locator('tbody tr[data-turn="1"] td').last()).toHaveText('—')
  await expect(details.locator('tbody tr[data-turn="2"] td').last()).toHaveText('25.0')
  await expect(details.locator('.usage-summary')).toContainText('TPS —')
  await settleLayout(page)
  const geometry = await details.evaluate(element => {
    const bounds = element.getBoundingClientRect()
    const table = element.querySelector('.usage-table-scroll')!
    return { x: bounds.x, y: bounds.y, right: bounds.right, bottom: bounds.bottom,
      width: innerWidth, height: innerHeight, overflow: element.scrollHeight - element.clientHeight,
      tableWidth: table.clientWidth, tableScrollWidth: table.scrollWidth }
  })
  expect(geometry.x).toBeGreaterThanOrEqual(0)
  expect(geometry.y).toBeGreaterThanOrEqual(0)
  expect(geometry.right).toBeLessThanOrEqual(geometry.width + 2)
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.height + 2)
  expect(geometry.overflow, 'Usage table must scroll within the bounded panel').toBeLessThanOrEqual(2)
  if (geometry.width < 800) expect(geometry.tableScrollWidth).toBeGreaterThan(geometry.tableWidth)
  await testInfo.attach('usage-table-layout', { body: await page.screenshot(), contentType: 'image/png' })
  await expect(page.locator('.messages')).not.toContainText(/(?:TPS|TTFT) (?:NaN|Infinity)/)
  await details.getByLabel('Filter model calls', { exact: true }).click()
  await page.locator('.ui-select-dropdown:visible').getByText('Failures', { exact: true }).click()
  const empty = details.locator('.ui-empty-description')
  await expect(empty).toHaveText('No matching model calls')
  await expect(details.locator('.usage-pagination')).toHaveCount(0)
  const emptyLayout = await details.evaluate(element => {
    const panel = element.getBoundingClientRect()
    const description = element.querySelector('.ui-empty-description')!.getBoundingClientRect()
    return { clipped: description.bottom - panel.bottom, overflow: element.scrollHeight - element.clientHeight }
  })
  expect(emptyLayout.clipped, 'Empty description must fit inside the usage panel').toBeLessThanOrEqual(2)
  expect(emptyLayout.overflow, 'Empty usage panel must not hide overflowing content').toBeLessThanOrEqual(2)
  await page.screenshot({ path: testInfo.outputPath('usage-empty.png') })
})
