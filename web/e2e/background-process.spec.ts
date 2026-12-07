import { test, expect } from './fixtures'

test.use({ backgroundProcess: true })

test('the session badge and sender distinguish waiting for a process result', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  await page.reload()
  const composer = page.locator('.sender-card textarea')
  await composer.fill('Wait for process')
  await composer.press('Control+Enter')
  const row = page.getByRole('button', { name: /Open session/ }).first()
  const badge = row.locator('.session-indicator.running')
  const status = page.locator('.sender-status').getByRole('status')
  const stop = page.getByRole('button', { name: 'Stop current execution', exact: true })
  const openSessions = async () => {
    if (isMobile && !await page.locator('#sessions-panel.mobile-open').count()) {
      await page.getByRole('button', { name: 'Open sessions', exact: true }).tap()
    }
  }
  const closeSessions = async () => {
    if (isMobile) {
      await page.locator('#sessions-panel .mobile-sessions-close').click()
      await expect(page.locator('#sessions-panel.mobile-open')).toHaveCount(0)
    }
  }
  const expectWaiting = async () => {
    await expect(status).toHaveText('Waiting for process result')
    await expect(stop).toBeVisible()
    await openSessions()
    await expect(badge).toHaveText('Waiting for process result')
    await expect(row.locator('.session-execution-loading')).toHaveCount(0)
  }
  await expectWaiting()
  const conversationURL = new URL(page.url())
  conversationURL.searchParams.delete('layer')
  await page.getByRole('button', { name: 'Vista', exact: true }).click()
  await expect(page).toHaveURL(`${vista.origin}/`)
  await openSessions()
  await expect(badge).toHaveText('Waiting for process result')
  await row.click()
  await expect(page).toHaveURL(conversationURL.href)
  const sent = page.locator('article.user').filter({ hasText: 'Wait for process' })
  const recent = page.locator('.recent-sent-trigger[aria-description="Wait for process"]')
  await expect(sent.or(recent).first()).toBeVisible()
  await expectWaiting()
  await closeSessions()
  await page.reload()
  await expectWaiting()
  await closeSessions()

  const resumeModel = vista.pauseModelReplies()
  try {
    await page.getByRole('button', { name: 'Background processes 1', exact: true }).click()
    await page.getByRole('dialog', { name: 'Background processes', exact: true }).getByRole('button', { name: 'Stop process', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(status).toContainText('Waiting for model response')
    await expect(stop).toBeVisible()
    await openSessions()
    await expect(badge).toHaveText('Executing')
    await expect(row.locator('.session-execution-loading')).toBeVisible()
    await closeSessions()
  } finally {
    resumeModel()
  }
  await expect(page.locator('article.assistant').last()).toContainText('Processed the background result.')
  await expect(page.locator('.sender-status')).toHaveCount(0)
  await expect(stop).toHaveCount(0)
  await openSessions()
  await expect(badge).toHaveCount(0)
})

test('real process survives foreground completion, persists metadata and logs, and stops from the monitor', { tag: '@responsive' }, async ({ page, vista }, testInfo) => {
  // A title event interleaved in this run would make its tail ineligible for seeding.
  await vista.api('/agent-settings', { method: 'PUT', body: JSON.stringify({ automaticTitles: false }) })
  await page.reload()
  await page.locator('.sender-card textarea').fill('Start process')
  await page.locator('.sender-card textarea').press('Control+Enter')
  await expect(page.locator('article.assistant').last()).toContainText('Process started.')
  const id = new URL(page.url()).pathname.split('/').at(-1)!
  const readJobs = () => vista.api(`/sessions/${id}/jobs`)
  const [job] = await readJobs()
  expect(job.status).toBe('running')
  expect(job.startedAt).toBeTruthy()
  expect(job.expiresAt).toBeUndefined()
  const sessionRow = page.getByRole('button', { name: /Open session/ }).first()
  if (testInfo.project.name === 'desktop') {
    await expect(sessionRow).toContainText('Background running')
    await expect(sessionRow).not.toContainText('Executing')
  }
  const entry = page.locator('.conversation-header .background-processes-trigger')
  await expect(entry).toHaveAccessibleName('Background processes 1')
  await expect(entry.locator('svg.tabler-icon-subtask')).toBeVisible()
  await expect(page.locator('.sender-card .background-processes-trigger')).toHaveCount(0)
  const bounds = await entry.boundingBox()
  expect(bounds!.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  await entry.click()
  const dialog = page.getByRole('dialog', { name: 'Background processes', exact: true })
  const output = dialog.locator('.process-output-viewport')
  await expect(output).toContainText('monitor ready')
  const bytes = (await readJobs())[0].bytes
  await expect.poll(async () => (await readJobs())[0].bytes).toBeGreaterThan(bytes)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect((await readJobs())[0].status).toBe('running')
  // Closing the view leaves the process alive, including across page reloads.
  const opening = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === `/api/sessions/${id}/snapshot` && url.searchParams.get('opening') === '1' && response.ok()
  })
  await page.reload()
  const snapshot = await (await opening).json()
  expect(snapshot.session).toMatchObject({ running: true, executing: false })
  expect(snapshot.openingRuns?.map((run: { runId: string }) => run.runId)).toContain(job.runId)
  await expect(page.locator('article.assistant').last()).toContainText('Process started.')
  await expect(page.locator('.sender-status')).toHaveCount(0)
  await page.getByRole('button', { name: 'Background processes 1', exact: true }).click()
  await expect(output).toContainText('live tick')
  await expect(dialog.locator('.process-details')).not.toContainText('Expires')
  await expect(dialog.locator('.process-details')).not.toContainText('Remaining')
  await dialog.getByRole('button', { name: 'Stop process', exact: true }).click()
  await expect(dialog.locator('.process-state')).toHaveText('Stopped')
  await expect.poll(async () => (await readJobs())[0].terminationReason).toBe('stopped')
  await expect(dialog).toContainText('SIGKILL')
  await page.reload()
  await page.getByRole('button', { name: 'Background processes 0', exact: true }).click()
  await expect(output).toContainText('monitor ready')
  await expect(dialog.locator('.process-state')).toHaveText('Stopped')
  await page.screenshot({ path: testInfo.outputPath('persisted-process.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  // A failed shell command still returns its evidence to the model, which
  // handles the failure in a subsequent model request.
  await page.locator('.sender-card textarea').fill('Fail command')
  await page.locator('.sender-card textarea').press('Control+Enter')
  await expect(page.locator('article.assistant').last()).toContainText('Handled exit 7 with command evidence.')
  const artifacts = await vista.api(`/sessions/${id}/artifacts`)
  expect(artifacts.some((artifact: { status: string; error?: string }) => artifact.status === 'failed' && artifact.error?.includes('exit code 7'))).toBe(true)
})

test('explicit background timeout beyond 24 hours reaches the model and process monitor', async ({ page, vista }) => {
  await page.reload()
  await page.locator('.sender-card textarea').fill('Start timed process')
  await page.locator('.sender-card textarea').press('Enter')
  await expect(page.locator('article.assistant').last()).toContainText('Process started.')
  const id = new URL(page.url()).pathname.split('/').at(-1)!
  const [job] = await vista.api(`/sessions/${id}/jobs`)
  expect(Date.parse(job.expiresAt) - Date.now()).toBeGreaterThan(47 * 60 * 60 * 1000)
  const toolResult = vista.modelRequests.flatMap(request => request.messages || [])
    .find(message => message.role === 'tool' && String(message.content).includes(job.id))
  expect(JSON.parse(String(toolResult?.content)).expiresAt).toBe(job.expiresAt)
  await page.getByRole('button', { name: 'Background processes 1', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Background processes', exact: true })
  await expect(dialog.locator('.process-details')).toContainText('Expires')
  await expect(dialog.locator('.process-details')).toContainText('Remaining')
  await page.reload()
  await page.getByRole('button', { name: 'Background processes 1', exact: true }).click()
  await expect(dialog.locator('.process-details')).toContainText('Expires')
  await dialog.getByRole('button', { name: 'Stop process', exact: true }).click()
  await expect(dialog.locator('.process-state')).toHaveText('Stopped')
})


test('advance warning stays nonterminal in the process monitor and survives reload @responsive', async ({page,vista})=>{
 await page.reload()
 await page.locator('.sender-card textarea').fill('Start warning process')
 await page.locator('.sender-card textarea').press('Control+Enter')
 await expect(page.locator('article.assistant').last()).toContainText('Process started.')
 const id=new URL(page.url()).pathname.split('/').at(-1)!
 await expect.poll(async()=> (await vista.api(`/sessions/${id}/jobs`))[0]?.warnedAt).toBeTruthy()
 for(let pass=0;pass<2;pass++){
  await page.getByRole('button',{name:'Background processes 1',exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'Background processes',exact:true})
  await expect(dialog.locator('.process-details')).toContainText('Warning scheduled')
  await expect(dialog.locator('.process-details')).toContainText('Warning sent')
  await expect(dialog.locator('.process-state')).toHaveText('Running')
  if(pass===0)await page.reload()
 }
 await page.getByRole('dialog',{name:'Background processes',exact:true}).getByRole('button',{name:'Stop process',exact:true}).click()
})
