import type { Page, Response } from '@playwright/test'
import { test, expect } from './fixtures'
import { openSettingsSection } from './settings-navigation'

const isSettings = (response: Response, method: string) =>
  new URL(response.url()).pathname === '/api/agent-settings' && response.request().method() === method
const formats = (page: Page) => page.getByRole('group', { name: 'Rich reply formatting', exact: true })
const card = (page: Page, label: 'Markdown' | 'HTML') => formats(page).getByRole('button', { name: label, exact: true })
const delegationOn = (page: Page) => page.locator('button[aria-labelledby="delegation-on-label"]')
const changePreferences = (preferences: { htmlReplies?: boolean; delegationEnabled?: boolean }) => ({ method: 'PUT', body: JSON.stringify(preferences) })

function waitForInterest(page: Page, active: boolean) {
  return page.waitForResponse(response => response.ok()
    && new URL(response.url()).pathname === '/api/events/subscriptions'
    && response.request().postDataJSON().topics.includes('agent-settings') === active)
}

async function holdPreferenceSave(page: Page) {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/agent-settings', async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  })
  return release
}

test('reply format preview cards explain both modes and save independently @responsive', async ({ page, hasTouch, vista }) => {
  await page.goto(`${vista.origin}/settings/personalization`)
  const markdown = card(page, 'Markdown'), html = card(page, 'HTML')
  await expect(markdown).toBeEnabled()
  await expect(html).toBeEnabled()
  await expect(markdown).toHaveAttribute('aria-pressed', 'true')
  await expect(html).toHaveAttribute('aria-pressed', 'false')
  await expect(formats(page).getByRole('button')).toHaveCount(2)
  await expect(formats(page).locator('.reply-format-preview')).toHaveCount(2)
  await expect(page.locator('.personalization-settings-content > section').last()).toHaveAttribute('aria-labelledby', 'html-replies-heading')
  await expect(markdown).toHaveAccessibleDescription(/headings, paragraphs, and tables using Vista.*Past replies and runs in progress/)
  await expect(html).toHaveAccessibleDescription(/customize the layout and appearance.*interaction when needed.*Past replies and runs in progress/)
  for (const enabled of [true, false]) {
    const selected = enabled ? html : markdown
    const other = enabled ? markdown : html
    const saved = page.waitForResponse(response => isSettings(response, 'PUT'))
    if (!enabled) {
      await selected.focus()
      await selected.press('Space')
    } else if (hasTouch) await selected.tap()
    else await selected.click()
    const response = await saved
    expect(response.request().postDataJSON()).toEqual({ htmlReplies: enabled })
    expect(response.status()).toBe(200)
    expect(await response.json()).toEqual({ delegationEnabled: true, htmlReplies: enabled, version: expect.any(String) })
    await expect(selected).toHaveAttribute('aria-pressed', 'true')
    await expect(other).toHaveAttribute('aria-pressed', 'false')
    if (!enabled) await expect(selected).toBeFocused()
    await page.reload()
    await expect(selected).toBeEnabled()
    await expect(selected).toHaveAttribute('aria-pressed', 'true')
    await expect(other).toHaveAttribute('aria-pressed', 'false')
  }
})

test('delegation and HTML preferences push without a GET, and a reconnect recovers them without replacing an editor draft', async ({ page, vista }) => {
  test.setTimeout(60_000)
  const reads: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/agent-settings' && request.method() === 'GET') reads.push(request.url())
  })
  const subscribed = waitForInterest(page, true)
  await page.goto(`${vista.origin}/settings/personalization`)
  await subscribed
  await expect(card(page, 'HTML')).toBeEnabled()
  const delegation = delegationOn(page)
  await expect(delegation).toHaveAttribute('aria-pressed', 'true')
  expect(reads).toHaveLength(1)

  await page.getByRole('button', { name: 'Full-screen editor', exact: true }).click()
  const editor = page.getByRole('textbox', { name: 'Global instructions', exact: true })
  await editor.fill('Unsaved instructions stay here.')
  const behindEditor = page.locator('button[aria-labelledby="html-replies-html"]')
  await vista.api('/agent-settings', changePreferences({ delegationEnabled: false, htmlReplies: true }))
  await expect(delegation).toHaveAttribute('aria-pressed', 'false')
  await expect(behindEditor).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.ui-result-toast[data-state="open"]')).toHaveCount(0)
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
    expect(persisted).toMatchObject({ delegationEnabled: false, htmlReplies: true })
    await vista.api('/agent-settings', changePreferences({ delegationEnabled: true, htmlReplies: false }))
    const failed = page.waitForResponse(response => isSettings(response, 'GET') && response.status() === 503)
    const recovered = page.waitForResponse(response => isSettings(response, 'GET') && response.ok())
    releaseReconnect()
    await failed
    expect(await (await recovered).json()).toMatchObject({ delegationEnabled: true, htmlReplies: false })
    await expect(delegation).toHaveAttribute('aria-pressed', 'true')
    await expect(behindEditor).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('.ui-result-toast[data-state="open"]')).toHaveCount(0)
    await expect(editor).toHaveValue('Unsaved instructions stay here.')
    expect(reads).toHaveLength(3)
  } finally { releaseReconnect() }

  await page.getByRole('button', { name: 'Exit full screen', exact: true }).click()
  await expect(editor).toBeHidden()
  const released = waitForInterest(page, false)
  await openSettingsSection(page, 'general')
  await released
  await expect(formats(page)).toHaveCount(0)
})

test('a late delegation save cannot roll back either preference or report a superseded change', async ({ page, vista }) => {
  const subscribed = waitForInterest(page, true)
  await page.goto(`${vista.origin}/settings/personalization`)
  await subscribed
  const off = page.getByRole('group', { name: 'Agent delegation', exact: true }).getByRole('button', { name: 'Off', exact: true })
  const html = card(page, 'HTML')
  await expect(off).toBeEnabled()
  await expect(off).toHaveAttribute('aria-pressed', 'false')
  const release = await holdPreferenceSave(page)
  try {
    await off.click()
    await expect(off).toBeDisabled()
    await expect(off).toHaveAttribute('aria-pressed', 'true')
    await vista.api('/agent-settings', changePreferences({ delegationEnabled: true, htmlReplies: true }))
    await expect(off).toHaveAttribute('aria-pressed', 'false')
    await expect(html).toHaveAttribute('aria-pressed', 'true')
    const ack = page.waitForResponse(response => isSettings(response, 'PUT'))
    release()
    const response = await ack
    expect(response.request().postDataJSON()).toEqual({ delegationEnabled: false })
    expect(response.status()).toBe(200)
    expect(await response.json()).toEqual({ delegationEnabled: false, htmlReplies: false, version: expect.any(String) })
    await expect(off).toBeEnabled()
    await expect(off).toHaveAttribute('aria-pressed', 'false')
    await expect(html).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.ui-result-toast[data-state="open"]')).toHaveCount(0)
  } finally { release() }
})

for (const sameValue of [false, true]) {
  test(sameValue ? 'a delayed HTML reply receipt survives a newer matching preference'
    : 'a delayed HTML reply save cannot overwrite a newer pushed preference', async ({ page, vista }) => {
    const subscribed = waitForInterest(page, true)
    await page.goto(`${vista.origin}/settings/personalization`)
    await subscribed
    const control = card(page, 'HTML')
    await expect(control).toBeEnabled()
    const release = await holdPreferenceSave(page)
    try {
      await control.click()
      await expect(control).toBeDisabled()
      await expect(control).toHaveAttribute('aria-pressed', 'true')
      await vista.api('/agent-settings', changePreferences({ delegationEnabled: false, htmlReplies: false }))
      await expect(delegationOn(page)).toHaveAttribute('aria-pressed', 'false')
      await expect(control).toHaveAttribute('aria-pressed', 'false')
      if (sameValue) {
        await vista.api('/agent-settings', changePreferences({ htmlReplies: true }))
        await expect(control).toHaveAttribute('aria-pressed', 'true')
      }
      const toast = page.locator('.ui-result-toast[data-state="open"]')
      await expect(toast).toHaveCount(0)
      release()
      await expect(control).toBeEnabled()
      await expect(control).toHaveAttribute('aria-pressed', String(sameValue))
      await expect(delegationOn(page)).toHaveAttribute('aria-pressed', 'false')
      if (sameValue) await expect(toast).toHaveText('Reply format set to HTML for new runs')
      else await expect(toast).toHaveCount(0)
    } finally { release() }
  })
}
