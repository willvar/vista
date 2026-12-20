import { test, expect, setWorkspaceDebug } from './fixtures'
import { openAboutAdvanced } from './settings-navigation'
import { scrollToConversationEntry } from './conversation-scroll'
import type { Locator } from '@playwright/test'
import type { Message, ModelDiagnosticRecord, ModelDiagnosticSummary } from '@vista/client'

async function searchConversationRequests(select: Locator) {
  await select.click()
  await expect(select).toBeFocused()
  await expect(select).toHaveAttribute('aria-expanded', 'true')
  // The closed field contains the selected request label, not the search term.
  await expect(select).toHaveValue('')
  await select.fill('conversation')
  await expect(select).toHaveValue('conversation')
}

test.describe('captured model HTTP', () => {
  test.use({ progressCalls: 1 })

  test('an open HTTP view receives new saved indexes without rereading its index or selected body', async ({ page, vista }) => {
    await setWorkspaceDebug(vista, true)
    await page.reload()
    const release = vista.pauseModelReplies()
    try {
      await page.locator('.sender-card textarea').fill('Keep the diagnostic view live')
      await page.locator('.sender-card textarea').press('Enter')
      await expect.poll(() => vista.modelRequests.length).toBe(1)
      await page.getByRole('button', { name: 'Debug details', exact: true }).click()
      const modal = page.getByRole('dialog', { name: 'Debug details', exact: true })
      await modal.getByRole('tab', { name: 'Model HTTP', exact: true }).click()
      await expect(modal.locator('.trace-model-record')).toContainText('"purpose": "title"')
      const reads: string[] = []
      page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (request.method() === 'GET' && /\/diagnostics(?:\/[^/]+)?$/.test(path)) reads.push(path)
      })
      release()
      const sessionPath = new URL(page.url()).pathname
      // This dialog watches saved diagnostics; the conversation behind it
      // can keep its reading position rather than mounting the latest reply.
      await expect.poll(async () => {
        const messages: Message[] = await vista.api(`${sessionPath}/messages`)
        return messages.at(-1)?.content
      }).toBe('Final progress answer.')
      const select = modal.getByRole('combobox', { name: 'Select model request' })
      await searchConversationRequests(select)
      await expect(page.locator('.ui-select-item-option-content').filter({ hasText: /conversation.*main \/ [12]/ })).toHaveCount(2)
      await expect(modal.locator('.trace-model-record')).toContainText('"purpose": "title"')
      expect(reads).toEqual([])
      await page.locator('.ui-select-item-option-content').filter({ hasText: /conversation.*main \/ 1/ }).click()
      await expect(modal.locator('.trace-model-record')).toContainText('Keep the diagnostic view live')
      expect(reads).toHaveLength(1)
      await expect(page.locator('.state-sync-error')).toHaveCount(0)
      const messages = await vista.api(`${sessionPath}/messages`)
      const index = `${sessionPath}/runs/${messages[0].runId}/diagnostics`
      const calls = await vista.api(index) as ModelDiagnosticSummary[]
      const second = calls.find(call => call.purpose === 'conversation' && call.turn === 2)!
      let rejectBody = true
      await page.route(`**/api${index}/${second.id}`, route => {
        if (rejectBody) { rejectBody = false; return route.fulfill({ status: 503, body: 'Temporary body read failure' }) }
        return route.continue()
      })
      await searchConversationRequests(select)
      await page.locator('.ui-select-item-option-content').filter({ hasText: /conversation.*main \/ 2/ }).click()
      await expect(modal.getByRole('alert')).toContainText('Temporary body read failure')
      await modal.getByRole('button', { name: 'Retry', exact: true }).click()
      await expect(modal.locator('.trace-model-record')).toContainText(second.id)
      expect(reads).toHaveLength(3)
      expect(reads.filter(path => path.endsWith('/diagnostics'))).toEqual([])
      await expect(modal.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0)
    } finally { release() }
  })

  test('recovery cancels a pending body when its selected record no longer exists', async ({ page, vista }) => {
    await setWorkspaceDebug(vista, true)
    await page.reload()
    await page.locator('.sender-card textarea').fill('Inspect recovered diagnostics')
    await page.locator('.sender-card textarea').press('Enter')
    await expect(page.locator('article.assistant').last()).toContainText('Final progress answer.')
    const sessionPath = new URL(page.url()).pathname
    const messages = await vista.api(`${sessionPath}/messages`)
    const path = `${sessionPath}/runs/${messages[0].runId}/diagnostics`
    const calls = (await vista.api(path) as ModelDiagnosticSummary[]).filter(item => item.purpose === 'conversation')
    expect(calls).toHaveLength(2)
    const first = calls.find(item => item.turn === 1)!, second = calls.find(item => item.turn === 2)!
    let current = first, reads = 0, aborted = false
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route(`**/api${path}`, route => route.fulfill({ json: [current] }))
    await page.route(`**/api${path}/${first.id}`, async route => {
      reads++
      await held
      await route.continue().catch(() => {})
    })
    page.on('requestfailed', request => { if (new URL(request.url()).pathname === `/api${path}/${first.id}`) aborted = true })
    try {
      await page.getByRole('button', { name: 'Debug details', exact: true }).click()
      const modal = page.getByRole('dialog', { name: 'Debug details', exact: true })
      await modal.getByRole('tab', { name: 'Model HTTP', exact: true }).click()
      await expect.poll(() => reads).toBe(1)
      current = second
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await expect(modal.locator('.trace-model-record')).toContainText(second.id)
      await expect.poll(() => aborted).toBe(true)
      release()
      await expect(modal.locator('.trace-model-record')).not.toContainText(first.id)
      await expect(page.locator('.state-sync-error')).toHaveCount(0)
    } finally { release() }
  })

  test('independent HTTP diagnostics survive reload and show request, raw SSE and parser counters @responsive', async ({ page, context, vista }, testInfo) => {
    await setWorkspaceDebug(vista, true)
    await page.reload()
    await page.locator('.sender-card textarea').fill('Inspect diagnostic evidence')
    await page.locator('.sender-card textarea').press('Control+Enter')
    await expect(page.locator('article.assistant').last()).toContainText('Final progress answer.')
    const sessionPath = new URL(page.url()).pathname
    const messages = await vista.api(`${sessionPath}/messages`)
    const runId = messages[0].runId
    const path = `${sessionPath}/runs/${runId}/diagnostics`
    await expect.poll(async () => (await vista.api(path) as ModelDiagnosticSummary[]).filter(item => item.purpose === 'conversation').length).toBe(2)
    const calls = await vista.api(path) as ModelDiagnosticSummary[]
    expect(calls.some(item => item.purpose === 'title')).toBe(true)
    const first = calls.find(item => item.purpose === 'conversation' && item.turn === 1)!
    const record = await vista.api(`${path}/${first.id}`) as ModelDiagnosticRecord
    expect(record.parsing?.reasoningFields).toEqual(['reasoning_content'])
    expect(record.exchanges[0].requestHeaders.Authorization).toEqual(['[redacted]'])
    expect(JSON.stringify(record)).not.toContain('test-key')

    // Saved HTTP diagnostics are independent of the conversation event stream.
    await page.route('**/api/sessions/*/events?*', route => route.abort())
    await page.reload()
    await scrollToConversationEntry(page, '.trace-debug-trigger')
    await page.getByRole('button', { name: 'Debug details', exact: true }).click()
    const modal = page.getByRole('dialog', { name: 'Debug details', exact: true })
    await modal.getByRole('tab', { name: 'Model HTTP', exact: true }).click()
    const select = modal.getByRole('combobox', { name: 'Select model request' })
    await searchConversationRequests(select)
    await page.locator('.ui-select-item-option-content').filter({ hasText: /conversation.*main \/ 1/ }).click()
    await expect(modal.locator('.trace-model-record')).toContainText('Inspect diagnostic evidence')
    await expect(modal.locator('.trace-model-record')).toContainText('data: [DONE]')
    await expect(modal.locator('.trace-model-record')).toContainText('Private progress reasoning.')
    await expect(modal.locator('.trace-model-record')).toContainText('reasoning_content')
    await expect(modal.locator('.trace-model-record')).not.toContainText('test-key')
    const timings = modal.locator('.trace-http-timings')
    await expect(timings.locator('details, summary')).toHaveCount(0)
    const timingsTrigger = timings.getByRole('button', { name: 'Receive timing (original byte offsets)', exact: true })
    await expect(timingsTrigger).toHaveAttribute('aria-expanded', 'false')
    await timingsTrigger.click()
    await expect(timings.locator('.trace-model-body')).toBeVisible()
    await expect(timings).toContainText('offset')
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await modal.getByRole('button', { name: 'Copy record', exact: true }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(first.id)
    await modal.getByRole('button', { name: 'Copy diagnostic bundle', exact: true }).click()
    await expect.poll(async () => {
      const copied = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
      return { runId: copied.runId, hasDiagnostics: Array.isArray(copied.modelDiagnostics) && copied.modelDiagnostics.length >= 2 }
    }).toEqual({ runId, hasDiagnostics: true })
    await page.screenshot({ path: testInfo.outputPath('model-http-diagnostics.png'), animations: 'disabled' })
    const geometry = await modal.evaluate(node => ({ width: node.getBoundingClientRect().width, viewport: innerWidth }))
    expect(geometry.width).toBeLessThanOrEqual(geometry.viewport)

    let rejectOnce = true
    await page.route(`**/api${path}`, route => {
      if (rejectOnce) { rejectOnce = false; return route.fulfill({ status: 503, body: 'Temporary diagnostic read failure' }) }
      return route.continue()
    })
    await expect(modal.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0)
    await modal.getByRole('tab', { name: 'Runtime events', exact: true }).click()
    const failedRead = page.waitForResponse(response => response.url().endsWith(path) && response.status() === 503)
    await modal.getByRole('tab', { name: 'Model HTTP', exact: true }).click()
    await failedRead
    await expect(modal.locator('.trace-model-record')).toContainText(calls.find(item => item.purpose === 'conversation' && item.turn === 2)!.id)
    await expect(modal.getByRole('alert')).toHaveCount(0)
  })
})

test.describe('early HTTP failure', () => {
  test.use({ modelFailure: { status: 403, body: { error: { message: 'Forbidden fixture, key test-key' } } } })

  test('a request that fails before any trace steps still has a debug entrance', async ({ page, vista }) => {
    await setWorkspaceDebug(vista, true)
    await page.reload()
    await page.locator('.sender-card textarea').fill('Fail immediately')
    await page.locator('.sender-card textarea').press('Enter')
    await expect(page.locator('.run-failure-message')).toContainText('Forbidden fixture, key [redacted]')
    await page.getByRole('button', { name: 'Debug details', exact: true }).click()
    const modal = page.getByRole('dialog', { name: 'Debug details', exact: true })
    await modal.getByRole('tab', { name: 'Model HTTP', exact: true }).click()
    await expect(modal.locator('.trace-model-record')).toContainText('HTTP 403')
    await expect(modal.locator('.trace-model-record')).toContainText('Forbidden fixture, key [redacted]')
    await expect(modal.locator('.trace-model-record')).not.toContainText('test-key')
    await expect(page.getByRole('button', { name: 'Execution process', exact: true })).toHaveCount(0)
  })
})

test('uncaptured requests keep footer debug trigger without extra trace rows and settings can clear saved records', async ({ page, context, vista }) => {
  await page.reload()
  await page.locator('.sender-card textarea').fill('Run without debug')
  await page.locator('.sender-card textarea').press('Enter')
  await expect(page.locator('article.assistant')).toContainText('Mock reply: Hi')
  await expect(page.getByRole('button', { name: 'Debug details', exact: true })).toHaveCount(0)
  // Enabling workspace debug mode syncs live via SSE without adding an extra trace row for a plain reply.
  await setWorkspaceDebug(vista, true)
  const footerDebug = page.locator('article.assistant .reply-footer .trace-debug-trigger')
  await expect(footerDebug).toHaveCount(1)
  await expect(page.locator('.run-trace .trace-status-row')).toHaveCount(0)
  await footerDebug.click()
  const modal = page.getByRole('dialog', { name: 'Debug details', exact: true })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await modal.getByRole('button', { name: 'Copy events', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('"events"')
  await modal.getByRole('tab', { name: 'Model HTTP', exact: true }).click()
  await expect(modal.getByRole('status').locator('.ui-empty-description')).toHaveText('No saved records for this execution. Earlier requests cannot be recovered.')
  await expect(modal.locator('.trace-model-record')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // Workspace debug mode is scoped per workspace: a second workspace stays disabled.
  const other = await vista.api('/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Isolated Debug' }) })
  const otherDebug = await fetch(`${vista.origin}/workspaces/${other.id}/api/debug`)
  expect(otherDebug.ok).toBe(true)
  expect((await otherDebug.json()).enabled).toBe(false)

  // Send one captured turn, then clear saved records from About -> Advanced settings -> Debug mode.
  await page.locator('.sender-card textarea').fill('Capture and clear')
  await page.locator('.sender-card textarea').press('Enter')
  await expect(page.locator('article.assistant')).toHaveCount(2)
  await expect.poll(async () => (await vista.api('/debug')).diagnostics.records).toBeGreaterThan(0)
  await page.goto(vista.origin + '/settings/about')
  const debugDialog = await openAboutAdvanced(page, 'Debug mode')
  await expect(debugDialog.locator('.debug-diagnostics-usage')).not.toContainText(/^0 records/)
  await debugDialog.getByRole('button', { name: 'Clear records', exact: true }).click()
  await page.locator('.debug-clear-popover').getByRole('button', { name: 'Clear records', exact: true }).click()
  await expect(debugDialog.locator('.debug-diagnostics-usage')).toContainText(/^0 records/)
  expect((await vista.api('/debug')).diagnostics.records).toBe(0)
})

test('diagnostic bundle includes the last request beyond sixteen and never copies a partial result', async ({ page, context, vista }) => {
  await setWorkspaceDebug(vista, true)
  await page.reload()
  await page.locator('.sender-card textarea').fill('Inspect long diagnostic bundle')
  await page.locator('.sender-card textarea').press('Enter')
  await expect(page.locator('article.assistant')).toContainText('Mock reply: Hi')
  const sessionPath = new URL(page.url()).pathname
  const [{ runId }] = await vista.api(`${sessionPath}/messages`)
  const path = `${sessionPath}/runs/${runId}/diagnostics`
  await expect.poll(async () => (await vista.api(path)).length).toBeGreaterThan(0)
  const [sample] = await vista.api(path) as ModelDiagnosticSummary[]
  const record = await vista.api(`${path}/${sample.id}`) as ModelDiagnosticRecord
  const calls = Array.from({ length: 18 }, (_, index) => ({ ...sample, id: `request-${index}` }))
  let rejectLast = false
  await page.route(`**/api${path}`, route => route.fulfill({ json: calls }))
  await page.route(`**/api${path}/*`, route => {
    const id = route.request().url().split('/').at(-1)
    if (rejectLast && id === 'request-17') return route.fulfill({ status: 503 })
    return route.fulfill({ json: { ...record, id } })
  })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByRole('button', { name: 'Debug details', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Debug details', exact: true })
  const copy = modal.getByRole('button', { name: 'Copy diagnostic bundle', exact: true })
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
  await copy.click()
  await expect.poll(clipboard).toContain('request-17')
  const bundle = JSON.parse(await clipboard())
  expect(bundle.runId).toBe(runId)
  expect(bundle.modelDiagnostics.map((item: ModelDiagnosticRecord) => item.id)).toEqual(calls.map(item => item.id))
  expect(bundle.modelDiagnostics.at(-1).exchanges).toEqual(record.exchanges)
  expect(bundle.events.some((event: { kind: string }) => event.kind === 'run_finished')).toBe(true)
  rejectLast = true
  await page.evaluate(() => navigator.clipboard.writeText('unchanged'))
  await copy.click()
  await expect(modal.getByRole('alert')).toContainText('Could not copy.')
  expect(await clipboard()).toBe('unchanged')
  rejectLast = false
  await copy.click()
  await expect.poll(clipboard).toContain('request-17')
  await expect(modal.getByRole('alert')).toHaveCount(0)
})
