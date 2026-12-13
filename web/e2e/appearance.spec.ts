import { closeSettings } from './settings-navigation'
import { scrollToConversationEntry } from './conversation-scroll'
import { test, expect } from './fixtures'

test('appearance follows the system, persists an override, and leaves the conversation draft intact', async ({ page, vista }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.goto(vista.origin + '/settings/general')
  const choices = page.locator('.appearance-options')
  await expect(choices.getByRole('button', { name: 'System', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await choices.getByRole('button', { name: 'Light', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await expect(choices.getByRole('button', { name: 'Light', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('settings-light.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await choices.getByRole('button', { name: 'Dark', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('settings-dark.png') })
  await choices.getByRole('button', { name: 'System', exact: true }).click()
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await closeSettings(page)
  await page.locator('.sender-card textarea').fill('Keep this draft when switching themes.')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('.sender-card textarea')).toHaveValue('Keep this draft when switching themes.')
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('workspace-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('workspace-light.png') })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(testInfo.project.use.viewport!.width + 2)
})

test('Triad uses the Vista theme and serves a static browser icon', async ({ page, vista }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto(vista.origin)
  const mark = page.locator('.brand-home .vista-mark')
  // The desktop sidebar is always present; on phones it opens from the drawer.
  await expect(mark.locator('.vista-mark-light')).toHaveCSS('display', 'block')
  await expect(mark.locator('.vista-mark-dark')).toHaveCSS('display', 'none')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(mark.locator('.vista-mark-light')).toHaveCSS('display', 'none')
  await expect(mark.locator('.vista-mark-dark')).toHaveCSS('display', 'block')
  const href = await page.locator('link[rel="icon"]').getAttribute('href')
  expect(href).toBeTruthy()
  const icon = await page.request.get(new URL(href!, vista.origin).href)
  expect(icon.ok()).toBeTruthy()
  expect(icon.headers()['content-type']).toContain('image/svg+xml')
  const svg = await icon.text()
  expect(svg).toContain('prefers-color-scheme: dark')
  expect(svg).not.toContain('<animate')
})

test('appearance updates in another open tab without reloading it', async ({ page, context, vista }) => {
  const other = await context.newPage()
  await other.goto(vista.origin)
  await page.bringToFront()
  await page.goto(vista.origin + '/settings/general')
  await page.locator('.appearance-options').getByRole('button', { name: 'Dark', exact: true }).click()
  await expect(other.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.locator('.appearance-options').getByRole('button', { name: 'Light', exact: true }).click()
  await expect(other.locator('html')).toHaveAttribute('data-theme', 'light')
  await other.close()
})

test('native titlebar reports appearance and replaces only the wide sidebar brand @desktop-only', async ({ page, vista }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto(vista.origin)
  const brand = page.locator('.sidebar-brand')
  await expect(brand).toBeVisible()
  // The actual shell consumes the navigation; a 204 leaves the test document in place.
  await page.route('**/__vista_desktop_locale/**', route => route.fulfill({ status: 204 }))
  const reported = (appearance: string) => page.waitForRequest(request => {
    const url = new URL(request.url())
    return url.pathname.startsWith('/__vista_desktop_locale/') && url.search === `?appearance=${appearance}`
  })
  const dark = reported('dark')
  await page.evaluate(() => {
    Reflect.set(window, '_wails', { flags: { vistaDesktopLocaleOrigin: location.origin } })
    document.documentElement.setAttribute('data-vista-quiet-titlebar', '')
    window.dispatchEvent(new Event('vista:quiet-titlebar-ready'))
  })
  await dark
  await expect(brand).toBeHidden()
  const light = reported('light')
  await page.emulateMedia({ colorScheme: 'light' })
  await light
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.setViewportSize({ width: 760, height: 700 })
  await expect(brand).toHaveCSS('display', 'flex')
})

test('desktop tray reports both the chosen and effective appearance @desktop-only', async ({ page, vista }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto(vista.origin + '/settings/general')
  const choices = page.locator('.appearance-options')
  await expect(choices.getByRole('button', { name: 'System', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.route('**/__vista_desktop_locale/**', route => route.fulfill({ status: 204 }))
  const reported = (appearance: string, mode: string) => page.waitForRequest(request => {
    const url = new URL(request.url())
    return url.pathname.startsWith('/__vista_desktop_locale/') && url.search === `?appearance=${appearance}&mode=${mode}`
  })
  const initial = reported('dark', 'system')
  await page.evaluate(() => {
    // Native clients need not install a custom caption (e.g. Linux X11).
    Reflect.set(window, '_wails', { flags: { vistaDesktopLocaleOrigin: location.origin, vistaDesktopTrayAppearance: true } })
    window.dispatchEvent(new Event('wails:runtime-config-ready'))
  })
  await initial
  const choose = async (label: string, appearance: string, mode: string) => {
    const report = reported(appearance, mode)
    await choices.getByRole('button', { name: label, exact: true }).click()
    await report
  }
  await choose('Dark', 'dark', 'dark') // Same pixels, but must persist the override.
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await choose('Light', 'light', 'light')
  await choose('System', 'light', 'system')
  const systemDark = reported('dark', 'system')
  await page.emulateMedia({ colorScheme: 'dark' })
  await systemDark
})

test.describe('appearance during execution', () => {
  test.use({ progressCalls: 1 })

  test('changing theme preserves streaming text, completion and execution details', async ({ page, vista }, testInfo) => {
    await page.reload()
    const release = vista.pauseModelReplies(true)
    try {
      const input = page.locator('.sender-card textarea')
      await input.fill('Inspect the current implementation')
      await input.press('Control+Enter')
      await expect(page.locator('.main-output')).toContainText('Progress 1.')
      await page.emulateMedia({ colorScheme: 'dark' })
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
      await expect(page.locator('.main-output')).toContainText('Progress 1.')
      await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeEnabled()
      await page.screenshot({ path: testInfo.outputPath('streaming-dark.png'), animations: 'disabled' })
      release()
      const reply = page.locator('article.assistant:not(.main-output)')
      await expect(reply).toHaveCount(1)
      await expect(reply).toContainText('Final progress answer.')
      await scrollToConversationEntry(page, '[data-step-key="reasoning/main/1"]')
      await expect(page.locator('.run-trace .trace-reasoning')).toHaveCount(2)
      await expect(page.locator('.run-trace .trace-reasoning').first()).toHaveText('Private progress reasoning.')
      await expect(page.locator('.trace-reasoning button')).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('conversation-dark.png'), animations: 'disabled' })
      await page.reload()
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
      await scrollToConversationEntry(page, '[data-step-key="reasoning/main/1"]')
      await expect(page.locator('.main-output')).toHaveCount(1)
      await expect(reply).toHaveCount(1)
      await expect(reply).toContainText('Final progress answer.')
    } finally { release() }
  })
})
