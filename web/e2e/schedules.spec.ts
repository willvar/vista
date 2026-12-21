import { test, expect } from './fixtures'

test.use({ replyWithPrompt: true, timezoneId: 'Asia/Hong_Kong' })

test('scheduled task UI sends a plain message into a new session and updates the subscribed list', { tag: '@responsive' }, async ({ page, vista }, info) => {
  let snapshots = 0
  page.on('request', request => { if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/schedules') snapshots++ })
  await page.goto(vista.origin)
  if (info.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
  const sidebar = page.locator('.sidebar-navigation')
  await expect(sidebar.getByRole('button', { name: 'Scheduled tasks', exact: true })).toHaveCount(0)
  await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.locator('.settings-nav').getByRole('link', { name: 'Scheduled tasks', exact: true }).click()
  await expect(page).toHaveURL(/\/settings\/schedules$/)
  const panel = page.locator('.schedules-content')
  await expect(panel.getByText('No scheduled tasks yet.')).toBeVisible()
  const create = page.locator('.settings-page .workspace-modal-header .ui-modal-header-actions').getByRole('button', { name: 'New scheduled task', exact: true })
  await expect(create).toHaveAttribute('title', 'New scheduled task')
  await expect(panel.getByRole('button', { name: 'New scheduled task', exact: true })).toHaveCount(0)
  await create.click()
  await expect(page).toHaveURL(url => url.searchParams.get('layer') === 'schedule-editor:')
  const editor = page.getByRole('dialog', { name: 'New scheduled task', exact: true })
  const warmPreview = editor.getByRole('status')
  await expect(editor).toHaveAttribute('data-scope', 'dialog')
  await expect(editor.getByLabel('Task name')).toHaveAttribute('data-scope', 'field')
  await expect(editor.getByRole('combobox', { name: 'Schedule', exact: true })).toHaveAttribute('data-scope', 'combobox')
  await expect(editor.getByLabel('Time zone', { exact: true })).toHaveCount(0)
  await editor.getByLabel('Task name').fill('Daily report')
  await editor.getByLabel('Message to send').fill('Review the project release notes.')
  const seconds = editor.getByRole('spinbutton', { name: 'Second', exact: true })
  await expect(seconds).toHaveValue('0')
  await seconds.fill('60')
  await expect(warmPreview).toContainText('minutes and seconds 0–59')
  await expect(editor.getByRole('button', { name: 'Save and enable' })).toBeDisabled()
  await seconds.fill('15')
  await expect(warmPreview).toContainText('09:00:15')
  const submit = editor.getByRole('button', { name: 'Save and enable' })
  await expect(submit).toBeInViewport({ ratio: 1 })
  await submit.click()
  await expect(editor).toHaveCount(0)
  await expect(page).toHaveURL(/\/settings\/schedules$/)
  const row = panel.locator('.schedule-row').filter({ hasText: 'Daily report' })
  await expect(row).toBeVisible()
  await expect(create).toBeInViewport({ ratio: 1 })
  expect(await vista.api('/sessions')).toEqual([])
  expect(vista.modelRequests).toHaveLength(0)
  const initial = (await vista.api('/schedules')).items[0]
  expect(initial.modelKey).toBe('')
  expect(initial.rule).toEqual({ kind: 'daily', time: '09:00:15', timezone: 'Asia/Hong_Kong' })
  expect(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(initial.nextAt)).toBe('09:00:15')
  expect(initial).not.toHaveProperty('prompt')
  const toast = page.locator('.ui-result-toast:visible')
  const toggle = row.getByRole('switch', { name: 'Enable schedule for Daily report', exact: true })
  await expect(toggle).toBeChecked()
  await expect(row.locator('.settings-card-tag')).toHaveText('Every day 09:00:15')
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(row.locator('.settings-card-tag')).toHaveText('Every day 09:00:15')
  await expect(row.getByText('Schedule paused')).toBeVisible()
  await expect(toast).toHaveText('Schedule paused')
  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect(row.getByText('Schedule paused')).toHaveCount(0)
  await expect(toast).toHaveText('Schedule resumed')
  await row.getByRole('button', { name: 'Run now' }).click()
  await expect(toast).toHaveText('Scheduled run queued')
  await expect(row.getByText('Latest run: succeeded', { exact: true })).toBeVisible()
  expect((await vista.api('/schedules')).items[0].nextAt).toBe(initial.nextAt)
  expect(snapshots).toBe(1)
  const [scheduled] = await vista.api('/sessions?open=true')
  expect(scheduled.open).toBe(true)
  expect(scheduled.latestReplySequence).toBeGreaterThan(scheduled.readSequence ?? 0)
  await row.getByRole('button', { name: 'Run history' }).click()
  await expect(create).toHaveCount(0)
  const historyURL = page.url()
  const resultRead = page.waitForResponse(response => response.request().method() === 'GET' && /\/history\/[^/]+\/result$/.test(new URL(response.url()).pathname))
  await panel.getByRole('button', { name: 'View result', exact: true }).click()
  expect((await resultRead).ok()).toBe(true)
  const result = page.getByRole('dialog', { name: 'Run result', exact: true })
  await expect(result.locator('.markdown')).toHaveText('Mock reply: Review the project release notes.')
  await expect(result.getByRole('button', { name: 'Open original conversation', exact: true })).toBeVisible()
  await expect.poll(() => result.evaluate(el => el.contains(document.activeElement))).toBe(true)
  await page.screenshot({ path: info.outputPath('schedule-run-result.png'), animations: 'disabled' })
  const resultURL = page.url()
  await page.goBack()
  await expect(result).toBeHidden()
  await expect(page).toHaveURL(historyURL)
  await page.goForward()
  await expect(result.locator('.markdown')).toHaveText('Mock reply: Review the project release notes.')
  await expect(page).toHaveURL(resultURL)
  await page.reload()
  await expect(result.locator('.markdown')).toHaveText('Mock reply: Review the project release notes.')
  await result.getByRole('button', { name: 'Open original conversation', exact: true }).click()
  await expect(page).toHaveURL(/\/sessions\/[^/?]+\?history=1$/)
  const prompt = 'Review the project release notes.'
  // During first paint the prompt may be in the timeline or in its read-only
  // recent-message reference. This test owns navigation, not scroll gestures.
  const visiblePrompt = page.locator('.messages article.user').filter({ hasText: prompt }).or(
    page.getByRole('button', { name: 'View sent message', exact: true }).and(page.locator(`[aria-description="${prompt}"]`)))
  await expect(visiblePrompt.first()).toBeVisible()
  await expect(page.locator('article.assistant')).toContainText('Review the project release notes.')
  const sessions = await vista.api('/sessions')
  expect(sessions).toHaveLength(1)
  expect(sessions[0].open).toBe(true)
  const posted = await vista.api(`/sessions/${sessions[0].id}/messages`)
  expect(posted.filter((message: { role: string }) => message.role === 'user').map((message: { content: string }) => message.content)).toEqual([prompt])
  await page.reload()
  await expect(page.locator('article.assistant')).toContainText('Review the project release notes.')
  expect((await vista.api('/sessions'))[0].open).toBe(true)
  const composer = page.locator('.sender-card textarea')
  await expect(composer).toBeEnabled()
  await composer.fill('Follow up in this conversation.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('article.assistant').last()).toContainText('Follow up in this conversation.')
  expect(await vista.api('/sessions')).toHaveLength(1)
  expect((await vista.api(`/schedules/${initial.id}/history`)).items).toHaveLength(1)
  const sent = vista.modelRequests.flatMap(request => request.messages ?? []).filter(message => message.role === 'user')
  expect(sent.map(message => message.content)).toContain('Review the project release notes.')
})

test('schedule editor follows Back and Forward, and changing a rule preserves its saved zone', async ({ page, vista }) => {
  // The browser is in Hong Kong, but this task was created in New York.
  const plan = await vista.api('/schedules', { method: 'POST', body: JSON.stringify({
    name: 'Weekly review', prompt: 'Review the previous week.', rule: { kind: 'weekly', time: '10:00', weekday: 0, timezone: 'America/New_York' },
  }) })
  await page.goto(`${vista.origin}/schedules`)
  await expect(page).toHaveURL(/\/settings\/schedules$/)
  const panel = page.locator('.schedules-content')
  await expect(panel.locator('.settings-card-tag')).toHaveText('Every Sun at 10:00 · America/New_York')
  const edit = panel.getByRole('button', { name: 'Edit', exact: true })
  await edit.click()
  const editor = page.getByRole('dialog', { name: 'Edit', exact: true })
  await expect(editor.getByLabel('Task name')).toHaveValue('Weekly review')
  await expect(editor.getByRole('combobox', { name: 'Day of the week' })).toHaveValue('Sunday')
  await expect(page).toHaveURL(url => url.searchParams.get('layer') === `schedule-editor:${plan.id}`)
  await page.goBack()
  await expect(editor).toHaveCount(0)
  await expect(edit).toBeInViewport()
  await page.goForward()
  await expect(editor.getByRole('spinbutton', { name: 'Hour', exact: true })).toHaveValue('10')
  await expect(editor.getByRole('spinbutton', { name: 'Second', exact: true })).toHaveValue('0')
  await page.reload()
  await expect(editor.getByRole('spinbutton', { name: 'Hour', exact: true })).toHaveValue('10')
  await expect(editor.getByRole('spinbutton', { name: 'Second', exact: true })).toHaveValue('0')
  await expect(editor.getByLabel('Time zone', { exact: true })).toHaveCount(0)
  const kind = editor.getByRole('combobox', { name: 'Schedule', exact: true })
  await kind.click()
  await page.getByRole('option', { name: 'Once', exact: true }).click()
  const time = editor.getByLabel('Time', { exact: true })
  await expect(time).not.toHaveAttribute('type', 'datetime-local')
  await time.fill('2000-01-01 09:00:00')
  await expect(editor.getByRole('status')).toContainText('choose a time in the future')
  await expect(editor.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  await kind.click()
  await page.getByRole('option', { name: 'At a fixed interval', exact: true }).click()
  const minutes = editor.getByRole('spinbutton', { name: 'Interval in minutes' })
  await expect(minutes).toHaveAttribute('data-scope', 'number-input')
  await minutes.fill('90')
  await expect(editor.getByRole('status')).toContainText('Next run:')
  await editor.getByRole('button', { name: 'Save changes' }).click()
  await expect(editor).toHaveCount(0)
  await expect(panel.locator('.settings-card-tag')).toHaveText('Every 90 min')
  expect((await vista.api(`/schedules/${plan.id}`)).rule).toEqual({ kind: 'interval', minutes: 90, timezone: 'America/New_York' })
  expect(await vista.api('/sessions')).toEqual([])
})

test('one-time tasks enter or pick date and time to the second in one layer', { tag: '@responsive' }, async ({ page, vista, hasTouch }) => {
  let previews = 0
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/schedules/preview') previews++ })
  await page.goto(`${vista.origin}/settings/schedules?layer=schedule-editor:`)
  const editor = page.getByRole('dialog', { name: 'New scheduled task', exact: true })
  await editor.getByLabel('Task name').fill('Later once')
  await editor.getByLabel('Message to send').fill('Run this once.')
  await editor.getByRole('combobox', { name: 'Schedule', exact: true }).click()
  await page.getByRole('option', { name: 'Once', exact: true }).click()
  const input = editor.getByLabel('Time', { exact: true })
  const preview = editor.getByRole('status')
  const save = editor.getByRole('button', { name: 'Save and enable' })
  await input.fill('2090-02-30 09:30:15')
  await expect(preview).toContainText('YYYY-MM-DD HH:mm:ss')
  await expect(save).toBeDisabled()
  await input.fill('2090-05-20 09:30:15')
  await expect(preview).toContainText('09:30:15')
  const beforeDraft = previews

  const trigger = editor.getByRole('button', { name: 'Choose date and time', exact: true })
  const open = () => hasTouch ? trigger.tap() : trigger.press('Enter')
  const panel = page.locator('.schedule-date-panel')
  const day = panel.locator('.schedule-day[data-value="2090-05-21"]')
  const seconds = panel.getByRole('spinbutton', { name: 'Second', exact: true })
  await open()
  await expect(seconds).toHaveValue('15')
  await expect(day).toBeVisible()
  await panel.getByRole('button', { name: 'Next month', exact: true }).click()
  await expect(panel.locator('.schedule-day[data-value="2090-06-21"]')).toBeVisible()
  await panel.getByRole('button', { name: 'Previous month', exact: true }).click()
  await day.click()
  await expect(panel).toBeVisible()
  await seconds.fill('42')
  await expect(input).toHaveValue('2090-05-20 09:30:15')
  expect(previews).toBe(beforeDraft)
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(input).toHaveValue('2090-05-20 09:30:15')
  await open()
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(editor).toBeVisible()
  await open()
  await day.click()
  await expect(seconds).toHaveValue('15')
  await seconds.fill('42')
  await panel.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(input).toHaveValue('2090-05-21 09:30:42')
  await expect(preview).toContainText('09:30:42')
  expect(previews).toBe(beforeDraft + 1)
  expect((await vista.api('/schedules')).items).toEqual([]) // Applying is not saving.
  await save.click()
  await expect(editor).toHaveCount(0)
  const [saved] = (await vista.api('/schedules')).items
  expect(saved.rule).toEqual({ kind: 'once', at: '2090-05-21T09:30:42', timezone: 'Asia/Hong_Kong' })
  expect(saved.nextAt).toBe(Date.parse('2090-05-21T01:30:42Z'))
  await expect(page.locator('.schedule-row .settings-card-tag')).toHaveText('Once 2090-05-21 09:30:42')
})

test('legacy scheduled-task link preserves the Profile, editor layer and hash', async ({ page, vista }) => {
  const profile = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Schedule settings' }) })
  const prefix = `/workspaces/${profile.id}`
  const layer = 'schedule-editor:'
  await page.goto(`${vista.origin}${prefix}/schedules?layer=${encodeURIComponent(layer)}#entry`)
  await expect(page).toHaveURL(url => url.origin === vista.origin && url.pathname === `${prefix}/settings/schedules` && url.searchParams.get('layer') === layer && url.hash === '#entry')
  await expect(page.getByRole('dialog', { name: 'New scheduled task', exact: true })).toBeVisible()
})

test('native restart activates due work in a named workspace without a client opening it', async ({ vista }) => {
  const profile = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Night shift' }) })
  const scoped = `/workspaces/${profile.id}/api`
  const call = async (path: string, body?: object) => {
    const result = await fetch(vista.origin + scoped + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    if (!result.ok) throw Error(`${path}: ${result.status} ${await result.text()}`)
    return result.json()
  }
  await call('/provider-config', { name: 'Night shift model', provider: 'openai-chat', providerId: 'custom', baseUrl: vista.modelEndpoint, credentialMode: 'bearer', apiKey: 'test-key', ids: [vista.modelId] })
  const note = 'This message comes from the Night shift task.'
  const at = new Date(Date.now() + 4_000).toISOString().slice(0, 19)
  const plan = await call('/schedules', { name: 'Night shift', prompt: note, rule: { kind: 'once', timezone: 'UTC', at } })
  const before = (await vista.api('/status')).instanceId
  await vista.restart()
  expect((await vista.api('/status')).instanceId).not.toBe(before)
  // Reading the scoped API before this assertion would open the Profile and
  // thus fail to test headless bootstrap. The stub sees the actual dispatch.
  await expect.poll(() => vista.modelRequests.some(request => request.messages?.some(message => message.role === 'user' && message.content === note)), { timeout: 15_000 }).toBe(true)
  await expect.poll(async () => (await call(`/schedules/${plan.id}/history`)).items.map((run: { state: string }) => run.state)).toEqual(['succeeded'])
  expect((await vista.api('/schedules')).items).toEqual([])
  expect(await vista.api('/sessions')).toEqual([])
})

const post = (body: object) => ({ method: 'POST', body: JSON.stringify(body) })
const periodic = { kind: 'interval', minutes: 60, timezone: 'UTC' }

const modelGuidance = 'Connect or enable a conversation model in Service connections to run scheduled tasks.'

test.describe('scheduled task model availability', () => {
  test.use({ configuredProvider: false })

  test('new tasks need an available model and keep the form when one is connected', { tag: '@responsive' }, async ({ page, vista }) => {
    expect((await vista.api('/models')).models).toEqual([])
    await page.goto(vista.origin + '/settings/schedules')
    await page.locator('.settings-page .workspace-modal-header .ui-modal-header-actions')
      .getByRole('button', { name: 'New scheduled task', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'New scheduled task', exact: true })
    const picker = editor.getByRole('combobox', { name: 'Model', exact: true })
    const save = editor.getByRole('button', { name: 'Save and enable', exact: true })
    await editor.getByLabel('Task name').fill('Plan after connecting')
    await editor.getByLabel('Message to send').fill('Check the plan.')
    await expect(editor.locator('.schedule-preview')).toContainText('Next run:')
    await expect(save).toBeDisabled()
    await expect(editor.getByText(modelGuidance, { exact: true })).toBeVisible()
    await expect(picker).toHaveCount(0)
    expect((await vista.api('/schedules')).items).toEqual([])

    await vista.api('/provider-config', post({
      name: 'Task model', provider: 'openai-chat', providerId: 'custom', baseUrl: vista.modelEndpoint,
      credentialMode: 'bearer', apiKey: 'test-key', ids: [vista.modelId],
    }))
    await expect(picker).toBeEnabled()
    await expect(editor.getByText(modelGuidance, { exact: true })).toHaveCount(0)
    await expect(editor.getByLabel('Task name')).toHaveValue('Plan after connecting')
    await expect(editor.getByLabel('Message to send')).toHaveValue('Check the plan.')
    await picker.click()
    const modelOptions = page.locator('.ui-select-dropdown:visible .ui-select-item-option').filter({ hasNotText: 'Use the default model at run time' })
    await expect(modelOptions).toHaveCount(1)
    await modelOptions.click()
    await expect(save).toBeEnabled()
    await save.click()
    await expect(editor).toHaveCount(0)
    const [saved] = (await vista.api('/schedules')).items
    const [model] = (await vista.api('/models')).models
    expect(saved).toMatchObject({ name: 'Plan after connecting', enabled: true, modelKey: model.key })
  })

  test('a task with an unavailable saved model can still be edited without changing the model', async ({ page, vista }) => {
    const plan = await vista.api('/schedules', post({ name: 'Saved plan', prompt: 'Read the notes.', rule: periodic, modelKey: 'previous-model' }))
    await page.goto(`${vista.origin}/settings/schedules?layer=schedule-editor:${plan.id}`)
    const editor = page.getByRole('dialog', { name: 'Edit', exact: true })
    await expect(editor.getByText(modelGuidance, { exact: true })).toBeVisible()
    await expect(editor.getByText('Model: previous-model', { exact: true })).toBeVisible()
    await expect(editor.getByRole('combobox', { name: 'Model', exact: true })).toHaveCount(0)
    await editor.getByLabel('Task name').fill('Renamed plan')
    await editor.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(editor).toHaveCount(0)
    expect(await vista.api(`/schedules/${plan.id}`)).toMatchObject({ name: 'Renamed plan', modelKey: 'previous-model' })
  })
})

test('run history shows an empty state only after a successful read', { tag: '@responsive' }, async ({ page, vista }) => {
  const plan = await vista.api('/schedules', post({ name: 'History check', prompt: 'Read the notes.', rule: periodic }))
  let reads = 0
  let failFirst!: () => void
  const first = new Promise<void>(resolve => { failFirst = resolve })
  await page.route(`**/api/schedules/${plan.id}/history`, async route => {
    if (++reads !== 1) return route.continue()
    await first
    return route.fulfill({ status: 503, body: 'Run history is temporarily unavailable' })
  })
  try {
    await page.goto(vista.origin + '/settings/schedules')
    const panel = page.locator('.schedules-content')
    await panel.getByRole('button', { name: 'Run history', exact: true }).click()
    const empty = panel.getByText('This task has not run yet.', { exact: true })
    const alert = panel.getByRole('alert')
    const address = page.url()
    await expect.poll(() => reads).toBe(1)
    await expect(panel.getByText('Loading…', { exact: true })).toBeVisible()
    await expect(empty).toHaveCount(0)
    failFirst()
    await expect(alert).toContainText('Run history is temporarily unavailable')
    await expect(empty).toHaveCount(0)
    await panel.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(empty).toBeVisible()
    await expect(alert).toHaveCount(0)
    await expect(page).toHaveURL(address)
    expect(reads).toBe(2)
    expect(vista.modelRequests).toHaveLength(0)
  } finally { failFirst() }
})

test('scheduled task list distinguishes a failed read from an empty snapshot', async ({ page, vista }) => {
  let reads = 0
  let available = false
  await page.route('**/api/schedules', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    reads++
    if (available) return route.continue()
    return route.fulfill({ status: 503, body: 'Scheduled tasks are temporarily unavailable' })
  })
  try {
    await page.goto(vista.origin + '/settings/schedules')
    const panel = page.locator('.schedules-content')
    const empty = panel.getByText('No scheduled tasks yet.', { exact: true })
    await expect(panel.getByRole('alert')).toContainText('Scheduled tasks are temporarily unavailable')
    await expect(empty).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'New scheduled task', exact: true })).toBeEnabled()
    available = true
    await panel.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(empty).toBeVisible()
    await expect(panel.getByRole('alert')).toHaveCount(0)
    expect(reads).toBeGreaterThanOrEqual(2)
  } finally { available = true }
})

test('a crashed scheduled Worker leaves its conversation open without replaying the trigger', async ({ vista }) => {
  const note = 'Hold this scheduled reply for the crash check.'
  const plan = await vista.api('/schedules', post({ name: 'Crash check', prompt: note, rule: periodic }))
  const release = vista.pauseModelReplies()
  try {
    await vista.api(`/schedules/${plan.id}/run-now`, post({ requestId: 'ddc3b8cc-badf-490d-90aa-a96f4c78f393' }))
    await expect.poll(() => vista.modelRequests.some(request => request.messages?.some(message => message.role === 'user' && message.content === note))).toBe(true)
    const { latest } = (await vista.api('/schedules')).items[0]
    expect(latest.state).toBe('running')
    const status = await vista.api('/status')
    const worker = status.workerMetrics.find((item: { sessionId: string }) => item.sessionId === latest.sessionId)
    expect(worker?.pid).toBeGreaterThan(1)
    expect(worker.pid).not.toBe(status.pid)
    process.kill(worker.pid, 'SIGKILL') // An isolated fixture Worker, never the running user's instance.
    await expect.poll(async () => (await vista.api('/schedules')).items[0].latest.state).toBe('interrupted')
    await vista.restart()
    const recovered = (await vista.api('/schedules')).items[0]
    expect(recovered.enabled).toBe(true)
    expect(recovered.latest.sessionId).toBe(latest.sessionId)
    expect((await vista.api(`/sessions/${latest.sessionId}/checkpoint`)).session.open).toBe(true)
    expect((await vista.api(`/schedules/${plan.id}/history`)).items).toHaveLength(1)
    expect(vista.modelRequests.filter(request => request.messages?.some(message => message.role === 'user' && message.content === note))).toHaveLength(1)
  } finally { release() }
})

test.describe('scheduled questions', () => {
  test.use({ questionTool: true })

  test('an unanswered question belongs to the conversation and does not pause the plan', async ({ vista }) => {
    const plan = await vista.api('/schedules', post({ name: 'Question', prompt: 'Ask me about the setup', rule: periodic }))
    const item = async () => (await vista.api('/schedules')).items[0]
    await vista.api(`/schedules/${plan.id}/run-now`, post({ requestId: '65e98967-e3ab-456c-9f21-c1ec51be734c' }))
    await expect.poll(async () => (await item()).latest?.state).toBe('succeeded')
    const waiting = await item()
    expect(waiting.enabled).toBe(true)
    const session = waiting.latest.sessionId
    const checkpoint = async () => (await vista.api(`/sessions/${session}/checkpoint`)).session
    expect(await checkpoint()).toMatchObject({ open: true, pendingReply: { kind: 'question' } })
    await vista.api(`/schedules/${plan.id}/run-now`, post({ requestId: '7e0527e1-b7c4-40eb-8d7d-efa159fa8be9' }))
    await expect.poll(async () => (await item()).latest?.sessionId).not.toBe(session)
    await vista.api(`/sessions/${session}/messages`, post({ content: 'Use the source folder' }))
    await expect.poll(async () => (await checkpoint()).latestRunStatus).toBe('succeeded')
    expect(await checkpoint()).toMatchObject({ open: true })
    expect((await checkpoint()).pendingReply).toBeFalsy()
    expect((await vista.api(`/schedules/${plan.id}/history`)).items).toHaveLength(2)
  })
})

test.describe('scheduled background work', () => {
  test.use({ backgroundProcess: true })

  test('background work survives the scheduled reply until an ordinary conversation close', async ({ vista }) => {
    const plan = await vista.api('/schedules', post({ name: 'Background', prompt: 'Start process', rule: periodic }))
    const item = async () => (await vista.api('/schedules')).items[0]
    await vista.api(`/schedules/${plan.id}/run-now`, post({ requestId: '73651c35-d798-4ec0-aacd-af76e331229f' }))
    await expect.poll(async () => (await item()).latest?.state).toBe('succeeded')
    const executed = (await item()).latest.sessionId
    const read = () => vista.api(`/sessions/${executed}/jobs`)
    expect((await read()).map((job: { status: string }) => job.status)).toEqual(['running'])
    expect((await vista.api(`/sessions/${executed}/checkpoint`)).session.open).toBe(true)
    await vista.api(`/sessions/${executed}/close`, { method: 'POST' })
    await expect.poll(async () => (await read()).map((job: { status: string }) => job.status)).not.toContain('running')
    await expect.poll(async () => (await vista.api('/status')).workerMetrics.some((entry: { sessionId: string }) => entry.sessionId === executed)).toBe(false)
  })
})

test('schedule cards keep timed, queued and blocked actions aligned on narrow screens', { tag: '@responsive' }, async ({ page, vista }) => {
  const snapshot = await vista.api('/schedules')
  const rule = { kind: 'weekly', weekday: 5, time: '17:30:00', timezone: 'Asia/Hong_Kong' }
  const plan = { id: 'queued', revision: 1, name: 'Report'.repeat(30), rule, modelKey: '', nextAt: Date.UTC(2090, 1, 3), enabled: true }
  const items = [
    { ...plan, latest: { state: 'queued', id: 'first' } },
    { ...plan, id: 'running', name: 'Busy', enabled: false, latest: { state: 'running', id: 'second' } },
    { ...plan, id: 'blocked', name: 'Blocked', enabled: false, blocked: 'model', latest: { state: 'failed', reason: 'model' } },
  ]
  await page.route('**/api/schedules', route => route.fulfill({ json: { ...snapshot, items } }))
  await page.goto(`${vista.origin}/settings/schedules`)
  const cards = page.locator('.schedule-plans .schedule-row')
  await expect(cards).toHaveCount(3)
  await expect(cards.first().getByRole('button', { name: 'Cancel queued run' })).toBeEnabled()
  await expect(cards.nth(1).getByRole('switch')).toBeDisabled()
  await expect(cards.nth(1).getByRole('button', { name: 'Run now' })).toBeDisabled()
  await expect(cards.last().locator('.schedule-blocked')).toBeVisible()
  await expect(cards.last().getByRole('button', { name: 'Edit' })).toBeEnabled()
  if (page.viewportSize()!.width <= 390) await page.setViewportSize({ width: 320, height: 568 })
  const layout = await cards.evaluateAll(rows => rows.map(row => ({
    right: row.querySelector('.ui-switch')!.getBoundingClientRect().right,
    overflow: row.scrollWidth - row.clientWidth,
    buttons: Array.from(row.querySelectorAll('.schedule-actions button'), button => {
      const rect = button.getBoundingClientRect()
      return { center: Math.round(rect.top + rect.height / 2), overflow: button.scrollWidth - button.clientWidth }
    }),
  })))
  expect(new Set(layout.map(row => row.right)).size).toBe(1)
  for (const row of layout) {
    expect(row.overflow).toBeLessThanOrEqual(1)
    expect(row.buttons).toHaveLength(3)
    expect(new Set(row.buttons.map(button => button.center)).size).toBe(1)
    for (const button of row.buttons) expect(button.overflow).toBeLessThanOrEqual(1)
  }
})

test('scheduled result keeps older history and its scroll position when closed', { tag: '@responsive' }, async ({ page, vista }) => {
  const plan = await vista.api('/schedules', post({ name: 'Archived runs', prompt: 'Check archived runs.', rule: periodic }))
  const runs = Array.from({ length: 24 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, manual: false,
    dueAt: Date.UTC(2026, 5, 20, 12, -i), state: 'succeeded' as const,
  }))
  const occurrence = runs[23]!
  const sessionId = '10000000-0000-4000-8000-000000000001'
  const runId = '10000000-0000-4000-8000-000000000002'
  const original = '# Saved report\n\n' + 'This is the complete original reply.\n\n'.repeat(120) + 'Last line of the report.'
  let historyReads = 0, resultReads = 0, bodyReads = 0
  await page.route(`**/api/schedules/${plan.id}/history*`, async route => {
    if (new URL(route.request().url()).pathname.endsWith('/result')) return route.fallback()
    historyReads++
    const older = new URL(route.request().url()).searchParams.has('before')
    await route.fulfill({ json: { items: older ? runs.slice(20) : runs.slice(0, 20), nextBefore: older ? 0 : 4 } })
  })
  await page.route(`**/api/schedules/${plan.id}/history/${occurrence.id}/result`, async route => {
    if (++resultReads === 1) return route.fulfill({ status: 503, body: 'Result temporarily unavailable' })
    await route.fulfill({ json: { run: { ...occurrence, sessionId }, replies: [{ id: 'reply', runId, sequence: 2, content: '# Saved report', outputTurn: 1, outputBytes: Buffer.byteLength(original) }], nextAfter: 0 } })
  })
  await page.route(`**/api/sessions/${sessionId}/runs/${runId}/model-output*`, async route => {
    bodyReads++
    expect(new URL(route.request().url()).searchParams.get('full')).toBe('1')
    await route.fulfill({ json: { content: original, complete: true } })
  })
  await page.goto(`${vista.origin}/settings/schedules`)
  const history = page.locator('.schedules-content')
  await history.getByRole('button', { name: 'Run history', exact: true }).click()
  const buttons = history.getByRole('button', { name: 'View result', exact: true })
  await expect(buttons).toHaveCount(20)
  await history.getByRole('button', { name: /earlier|older/i }).click()
  await expect(buttons).toHaveCount(24)
  const last = buttons.last()
  await last.scrollIntoViewIfNeeded()
  const position = await history.evaluate(el => el.scrollTop)
  expect(position).toBeGreaterThan(0)
  expect(resultReads).toBe(0)
  await last.click()
  const result = page.getByRole('dialog', { name: 'Run result', exact: true })
  await expect(result.getByRole('alert')).toContainText('Result temporarily unavailable')
  expect(bodyReads).toBe(0)
  await result.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(result.getByRole('heading', { name: 'Saved report', exact: true })).toBeVisible()
  await expect(result.locator('.markdown')).toContainText('Last line of the report.')
  expect(bodyReads).toBe(1)
  const body = result.locator('.ui-modal-body')
  expect(await body.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
  await body.evaluate(el => { el.scrollTop = el.scrollHeight })
  await result.locator('.ui-modal-footer').getByRole('button', { name: 'Close', exact: true }).click()
  await expect(result).toBeHidden()
  await expect(buttons).toHaveCount(24)
  await expect.poll(() => history.evaluate(el => el.scrollTop)).toBe(position)
  expect(historyReads).toBe(2)
  expect(resultReads).toBe(2)
  expect(vista.modelRequests).toHaveLength(0)
})
