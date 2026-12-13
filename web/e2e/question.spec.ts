import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'

test.use({ replyWithPrompt: true, questionTool: true })

test('a plain question is shown once and continues through the ordinary composer', async ({ page, vista }) => {
  await page.reload()
  const sender = page.locator('.sender-card .ui-sender-input')
  await sender.fill('Which person do you mean?')
  await sender.press('Enter')
  const reply = page.getByText('Mock reply: Which person do you mean?', { exact: true })
  await expect(reply).toHaveCount(1)
  await expect(page.locator('.question-form')).toHaveCount(0)
  const sessionId = new URL(page.url()).pathname.split('/').at(-1)!
  await expect.poll(async () => (await vista.api('/sessions')).find((session: { id: string }) => session.id === sessionId)?.pendingReply ?? null).toBeNull()
  await page.reload()
  await expect(reply).toHaveCount(1)
  await sender.fill('The writer I mentioned')
  await sender.press('Enter')
  await expect(page.getByText('Mock reply: The writer I mentioned', { exact: true })).toHaveCount(1)
  await expect.poll(() => vista.modelRequests.length).toBe(2)
  expect(vista.modelRequests[1]?.messages?.some(message => message.role === 'assistant' && message.content === 'Mock reply: Which person do you mean?')).toBe(true)
})

test('question submission preserves the displayed choice across a delayed recovery snapshot', { tag: '@responsive' }, async ({ page, vista }) => {
  const requestText = 'Ask me about the setup with context'
  const preface = 'The deployment location determines who can access the service.'
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const catalog = await vista.api('/models')
  await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({
    content: requestText, modelKey: catalog.default,
  }) })
  await expect.poll(async () => (await vista.api('/sessions')).find((item: { id: string }) => item.id === session.id)?.pendingReply?.kind).toBe('question')
  const snapshotPath = `/api/sessions/${session.id}/snapshot`
  const oldSnapshot = await vista.api(`/sessions/${session.id}/snapshot`)
  expect(oldSnapshot.messages.filter((item: { role: string }) => item.role === 'assistant').map((item: { content: string }) => item.content)).toEqual([preface])
  expect(oldSnapshot.session.manualModelKey).toBeTruthy()

  // Route entry now waits for an authoritative snapshot. Delay a later
  // recovery snapshot instead, while the verified form is already usable.
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const form = page.locator('.sender-card .question-form')
  await expect(form).toBeVisible()
  await expect(page.locator('article.assistant .markdown')).toHaveText(preface)
  const prompt = form.locator('.question-text')
  await expect(prompt.locator('ul > li')).toHaveCount(2)
  await expect(prompt.locator('strong')).toHaveText('keep existing settings')
  await expect(prompt.locator('code')).toHaveText('listenAddress')
  await expect(form.locator('.question-item')).toHaveAccessibleName('Where should the service run? Local: keep existing settings Remote: set listenAddress')
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
  await page.route(url => url.pathname === `/api/sessions/${session.id}/event-page` && url.searchParams.has('after'),
    route => route.fulfill({ status: 503, body: 'Read an authoritative snapshot' }), { times: 1 })
  let releaseSnapshot!: () => void
  const held = new Promise<void>(resolve => { releaseSnapshot = resolve })
  await page.route(url => url.pathname === snapshotPath, async route => {
    await held
    await route.fulfill({ json: oldSnapshot })
  }, { times: 1 })
  try {
    const recovering = page.waitForRequest(request => new URL(request.url()).pathname === snapshotPath)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await recovering
    await expect(form).toBeVisible()
    await expect(page.getByRole('button', { name: 'Reply with text', exact: true })).toHaveCount(0)
    await expect(page.locator('.sender-card .ui-sender-input')).toBeHidden()
    await expect(page.locator('.composer-model')).toHaveCount(0)
    await form.getByRole('radio', { name: 'Keep local', exact: true }).check()
    const responseOptions = page.getByRole('button', { name: 'Response options', exact: true })
    const panel = page.getByRole('dialog', { name: 'Response options', exact: true })
    await responseOptions.click()
    await expect(panel.getByRole('combobox', { name: 'Reasoning effort', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(form.getByRole('radio', { name: 'Keep local', exact: true })).toBeChecked()
    await form.getByRole('button', { name: 'Next question', exact: true }).click()
    await form.getByRole('checkbox', { name: 'Messages', exact: true }).check()
    await form.getByRole('button', { name: 'Next question', exact: true }).click()
    await form.getByRole('radio', { name: 'Better quality', exact: true }).check()
    const posted = page.waitForRequest(request => request.method() === 'POST'
      && new URL(request.url()).pathname === `/api/sessions/${session.id}/messages`)
    await form.getByRole('button', { name: 'Submit answers', exact: true }).click()
    expect((await posted).postDataJSON()).toMatchObject({ modelKey: catalog.default, questionReply: { callId: 'setup-question' } })
    releaseSnapshot()
    const prompt = oldSnapshot.messages.find((message: { role: string; content: string }) => message.role === 'user' && message.content === requestText)
    expect(prompt).toBeDefined()
    await scrollToConversationEntry(page, `.message-row[data-timeline-sequence="${prompt.sequence}"]`)
    await expect(page.locator('article.user .markdown').filter({ hasText: requestText })).toHaveCount(1)
    await expect(form).toHaveCount(0)
    await expect(page.locator('.composer-model')).toHaveCount(0)
    await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
    await expect(page.locator('article.assistant .markdown').filter({ hasText: 'Mock reply:' })).toBeInViewport()
    await expect.poll(() => vista.modelRequests.length).toBe(2)
    const results = vista.modelRequests[1]!.messages!.filter(message => message.role === 'tool' && message.tool_call_id === 'setup-question')
    expect(results).toHaveLength(1)
    expect(results[0]!.content).toContain('Better quality')
  } finally { releaseSnapshot() }
})

test('question choices persist across reload and resume with selected answers', async ({ page, vista }, testInfo) => {
  await page.reload()
  const sender = page.locator('.sender-card .ui-sender-input')
  await sender.fill('Ask me about the setup')
  await sender.press('Control+Enter')
  const form = page.locator('.sender-card .question-form')
  await expect(form).toBeVisible()
  await expect(page.locator('article.assistant .markdown')).toHaveCount(0)
  const runId = await form.getAttribute('data-run-id')
  expect(runId).toBeTruthy()
  const sessionId = new URL(page.url()).pathname.split('/').at(-1)!

  await page.reload()
  await expect(form).toHaveAttribute('data-run-id', runId!)
  await expect(page.locator('article.assistant .markdown')).toHaveCount(0)
  await expect(form.locator('.question-item')).toHaveCount(1)
  await expect(form.getByRole('tab')).toHaveCount(3)
  await expect(form.getByRole('tab', { name: 'Deployment', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(form.getByRole('button', { name: 'Previous question', exact: true })).toBeDisabled()
  const next = form.getByRole('button', { name: 'Next question', exact: true })
  const submit = form.getByRole('button', { name: 'Submit answers', exact: true })
  await expect(submit).toHaveCount(0)
  const deployment = form.locator('[data-question-index="0"]')
  await deployment.getByRole('radio', { name: 'Remote host', exact: true }).check()
  await deployment.getByRole('radio', { name: 'Keep local', exact: true }).check()
  await expect(deployment.getByRole('radio', { name: 'Remote host', exact: true })).not.toBeChecked()
  await expect(form.getByRole('tab', { name: 'Deployment', exact: true })).toHaveAttribute('data-answered', 'true')
  await next.click()
  const scope = form.locator('[data-question-index="1"]')
  await expect(scope).toBeVisible()
  await expect(deployment).toHaveCount(0)
  await scope.getByRole('checkbox', { name: 'Messages', exact: true }).check()
  await scope.getByRole('checkbox', { name: 'Sessions', exact: true }).check()
  await next.click()
  const priority = form.locator('[data-question-index="2"]')
  await priority.getByRole('radio', { name: 'Type your own answer', exact: true }).check()
  await expect(submit).toBeDisabled()
  await priority.getByRole('textbox', { name: 'Your answer: What should the implementation prioritize?', exact: true }).fill('Make keyboard navigation predictable')
  await expect(submit).toBeEnabled()
  await page.reload()
  await expect(form).toHaveAttribute('data-run-id', runId!)
  await expect(form.locator('.question-item')).toHaveCount(1)
  await expect(form.getByRole('tab', { name: 'Priority', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(priority.getByRole('textbox', { name: 'Your answer: What should the implementation prioritize?', exact: true })).toHaveValue('Make keyboard navigation predictable')
  await expect(submit).toBeEnabled()
  await form.getByRole('button', { name: 'Previous question', exact: true }).click()
  await expect(scope.getByRole('checkbox', { name: 'Messages', exact: true })).toBeChecked()
  await expect(scope.getByRole('checkbox', { name: 'Sessions', exact: true })).toBeChecked()
  await form.getByRole('button', { name: 'Previous question', exact: true }).click()
  await expect(deployment.getByRole('radio', { name: 'Keep local', exact: true })).toBeChecked()

  // Long question descriptions must wrap inside the answer composer on small screens.
  const geometry = await form.evaluate(element => {
    const box = element.getBoundingClientRect()
    return {
      left: box.left, right: box.right, viewportWidth: innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      overflow: [...element.querySelectorAll('.question-item, .question-option')].map(item => ({
        width: item.clientWidth, scrollWidth: item.scrollWidth,
      })),
    }
  })
  expect(geometry.left).toBeGreaterThanOrEqual(-1)
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1)
  expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewportWidth + 2)
  for (const item of geometry.overflow) expect(item.scrollWidth).toBeLessThanOrEqual(item.width + 2)
  await deployment.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('question-options.png'), animations: 'disabled' })
  await form.getByRole('tab', { name: 'Priority', exact: true }).click()
  await expect(priority.getByRole('textbox', { name: 'Your answer: What should the implementation prioritize?', exact: true })).toHaveValue('Make keyboard navigation predictable')
  await expect(submit).toBeEnabled()

  const requestPromise = page.waitForRequest(request => request.method() === 'POST'
    && new URL(request.url()).pathname === `/api/sessions/${sessionId}/messages`
    && !!request.postDataJSON()?.questionReply)
  await submit.click()
  const answerRequest = (await requestPromise).postDataJSON()
  expect(answerRequest.questionReply).toEqual({ runId, callId: 'setup-question', answers: [
    { options: ['Keep local'] },
    { options: ['Messages', 'Sessions'] },
    { options: [], text: 'Make keyboard navigation predictable' },
  ] })
  await expect(form).toHaveCount(0)
  const submitted = page.locator('article.question-reply .markdown')
  await expect(submitted).toContainText('Where should the service run?')
  await expect(submitted).toContainText('Keep local')
  await expect.poll(() => page.evaluate(key => [sessionStorage.getItem(key), sessionStorage.getItem(key + ':index')], `vista-question:${sessionId}:${runId}:setup-question`)).toEqual([null, null])
  await expect(page.locator('article.assistant .markdown').filter({ hasText: 'Mock reply:' })).toContainText('Make keyboard navigation predictable')
  await expect.poll(() => vista.modelRequests.length).toBe(2)
  const replay = vista.modelRequests[1]!.messages!
  const calls = replay.flatMap(message => message.tool_calls || [])
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ id: 'setup-question', function: { name: 'question' } })
  expect(JSON.parse(calls[0]!.function.arguments).questions).toHaveLength(3)
  const results = replay.filter(message => message.role === 'tool' && message.tool_call_id === 'setup-question')
  expect(results).toHaveLength(1)
  expect(replay.filter(message => message.role === 'user')).toHaveLength(1)
  const deliveredAnswer = results[0]!.content
  expect(typeof deliveredAnswer).toBe('string')
  for (const text of [
    'Where should the service run?', 'Keep local', 'Which parts should this change include?',
    'Messages', 'Sessions', 'What should the implementation prioritize?', 'Make keyboard navigation predictable',
  ]) expect(deliveredAnswer).toContain(text)
  expect(deliveredAnswer).not.toContain('Remote host')
  expect(deliveredAnswer).not.toContain('Provider settings')
  expect(deliveredAnswer).not.toContain('Answer:')

  const duplicate = await fetch(`${vista.origin}/api/sessions/${sessionId}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: vista.origin }, body: JSON.stringify(answerRequest),
  })
  expect(duplicate.status).toBe(409)
  expect(vista.modelRequests).toHaveLength(2)
  await page.reload()
  await expect(form).toHaveCount(0)
  await expect(page.locator('article.assistant .markdown').filter({ hasText: 'Mock reply:' })).toContainText('Make keyboard navigation predictable')
})

test('question tabs switch one panel at a time with keyboard navigation and reduced motion', async ({ page, vista }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.reload()
  const sender = page.locator('.sender-card .ui-sender-input')
  await sender.fill('Ask me about the setup')
  await sender.press('Control+Enter')
  const form = page.locator('.sender-card .question-form')
  const deployment = form.getByRole('tab', { name: 'Deployment', exact: true })
  const scope = form.getByRole('tab', { name: 'Scope', exact: true })
  const priority = form.getByRole('tab', { name: 'Priority', exact: true })
  await expect(deployment).toBeVisible()
  await form.evaluate(element => {
    element.setAttribute('data-max-panels', String(element.querySelectorAll('.question-item').length))
    const observer = new MutationObserver(() => element.setAttribute('data-max-panels', String(Math.max(
      Number(element.getAttribute('data-max-panels')), element.querySelectorAll('.question-item').length,
    ))))
    observer.observe(element, { childList: true, subtree: true })
  })
  await deployment.focus()
  await deployment.press('ArrowRight')
  await expect(scope).toBeFocused()
  await expect(form.locator('[data-question-index="1"]')).toBeVisible()
  await scope.press('End')
  await expect(priority).toBeFocused()
  await expect(form.locator('[data-question-index="2"]')).toBeVisible()
  await expect(form.getByRole('button', { name: 'Submit answers', exact: true })).toBeDisabled()
  await priority.press('Home')
  await expect(deployment).toBeFocused()
  await expect(form.locator('[data-question-index="0"]')).toBeVisible()
  await deployment.press('ArrowLeft')
  await expect(priority).toBeFocused()
  await expect(form.locator('[data-question-index="2"]')).toBeVisible()
  await form.getByRole('button', { name: 'Previous question', exact: true }).click()
  await expect(form.locator('[data-question-index="1"] .question-text')).toBeFocused()

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await deployment.click()
  await expect(form.locator('[data-question-index="0"]')).toBeVisible()
  await expect.poll(() => deployment.evaluate(element => getComputedStyle(element).transitionProperty)).toBe('none')
  await priority.click()
  await expect(form.locator('[data-question-index="2"]')).toBeVisible()
  await expect(form).toHaveAttribute('data-max-panels', '1')
  await expect(form.locator('.question-item')).toHaveCount(1)
  expect(vista.modelRequests).toHaveLength(1)
})

test('an ordinary message from another client replaces a pending question and rejects its stale form', async ({ page, vista }) => {
  await page.reload()
  const sender = page.locator('.sender-card .ui-sender-input')
  await sender.fill('Ask me about the setup')
  await sender.press('Enter')
  const form = page.locator('.sender-card .question-form')
  await expect(form).toBeVisible()
  const runId = await form.getAttribute('data-run-id')
  const sessionId = new URL(page.url()).pathname.split('/').at(-1)!
  await expect(page.getByRole('button', { name: 'Reply with text', exact: true })).toHaveCount(0)
  await vista.api(`/sessions/${sessionId}/messages`, {
    method: 'POST', body: JSON.stringify({ content: 'Skip those choices and use my text' }),
  })
  await expect(form).toHaveCount(0)
  await expect(page.locator('article.assistant .markdown').filter({ hasText: 'Mock reply:' })).toHaveText('Mock reply: Skip those choices and use my text')
  const stale = await fetch(`${vista.origin}/api/sessions/${sessionId}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: vista.origin },
    body: JSON.stringify({ questionReply: { runId, answers: [
      { options: ['Keep local'] }, { options: ['Messages'] }, { options: ['Fast response'] },
    ] } }),
  })
  expect(stale.status).toBe(409)
  expect(vista.modelRequests).toHaveLength(2)
  const replay = vista.modelRequests[1]!.messages!
  const unanswered = replay.find(message => message.role === 'tool' && message.tool_call_id === 'setup-question')
  expect(JSON.parse(String(unanswered?.content))).toMatchObject({ status: 'unanswered' })
  expect(replay.at(-1)).toMatchObject({ role: 'user', content: 'Skip those choices and use my text' })
})
