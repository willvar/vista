import { test, expect } from './fixtures'
import type { Locator } from '@playwright/test'
import type { MainOutput, Message, ModelDiagnosticSummary, StreamEvent } from '@vista/client'

async function expectResumed(retry: Locator) {
  await expect(retry).toContainText('Output resumed on retry 1/3.')
  await expect(retry.locator('.ui-loading-icon, .tabler-icon-circle-check')).toHaveCount(0)
}

test.describe('transient model failure', () => {
  test.use({ replyWithPrompt: true, modelFailure: { status: 502, attempts: 1, retryAfterMs: 8000,
    body: { error: { type: 'server_error', message: 'Synthetic upstream request error: test-key' } } } })

  test('waiting survives reload and the recovered request has separate diagnostics', async ({ page, vista }) => {
    await page.evaluate(() => { localStorage.setItem('vista-debug-mode', 'true'); document.cookie = 'vista-debug-mode=true; Path=/' })
    await page.reload()
    const lead = 'Mock reply: ', fragment = '只再跑一次普通重启，不足', tail = '以证明修好了。'
    // Fill the first stream batch to its 2048-byte boundary and leave a short
    // suffix for the worker to flush after reporting successful recovery.
    const before = 'Keep this reply in one row. '.repeat(90).slice(0, 2048 - Buffer.byteLength(lead + fragment)) + fragment
    const reply = page.locator('article.assistant .markdown')
    const retry = page.locator('[data-step-key^="retry/"]')
    const release = vista.pauseModelReplies(true)
    let sessionPath: string
    try {
      await page.locator('.sender-card textarea').fill(before + tail)
      await page.locator('.sender-card textarea').press('Enter')
      const status = page.locator('.conversation-execution strong[role="status"]')
      await expect(status).toContainText('waiting for retry 1/3')
      sessionPath = new URL(page.url()).pathname
      await page.reload()
      await expect(status).toContainText('waiting for retry 1/3')
      await expect(retry.locator('.ui-loading-icon')).toBeVisible()
      expect(vista.modelRequests).toHaveLength(1)
      await expect(reply).toHaveText([lead + before], { timeout: 15_000 })
      await expectResumed(retry)
      await page.reload()
      await expectResumed(retry)
      const pending = await vista.api(`${sessionPath}/event-page`) as StreamEvent[]
      expect(pending.filter(event => event.kind === 'model_retry').map(event => event.data.status)).toEqual(['waiting'])
    } finally {
      release()
    }
    await expect(reply).toHaveText([lead + before + tail])
    await expect(page.locator('.run-failure-message')).toHaveCount(0)
    expect(vista.modelRequests).toHaveLength(2)
    expect(vista.modelRequests[1]).toEqual(vista.modelRequests[0])
    const messages = await vista.api(`${sessionPath}/messages`) as Message[]
    const events = await vista.api(`${sessionPath}/event-page`) as StreamEvent[]
    expect(events.filter(event => event.kind === 'model_request')).toHaveLength(2)
    expect(events.filter(event => event.kind === 'model_retry').map(event => event.data.status)).toEqual(['waiting', 'succeeded'])
    const succeeded = events.find(event => event.kind === 'model_retry' && event.data.status === 'succeeded')!
    const text = events.filter(event => event.kind === 'model_delta' && event.data.turn === succeeded.data.turn)
    expect(text.map(event => event.data.content)).toEqual([lead + before, tail])
    expect(text[0]!.sequence).toBeLessThan(succeeded.sequence)
    expect(text[1]!.sequence).toBeGreaterThan(succeeded.sequence)
    const index = await vista.api(`${sessionPath}/runs/${messages[0]!.runId}/main-outputs`) as MainOutput[]
    expect(index).toEqual([expect.objectContaining({ sequence: text[0]!.sequence, lastSequence: text[1]!.sequence,
      offset: 0, endOffset: Buffer.byteLength(lead + before + tail) })])
    const calls = (await vista.api(`${sessionPath}/runs/${messages[0]!.runId}/diagnostics`) as ModelDiagnosticSummary[])
      .filter(call => call.purpose === 'conversation')
    expect(calls).toHaveLength(2)
    expect(calls.filter(call => call.error).map(call => call.error)).toEqual([expect.stringContaining('[redacted]')])
    await expect(retry).toHaveCount(1)
    await expect(retry).toContainText('Request recovered after retry 1/3')
    await expect(retry.locator('.tabler-icon-circle-check')).toBeVisible()
    await expect(retry).toContainText('Synthetic upstream request error: [redacted]')
    await expect(retry).not.toContainText('test-key')
    await page.reload()
    await expect(reply).toHaveText([lead + before + tail])
    await expect(retry).toContainText('Request recovered after retry 1/3')
  })
})

test.describe('retry with interrupted output', () => {
  test.use({ modelFailure: { sequence: [
    { status: 502, attempts: 1, body: { error: { message: 'Try again' } } },
    { status: 200, skipAttempts: 1, attempts: 1, disconnect: true,
      body: { choices: [{ delta: { reasoning_content: 'Checking the partial response.' } }] } },
  ] } })

  test('resumed reasoning stops the spinner but a subsequent disconnect is not success', async ({ page, vista }) => {
    const retry = page.locator('[data-step-key^="retry/"]')
    const release = vista.pauseModelReplies(true)
    try {
      await page.locator('.sender-card textarea').fill('Finish the original task')
      await page.locator('.sender-card textarea').press('Enter')
      await expect(page.locator('.trace-reasoning')).toContainText('Checking the partial response.')
      await expectResumed(retry)
    } finally {
      release()
    }
    await expect(retry).toContainText('Output was interrupted on retry 1/3.')
    await expect(retry.locator('.tabler-icon-circle-x')).toBeVisible()
    const events = await vista.api(`${new URL(page.url()).pathname}/event-page`) as StreamEvent[]
    expect(events.filter(event => event.kind === 'model_retry').map(event => event.data.status)).toEqual(['waiting', 'failed'])
    await page.reload()
    await expect(retry).toContainText('Output was interrupted on retry 1/3.')
  })
})

test.describe('cancellable recovery', () => {
  test.use({ modelFailure: { status: 503, retryAfterMs: 3000, body: { error: { message: 'Try later' } } } })

  test('stopping during the wait prevents another upstream attempt', async ({ page, vista }) => {
    await page.reload()
    await page.locator('.sender-card textarea').fill('Stop the pending retry')
    await page.locator('.sender-card textarea').press('Enter')
    await expect(page.locator('.conversation-execution strong[role="status"]')).toContainText('waiting for retry 1/3')
    await page.getByRole('button', { name: 'Stop current execution', exact: true }).click()
    await expect(page.locator('.run-trace')).toHaveAttribute('data-run-status', 'interrupted')
    // Observe past the provider's minimum delay to catch an uncancelled timer.
    await page.waitForTimeout(3500)
    expect(vista.modelRequests).toHaveLength(1)
    await page.reload()
    await expect(page.locator('.conversation-execution')).toHaveCount(0)
    await expect(page.locator('[data-step-key^="retry/"]')).toContainText('interrupted')
  })
})

for (const scenario of [
  { name: 'Responses before output', providerOutput: 'responses', body: { type: 'response.created' }, reply: 'Cited answer.' },
  { name: 'Responses after partial reasoning', providerOutput: 'responses', reply: 'Cited answer.',
    body: { type: 'response.reasoning_summary_text.delta', item_id: 'partial', delta: 'Checking before the interruption.' } },
  { name: 'Chat before output', providerOutput: undefined, body: { choices: [{ delta: { role: 'assistant' } }] }, reply: 'Mock reply: Hi' },
] as const) {
  test.describe(`interrupted model stream: ${scenario.name}`, () => {
    test.use({ providerOutput: scenario.providerOutput, modelFailure: { status: 200, attempts: 1, disconnect: true, body: scenario.body } })

    test('resumes in the same execution without a new user message', async ({ page, vista }) => {
      await page.locator('.sender-card textarea').fill('Finish the original task')
      await page.locator('.sender-card textarea').press('Enter')
      const reply = page.locator('article.assistant:not(.main-output) .markdown')
      await expect(reply).toContainText(scenario.reply)
      await expect(page.locator('.run-failure-message')).toHaveCount(0)
      expect(vista.modelRequests).toHaveLength(2)
      const path = new URL(page.url()).pathname
      const messages: Message[] = await vista.api(`${path}/messages`)
      const users = messages.filter(message => message.role === 'user')
      expect(users).toHaveLength(1)
      const events: StreamEvent[] = await vista.api(`${path}/event-page`)
      expect(events.filter(event => event.kind === 'model_request').map(event => event.data.runId))
        .toEqual([users[0]!.runId, users[0]!.runId])
      await page.reload()
      await expect(reply).toContainText(scenario.reply)
    })
  })
}

test.describe('exhausted recovery', () => {
  test.use({ modelFailure: { status: 502, attempts: 4, body: { error: { message: 'Upstream is unavailable' } } } })

  test('continuation keeps the original task, failure and unsent draft in the same conversation', async ({ page, vista }) => {
    test.setTimeout(45_000)
    await page.reload()
    await page.locator('.sender-card textarea').fill('Complete the original task')
    await page.locator('.sender-card textarea').press('Enter')
    await expect(page.locator('.run-failure-message')).toContainText('Upstream is unavailable', { timeout: 24_000 })
    expect(vista.modelRequests).toHaveLength(4)
    const sessionPath = new URL(page.url()).pathname
    await page.reload()
    const retry = page.locator('.run-failure-retry').getByRole('button', { name: 'Continue execution', exact: true })
    await expect(retry).toBeVisible()
    await expect(retry).toHaveCSS('padding-left', '0px')
    await expect(retry).toHaveCSS('border-top-width', '0px')
    await page.locator('.sender-card textarea').fill('Keep my unsent draft')
    await retry.click()
    await expect(page.locator('article.assistant .markdown').last()).toContainText('Mock reply: Hi')
    expect(new URL(page.url()).pathname).toBe(sessionPath)
    expect(vista.modelRequests).toHaveLength(5)
    const users = vista.modelRequests.at(-1)!.messages!.filter(message => message.role === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]!.content).toBe('Complete the original task')
    expect(users[1]!.content).toContain('Continue the previous task from its saved progress')
    expect(users[1]!.content).not.toContain('Keep my unsent draft')
    await expect(page.locator('.sender-card textarea')).toHaveValue('Keep my unsent draft')
    await expect(page.locator('.run-failure-message')).toHaveCount(1)
    await expect(page.locator('.run-failure-retry')).toHaveCount(0)
  })
})

test.describe('continuation after completed tools', () => {
  test.use({ progressCalls: 1 })

  test('a new run restores completed tool results from the failed execution', async ({ page, vista }) => {
    await page.reload()
    await page.locator('.sender-card textarea').fill('Fail progress')
    await page.locator('.sender-card textarea').press('Enter')
    await expect(page.locator('.run-failure-message')).toContainText('Synthetic failure after saved progress')
    expect(vista.modelRequests).toHaveLength(2)
    await page.reload()
    await page.locator('.run-failure-retry').getByRole('button', { name: 'Continue execution', exact: true }).click()
    await expect(page.locator('article.assistant .markdown').last()).toHaveText('Final progress answer.')
    const restored = vista.modelRequests[2]!.messages!
    expect(restored.filter(message => message.role === 'tool')).toEqual([
      expect.objectContaining({ tool_call_id: 'progress-1', content: expect.stringContaining('Tool result') }),
    ])
    expect(restored.find(message => message.tool_calls)?.tool_calls).toEqual([
      expect.objectContaining({ id: 'progress-1', function: expect.objectContaining({ name: 'shell' }) }),
    ])
    await expect(page.locator('.run-failure-message')).toHaveCount(1)
  })
})
