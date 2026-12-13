import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'
import type { Message } from '@vista/client'

test.use({ replyWithPrompt: true, followUpTool: true })

test('a follow-up preserves the preceding streamed answer in conversation order', async ({ page, vista }, testInfo) => {
  await page.reload()
  const sender = page.locator('.sender-card textarea')
  const release = vista.pauseModelReplies(true)
  try {
    await sender.fill('First question')
    await sender.press('Enter')
    await expect(page.locator('.live-response')).toContainText('Mock reply: First question')
    await sender.fill('Follow-up question')
    await sender.press('Enter')
    await expect(page.locator('.pending-input')).toContainText('Follow-up question')
    release()

    const replies = page.locator('article.assistant')
    await expect(replies).toHaveCount(2)
    await expect(page.locator('.live-response')).toHaveCount(0)
    await expect(page.locator('.message-row article .markdown')).toHaveText([
      'First question', 'Mock reply: First question', 'Follow-up question', 'Mock reply: Follow-up question',
    ])
    const sessionId = new URL(page.url()).pathname.split('/').at(-1)!
    const readMessages = () => vista.api(`/sessions/${sessionId}/messages`)
    await expect.poll(async () => (await readMessages()).map((message: any) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const messages = await readMessages()
    expect(new Set(messages.map((message: any) => message.runId)).size).toBe(1)
    expect(messages.map((message: any) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages.filter((message: any) => message.role === 'assistant').map((message: any) => message.modelResults.map((result: any) => result.turn))).toEqual([[1], [2, 3]])
    expect(messages[3].resultsAfter).toBe(messages[1].sequence)
    expect(vista.modelRequests[1]!.messages!.filter(message => message.role === 'assistant').map(message => message.content)).toEqual(['Mock reply: First question'])

    const assertReplyTraces = async () => {
      const firstTrace = page.locator(`.run-trace[data-run-id="${messages[0].runId}"][data-after-sequence="0"]`)
      const followUpTrace = page.locator(`.run-trace[data-run-id="${messages[0].runId}"][data-after-sequence="${messages[1].sequence}"]`)
      await expect(firstTrace).toHaveCount(1)
      await expect(firstTrace.locator('.trace-reasoning')).toHaveText('Checking the first question')
      await expect(firstTrace.locator('[data-step-key^="tool/"]')).toHaveCount(0)
      await expect(followUpTrace).toHaveCount(1)
      await expect(followUpTrace).toHaveAttribute('data-after-sequence', String(messages[1].sequence))
      await expect(followUpTrace).toContainText("printf 'price lookup result'")
      await expect(followUpTrace.locator('[data-step-key^="tool/"]')).toBeVisible()
      await expect(followUpTrace.locator('[data-step-key^="tool/"]')).not.toContainText('turn 2')
      await expect(followUpTrace.locator('[data-step-key^="reasoning/"]')).toHaveCount(0)
      await expect(followUpTrace).not.toContainText('Mock reply: Follow-up question')
    }
    await assertReplyTraces()

    await page.reload()
    await expect(replies).toHaveCount(2)
    await expect(replies.nth(0)).toContainText('Mock reply: First question')
    await expect(replies.nth(1)).toContainText('Mock reply: Follow-up question')
    await assertReplyTraces()
    await page.screenshot({ path: testInfo.outputPath('follow-up-replies.png'), animations: 'disabled' })

    // A new run must receive both answers once, including the preserved stage.
    await sender.fill('Third question')
    await sender.press('Enter')
    await expect(replies).toHaveCount(3)
    const resumed = vista.modelRequests[3]!.messages!
    expect(resumed.filter(message => message.role === 'assistant' && message.content).map(message => message.content)).toEqual([
      'Mock reply: First question', 'Mock reply: Follow-up question',
    ])
    const calls = resumed.filter(message => message.tool_calls?.length).flatMap(message => message.tool_calls!)
    const results = resumed.filter(message => message.role === 'tool')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.function.name).toBe('shell')
    expect(calls[0]!.function.arguments).toContain('price lookup result')
    expect(results).toHaveLength(1)
    expect(results[0]!.tool_call_id).toBe(calls[0]!.id)
    expect(results[0]!.content).toContain('price lookup result')
  } finally {
    release()
  }
})

test('delivered input never returns to pending when its HTTP confirmation arrives last @responsive', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  let releaseHTTP!: () => void, accepted!: () => void
  const responseGate = new Promise<void>(resolve => { releaseHTTP = resolve })
  const acceptedGate = new Promise<void>(resolve => { accepted = resolve })
  let posts = 0, inputReads = 0, snapshotReads = 0
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.endsWith('/inputs') && request.method() === 'GET') inputReads++
    if (path.endsWith('/snapshot')) snapshotReads++
  })
  await page.route(`**/api/sessions/${session.id}/messages`, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    posts++
    if (route.request().postDataJSON().content !== 'Follow-up delivered before confirmation') return route.continue()
    const response = await route.fetch()
    expect(response.status()).toBe(202)
    accepted()
    await responseGate
    await route.fulfill({ response })
  })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const sender = page.locator('.sender-card textarea')
  const releaseModel = vista.pauseModelReplies(true)
  try {
    await sender.fill('First question')
    await sender.press('Control+Enter')
    await expect(page.locator('.live-response')).toContainText('Mock reply: First question')
    await sender.fill('Follow-up delivered before confirmation')
    await sender.press('Control+Enter')
    await acceptedGate
    releaseModel()
    await expect(page.locator('article.user .markdown').last()).toHaveText('Follow-up delivered before confirmation')
    await expect(page.locator('.pending-input')).toHaveCount(0)
    releaseHTTP()
    await expect(sender).toHaveValue('')
    let replies: Message[] = []
    await expect.poll(async () => {
      const messages: Message[] = await vista.api(`/sessions/${session.id}/messages`)
      replies = messages.filter(message => message.role === 'assistant')
      return replies.length
    }).toBe(2)
    await scrollToConversationEntry(page, `article[data-reply-sequence="${replies[0]!.sequence}"]`, replies[0]!.sequence)
    await expect(page.locator('article.assistant[data-reply-sequence]')).toHaveCount(2)
    await expect(page.locator('.composer-send')).not.toHaveAttribute('aria-busy', 'true')
    await expect(page.locator('.pending-input')).toHaveCount(0)
    await expect(page.locator('.conversation-sync-notice')).toHaveCount(0)
    const messages = await vista.api(`/sessions/${session.id}/messages`)
    expect(messages.filter((message: any) => message.role === 'user').map((message: any) => message.content)).toEqual(['First question', 'Follow-up delivered before confirmation'])
    expect(posts).toBe(2)
    expect(inputReads).toBe(0)
    expect(snapshotReads).toBe(1)
  } finally { releaseModel(); releaseHTTP() }
})

test('long message: interrupted queue keeps full editable text and returns it to a durable draft', { tag: '@responsive' }, async ({ page, vista }) => {
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const root = `/sessions/${id}`
  const release = vista.pauseModelReplies(true)
  const input = page.locator('.sender-card textarea')
  const pending = page.locator('.pending-input')
  const text = '  original\n' + '🙂界'.repeat(10000) + ' unseen tail  \n'
  const reads: string[] = []
  page.on('request', request => {
    if (request.method() === 'GET' && /\/inputs\/[^/]+\/draft$/.test(request.url())) reads.push(request.url())
  })
  try {
    await page.goto(vista.origin + root)
    await input.fill('First question')
    await input.press('Control+Enter')
    await expect(page.locator('.live-response')).toContainText('Mock reply: First question')
    await input.fill(text)
    await input.press('Control+Enter')
    await expect(pending).toContainText('original')
    await expect(pending).not.toContainText('unseen tail')
    await expect(pending.locator('.pending-input-label small')).toHaveCount(0)
    await page.getByRole('button', { name: 'Stop current execution', exact: true }).click()
    await expect(pending.locator('.pending-input-label')).toHaveText('Paused')
  } finally { release() }
  await page.reload()
  await expect(pending.locator('.pending-input-label')).toHaveText('Paused')
  const [item] = (await vista.api(root + '/snapshot')).queuedInputs
  expect(item).toMatchObject({ messageText: true, imageCount: 1, status: 'paused' })
  expect(Buffer.byteLength(item.content)).toBeLessThanOrEqual(512)
  expect(reads).toEqual([])
  const path = `${root}/inputs/${item.id}`
  await pending.getByRole('button', { name: 'Edit pending message' }).click()
  const editor = pending.locator('textarea')
  await expect(editor).toHaveValue(text)
  expect(reads).toHaveLength(1)
  expect(new URL(reads[0]!).pathname).toBe(`/api${path}/draft`)
  const edited = 'Edited: ' + text + 'more  \n'
  await editor.fill(edited)
  await expect(pending.getByRole('status')).toContainText('message.txt')
  const saved = page.waitForResponse(r => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api${path}`)
  await pending.getByRole('button', { name: 'Save changes' }).click()
  const update = await saved
  expect(update.ok()).toBe(true)
  expect((await update.body()).length).toBeLessThan(8192)
  await expect(pending).toContainText('Edited:')
  await pending.getByRole('button', { name: 'Move back to draft' }).click()
  await expect(pending).toHaveCount(0)
  await expect(input).toHaveValue(edited)
  await expect(page.locator('.sender-attachment')).toHaveCount(0)
  await expect.poll(async () => (await vista.api(`/drafts/${id}`)).text === edited).toBe(true)
  await page.reload()
  await expect(input).toHaveValue(edited)
  await expect(page.locator('.message-size-hint')).toContainText('message.txt')
})
