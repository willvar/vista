import { closeSettings, openSettingsSection } from './settings-navigation'
import { createHash } from 'node:crypto'
import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'
import type { Message } from '@vista/client'

test.use({ imageModel: true })

test.afterEach(async ({ vista }, info) => {
  if (info.status === info.expectedStatus) return
  const storage = await vista.api('/resource-storage', { signal: AbortSignal.timeout(2000) }).catch(error => ({ error: String(error) }))
  await info.attach('resource-storage-after-failure', { body: JSON.stringify(storage, null, 2), contentType: 'application/json' })
})

test('originals survive compaction and closing, and become cleanable only after the last owner is deleted', async ({ page, vista }, testInfo) => {
  const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lN8AAAAASUVORK5CYII=', 'base64')
  const hash = createHash('sha256').update(original).digest('hex')
  const first = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const second = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const idle = async (id: string) => expect.poll(async () => (await vista.api('/sessions')).find((item: any) => item.id === id)?.executing).toBe(false)
  const send = async (id: string, content: string, name?: string) => {
    const images = name ? [await vista.api(`/sessions/${id}/resources?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: original })] : []
    await vista.api(`/sessions/${id}/messages`, { method: 'POST', body: JSON.stringify({ content,
      images,
    }) })
    await idle(id)
  }
  await send(first.id, 'Inspect original details. ' + 'Keep verified details. '.repeat(180), 'first.png')
  await send(first.id, 'Keep working')
  const messages: Message[] = await vista.api(`/sessions/${first.id}/messages`)
  const source = messages.find(message => message.role === 'user' && (message.imageCount || 0) > 0)
  expect(source).toBeDefined()
  await page.goto(`${vista.origin}/sessions/${first.id}`)
  await page.getByRole('button', { name: 'Context', exact: true }).click()
  await page.getByRole('dialog', { name: 'Context', exact: true }).getByRole('button', { name: 'Compact context', exact: true }).click()
  await expect.poll(async () => (await vista.api(`/sessions/${first.id}/context`))?.phase).toBe('compacted')
  expect((await vista.api(`/sessions/${first.id}/messages`)).filter((item: any) => !item.contextSummary)).toEqual(messages)
  await page.reload()
  const sequence = source!.sequence
  await scrollToConversationEntry(page, `.message-row[data-timeline-sequence="${sequence}"]`, sequence)
  const thumbnail = page.locator('article.user .message-images img')
  await expect(thumbnail).toHaveCount(1)
  await thumbnail.scrollIntoViewIfNeeded()
  await expect.poll(() => thumbnail.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
  const retained = await page.request.get(`${vista.origin}/api/sessions/${first.id}/resources/${hash}`)
  expect(retained.status()).toBe(200)
  expect(await retained.body()).toEqual(original)
  await send(second.id, 'Same original, another session', 'second.png')
  await vista.api(`/sessions/${second.id}/close`, { method: 'POST', body: '{}' })
  let statusReads = 0
  let cleanRequests = 0
  await page.route('**/api/resource-storage', route => {
    if (route.request().method() === 'GET') {
      statusReads++
    }
    if (route.request().method() === 'POST' && route.request().postDataJSON().action === 'clean') {
      cleanRequests++
      if (cleanRequests === 1) return route.fulfill({ status: 503, body: 'Temporary cleanup failure' })
      // Acknowledgement starts the operation; only its SSE result completes it.
      // Hold the real cleanup until the progress view has been checked.
      return vista.api('/resource-storage').then(status => route.fulfill({ status: 202, json: {
        ...status, phase: 'running', action: 'clean', deletedCount: 0, deletedBytes: 0,
      } }))
    }
    return route.continue()
  })
  await page.goto(`${vista.origin}/settings/general`)
  await openSettingsSection(page, 'storage')
  const cards = page.locator('.storage-card')
  await expect(cards).toHaveCount(3)
  await expect(cards.nth(0)).toContainText('1 file')
  await expect(cards.nth(1)).toContainText('1 file')
  await expect(cards.nth(2)).toContainText('0 files')
  expect(statusReads).toBeLessThanOrEqual(1)
  const clean = page.getByRole('button', { name: 'Clean unreferenced resources', exact: true })
  await expect(clean).toBeDisabled()
  await vista.api(`/sessions/${first.id}`, { method: 'DELETE' })
  await expect(page.getByRole('button', { name: 'Refresh usage', exact: true })).toHaveCount(0)
  await expect(clean).toBeDisabled()
  const shared = await page.request.get(`${vista.origin}/api/sessions/${second.id}/resources/${hash}`)
  expect(shared.status()).toBe(200)
  expect(await shared.body()).toEqual(original)
  await vista.api(`/sessions/${second.id}`, { method: 'DELETE' })

  await expect(cards.nth(1)).toContainText('0 files')
  await expect(cards.nth(2)).toContainText('1 file')
  await expect(clean).toBeEnabled()
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => localStorage.setItem('vista-appearance', value), theme)
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(clean).toBeEnabled()
    await clean.scrollIntoViewIfNeeded()
    const layout = await page.locator('.resource-storage-settings').evaluate(element => {
      const box = element.getBoundingClientRect()
      return { left: box.left, right: box.right, width: innerWidth, overflow: element.scrollWidth - element.clientWidth }
    })
    expect(layout.left).toBeGreaterThanOrEqual(0)
    expect(layout.right).toBeLessThanOrEqual(layout.width)
    expect(layout.overflow).toBeLessThanOrEqual(2)
    await page.screenshot({ path: testInfo.outputPath(`resource-storage-${theme}.png`), animations: 'disabled' })
  }
  await clean.click()
  const confirmation = page.getByRole('dialog', { name: 'Clean unreferenced resources', exact: true })
  await expect(confirmation).toContainText(`1 file, ${original.length} B`)
  expect(cleanRequests).toBe(0)
  await expect(cards.nth(0)).toContainText('1 file')
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(confirmation).toBeHidden()
  expect(cleanRequests).toBe(0)
  await clean.click()
  await expect(confirmation).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(confirmation).toBeHidden()
  await expect(page.locator('.resource-storage-settings')).toBeVisible()
  expect(cleanRequests).toBe(0)
  await clean.click()
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(confirmation.getByRole('alert')).toContainText('Temporary cleanup failure')
  await expect(cards.nth(0)).toContainText('1 file')
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(confirmation).toBeHidden()
  await expect(page.locator('.resource-storage-settings').getByRole('alert')).toContainText('Temporary cleanup failure')
  await clean.click()
  await expect(confirmation.getByRole('alert')).toHaveCount(0)
  const acknowledged = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resource-storage' && response.status() === 202)
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
  await acknowledged
  await expect(confirmation.locator('.batch-operation-progress')).toContainText('Cleaning unreferenced resources…')
  await expect(confirmation.getByRole('progressbar')).toHaveAttribute('data-state', 'indeterminate')
  await page.keyboard.press('Escape')
  await page.mouse.click(2, 2)
  await expect(confirmation).toBeVisible()
  await expect(confirmation.getByRole('button')).toHaveCount(0)
  await expect(cards.nth(0)).toContainText('1 file')
  await expect(page.locator('.resource-storage-settings .storage-progress')).toHaveCount(0)
  const readsBeforeCompletion = statusReads
  await page.screenshot({ path: testInfo.outputPath('resource-cleanup-progress.png'), animations: 'disabled' })
  await vista.api('/resource-storage', { method: 'POST', body: JSON.stringify({ action: 'clean' }) })
  await expect(confirmation).toBeHidden()
  await expect(page.locator('.storage-progress')).toContainText(`Cleaned 1 file and freed ${original.length} B.`)
  expect(cleanRequests).toBe(2)
  await expect(cards.nth(0)).toContainText('0 files')
  await expect(clean).toBeDisabled()
  expect(statusReads).toBe(readsBeforeCompletion)
  await openSettingsSection(page, 'general')
  await openSettingsSection(page, 'storage')
  await expect(cards.nth(0)).toContainText('0 files')
  await expect(page.locator('.storage-progress')).toHaveCount(0)
  await closeSettings(page)
  if (testInfo.project.name !== 'desktop') await page.getByRole('button', { name: 'Open sessions', exact: true }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await openSettingsSection(page, 'storage')
  await expect(cards.nth(0)).toContainText('0 files')
  await expect(page.locator('.storage-progress')).toHaveCount(0)
  expect(cleanRequests).toBe(2)
  expect((await vista.api('/resource-storage')).deletedCount).toBe(1)
  await page.reload()
  await expect(cards.nth(0)).toContainText('0 files')
  await expect(page.locator('.storage-progress')).toHaveCount(0)
})

for (const kind of ['local', 's3'] as const) {
  test(`capacity changes on the current ${kind} backend are bounded and revision checked`, { tag: '@responsive' }, async ({ page, vista }) => {
    const mib = 1048576
    const initial = await vista.api('/resource-storage')
    const config = { ...initial.config, current: { kind }, revision: 'capacity-a' }
    const capacity = { configured: true, limitBytes: 10 * mib, usedBytes: 4 * mib, reservedBytes: mib, availableBytes: 5 * mib, emergencyBytes: mib, emergencyTargetBytes: 2 * mib }
    const writes: unknown[] = []
    let reads = 0
    // Keep the fixture's backend and revision stable: the native server's
    // automatic scan would otherwise replace this synthetic snapshot via SSE.
    await page.route('**/api/events/subscriptions', route => {
      const data = route.request().postDataJSON()
      data.topics = data.topics.filter((topic: string) => topic !== 'storage')
      return route.continue({ postData: JSON.stringify(data) })
    })
    await page.route('**/api/resource-storage', route => {
      if (route.request().method() === 'GET') reads++
      else {
        const body = route.request().postDataJSON()
        writes.push(body)
        if (writes.length === 1) return route.fulfill({ status: 507, body: 'insufficient capacity' })
        config.revision = 'capacity-b'
        capacity.limitBytes = body.capacityBytes
        capacity.availableBytes = Math.max(0, body.capacityBytes - 5 * mib)
      }
      return route.fulfill({ json: { ...initial, phase: 'idle', capacity, config } })
    })
    await page.goto(`${vista.origin}/settings/general`)
    await openSettingsSection(page, 'storage')
    const panel = page.locator('.storage-capacity')
    await expect(panel.getByText('Resource capacity limit: 10 MiB', { exact: true })).toBeVisible()
    await expect(panel).toContainText('Remaining quota5 MiB')
    await expect(panel).toContainText('Used4 MiB')
    await expect(panel).toContainText('Reserved for uploads1 MiB')
    await expect(panel).toContainText('1 MiB of 2 MiB')
    await panel.getByRole('button', { name: 'Change limit' }).click()
    await expect(panel.getByText(/The first local limit preallocates disk space/)).toHaveCount(0)
    const input = panel.getByRole('textbox'), save = panel.getByRole('button', { name: 'Save changes' })
    for (const value of ['4', '-1', '1.5', '9999999999999999', ...(kind === 'local' ? ['0'] : [])]) {
      await input.fill(value)
      await expect(save).toBeDisabled()
    }
    await input.fill('12')
    await save.click()
    await expect(panel.getByRole('alert')).toContainText('Not enough storage')
    await expect(input).toHaveValue('12')
    const amount = kind === 'local' ? 11 : 0
    await input.fill(String(amount))
    await save.click()
    await expect(page.locator('.ui-result-toast:visible')).toHaveText('Capacity updated.')
    await expect(panel.getByText(`Resource capacity limit: ${kind === 'local' ? '11 MiB' : 'No limit'}`, { exact: true })).toBeVisible()
    if (kind === 's3') {
      await expect(panel.getByText('Actual storage still depends on the storage service and local staging space.', { exact: true })).toBeVisible()
      await expect(panel.getByText('Remaining quota', { exact: true })).toHaveCount(0)
    }
    expect(writes).toEqual([12, amount].map(n => ({ action: 'capacity', revision: 'capacity-a', capacityBytes: n * mib })))
    expect(reads).toBe(1)
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2)
  })
}
