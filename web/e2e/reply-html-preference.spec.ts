import type { Page, Response } from '@playwright/test'
import { test, expect } from './fixtures'
import { openSettingsSection } from './settings-navigation'

const isSettings = (response: Response, method: string) =>
  new URL(response.url()).pathname === '/api/agent-settings' && response.request().method() === method
const toggle = (page: Page) => page.getByRole('switch', { name: 'Rich reply formatting', exact: true })
const changeReplyPreference = (htmlReplies: boolean) => ({ method: 'PUT', body: JSON.stringify({ htmlReplies }) })

function waitForInterest(page: Page, active: boolean) {
  return page.waitForResponse(response => response.ok()
    && new URL(response.url()).pathname === '/api/events/subscriptions'
    && response.request().postDataJSON().topics.includes('agent-settings') === active)
}

test('HTML replies default off, explain both formats, and save independently @responsive', async ({ page, vista }) => {
  await page.goto(`${vista.origin}/settings/personalization`)
  const control = toggle(page)
  await expect(control).toBeEnabled()
  await expect(control).not.toBeChecked()
  await expect(page.locator('.personalization-settings-content > section').last()).toHaveAttribute('aria-labelledby', 'html-replies-heading')
  await expect(control).toHaveAccessibleDescription(/HTML.*interactive charts and layouts.*Markdown.*images, tables, and math formulas.*Past replies and runs in progress.*Asking and answering questions/)
  for (const enabled of [true, false]) {
    const saved = page.waitForResponse(response => isSettings(response, 'PUT'))
    await control.click()
    const response = await saved
    expect(response.request().postDataJSON()).toEqual({ htmlReplies: enabled })
    expect(response.ok()).toBe(true)
    await expect(control).toBeChecked({ checked: enabled })
    await page.reload()
    await expect(control).toBeEnabled()
    await expect(control).toBeChecked({ checked: enabled })
  }
})

test('HTML reply preference pushes without a GET, and a reconnect recovers it without replacing an editor draft', async ({ page, vista }) => {
  test.setTimeout(60_000)
  const reads: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/agent-settings' && request.method() === 'GET') reads.push(request.url())
  })
  const subscribed = waitForInterest(page, true)
  await page.goto(`${vista.origin}/settings/personalization`)
  await subscribed
  await expect(toggle(page)).toBeEnabled()
  expect(reads).toHaveLength(1)

  await page.getByRole('button', { name: 'Full-screen editor', exact: true }).click()
  const editor = page.getByRole('textbox', { name: 'Global instructions', exact: true })
  await editor.fill('Unsaved instructions stay here.')
  const behindEditor = page.locator('input[aria-labelledby="html-replies-heading"]')
  await vista.api('/agent-settings', changeReplyPreference(true))
  await expect(behindEditor).toBeChecked()
  await expect(editor).toHaveValue('Unsaved instructions stay here.')
  expect(reads).toHaveLength(1)

  // Restart only this fixture's service and hold the next SSE open until the
  // second client commits. The initial checkpoint has no preference payload.
  let releaseReconnect!: () => void
  const reconnect = new Promise<void>(resolve => { releaseReconnect = resolve })
  await page.route(url => url.pathname === '/api/events', async route => {
    await reconnect
    await route.continue()
  })
  let failNextRead = true
  await page.route('**/api/agent-settings', route => {
    if (route.request().method() !== 'GET' || !failNextRead) return route.continue()
    failNextRead = false
    return route.fulfill({ status: 503, body: 'Temporary preference read failure' })
  })
  try {
    await vista.restart()
    const persisted = await vista.api('/agent-settings')
    expect(persisted.htmlReplies).toBe(true)
    await vista.api('/agent-settings', changeReplyPreference(false))
    const failed = page.waitForResponse(response => isSettings(response, 'GET') && response.status() === 503)
    const recovered = page.waitForResponse(response => isSettings(response, 'GET') && response.ok())
    releaseReconnect()
    await failed
    expect((await (await recovered).json()).htmlReplies).toBe(false)
    await expect(behindEditor).not.toBeChecked()
    await expect(editor).toHaveValue('Unsaved instructions stay here.')
    expect(reads).toHaveLength(3)
  } finally { releaseReconnect() }

  await page.getByRole('button', { name: 'Exit full screen', exact: true }).click()
  await expect(editor).toBeHidden()
  const released = waitForInterest(page, false)
  await openSettingsSection(page, 'general')
  await released
  await expect(toggle(page)).toHaveCount(0)
})

test('a delayed HTML reply save cannot overwrite a newer pushed preference', async ({ page, vista }) => {
  const subscribed = waitForInterest(page, true)
  await page.goto(`${vista.origin}/settings/personalization`)
  await subscribed
  const control = toggle(page)
  await expect(control).toBeEnabled()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/agent-settings', async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  })
  try {
    await control.click()
    await expect(control).toBeDisabled()
    await expect(control).toBeChecked()
    await vista.api('/agent-settings', changeReplyPreference(false))
    await expect(control).not.toBeChecked()
    release()
    await expect(control).toBeEnabled()
    await expect(control).not.toBeChecked()
  } finally { release() }
})
