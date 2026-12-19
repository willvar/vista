import { openAboutAdvanced } from './settings-navigation'
import { test, expect } from './fixtures'
import { deferPointerDownFrames } from './deferred-frames'
import type { UserAgentSettings } from '@vista/client'

test('the built version is sent in the default Worker User-Agent', { tag: ['@release-version', '@desktop-only'] }, async ({ vista }) => {
  const version = process.env.VISTA_EXPECT_VERSION || 'dev'
  expect((await vista.api('/status')).version).toBe(version)
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Version probe' }) })
  await expect.poll(() => vista.modelUserAgents[0]).toMatch(/^vista\/\S+ \((Linux|Windows|macOS); (x86_64|arm64)\)$/)
  expect(vista.modelUserAgents[0]!.split(' ', 1)[0]).toBe(`vista/${version.replace(/^v/, '')}`)
})

test('a long User-Agent preview fits the phone settings panel', { tag: '@mobile-only' }, async ({ page, vista }, info) => {
  await page.goto(vista.origin + '/settings/about')
  await openAboutAdvanced(page, 'User-Agent')
  const region = page.getByRole('region', { name: 'User-Agent', exact: true })
  await region.getByRole('combobox', { name: 'Preset', exact: true }).click()
  await page.getByRole('option', { name: 'Custom', exact: true }).click()
  const custom = 'MyClient/2.0 (' + 'details; '.repeat(50) + 'test)'
  await region.getByRole('textbox', { name: 'Custom UA', exact: true }).fill(custom)
  const preview = region.locator('.user-agent-preview code')
  await expect(preview).toHaveText('User-Agent: ' + custom)
  await page.emulateMedia({ colorScheme: 'dark' })
  await preview.scrollIntoViewIfNeeded()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(info.project.use.viewport!.width + 2)
})

test('UA presets preview exact headers and custom changes reach a resident Worker', async ({ page, vista }, testInfo) => {
  const initial = await vista.api('/user-agent') as UserAgentSettings
  expect(initial.preset).toBe('vista')
  const version = (await vista.api('/status')).version.replace(/^v/, '')
  expect(initial.value.split(' ', 1)[0]).toBe('vista/' + version)
  expect(initial.value).toMatch(/^vista\/\S+ \((Linux|Windows|macOS); (x86_64|arm64)\)$/)
  expect(initial.presets.map(preset => preset.id)).toEqual(expect.arrayContaining(['gemini-cli', 'kimi-code', 'cline', 'github-copilot']))
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  async function send(content: string, value: string) {
    const count = vista.modelUserAgents.length
    await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content }) })
    await expect.poll(() => vista.modelUserAgents.length).toBeGreaterThan(count)
    await expect.poll(async () => (await vista.api('/sessions')).find((item: { id: string }) => item.id === session.id).executing).toBe(false)
    expect(vista.modelUserAgents.at(-1)).toBe(value)
  }
  await send('First request', initial.value)
  const workerPID = (await vista.api('/status')).workerMetrics.find((worker: { sessionId: string }) => worker.sessionId === session.id)?.pid
  expect(workerPID).toBeGreaterThan(0)
  const reads: string[] = []
  page.on('request', request => { if (request.method() === 'GET' && /\/api\/(?:user-agent|server-config)$/.test(new URL(request.url()).pathname)) reads.push(new URL(request.url()).pathname) })
  await page.goto(vista.origin + '/settings/about')
  await expect(page.locator('.about-brand')).toBeVisible()
  await expect(page.locator('.settings-page .tabler-icon-adjustments')).toHaveCount(1)
  await expect(page.locator('.settings-page .user-agent-setting, .settings-page .memory-settings, .settings-page .server-config-setting, .settings-page .debug-mode-setting')).toHaveCount(0)
  expect(reads).toEqual([])
  const advanced = await openAboutAdvanced(page)
  await expect(advanced.getByRole('tab', { name: 'Debug mode', exact: true })).toBeVisible()
  await expect.poll(() => reads.sort()).toEqual(['/api/server-config', '/api/user-agent'])
  const region = page.getByRole('region', { name: 'User-Agent', exact: true })
  await expect(region.locator(':scope > p').first()).toContainText('Login, token exchange, and special channels keep their own client identities.')
  await expect(region.locator('.user-agent-preview>span')).toHaveText('General request preview')
  const preview = region.locator('.user-agent-preview code')
  const save = page.locator('.about-advanced-modal .ui-modal-footer').getByRole('button', { name: 'Save changes', exact: true })
  await expect(preview).toHaveText('User-Agent: ' + initial.value)
  await expect(save).toBeDisabled()
  for (const preset of initial.presets) {
    await region.getByRole('combobox', { name: 'Preset', exact: true }).click()
    await page.locator('.ui-select-dropdown:visible .ui-select-item-option').filter({ hasText: new RegExp('^' + preset.name + '$') }).click()
    await expect(preview).toHaveText('User-Agent: ' + preset.value)
  }
  // Preview alone has not modified the saved selection.
  expect((await vista.api('/user-agent')).preset).toBe('vista')
  await save.click()
  await expect(save).not.toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  await expect(region).toHaveAttribute('aria-busy', 'false')
  const selected = initial.presets.at(-1)!
  expect((await vista.api('/user-agent')).preset).toBe(selected.id)
  await send('Preset request', selected.value)
  await region.getByRole('combobox', { name: 'Preset', exact: true }).click()
  await page.locator('.ui-select-dropdown:visible .ui-select-item-option').filter({ hasText: /^Custom$/ }).click()
  await expect(save).toBeEnabled()
  await expect(region.locator('[data-field-path=custom] .schema-error')).toHaveCount(0)
  const input = region.getByRole('textbox', { name: 'Custom UA', exact: true })
  await input.fill('客户端/1')
  await expect(save).toBeEnabled()
  await save.click()
  await expect(region.locator('[data-field-path=custom] .schema-error')).toBeVisible()
  const custom = 'MyClient/2.0 (' + 'details; '.repeat(50) + 'test)'
  await input.fill(custom)
  await expect(preview).toHaveText('User-Agent: ' + custom)
  await save.click()
  await expect(save).not.toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  await expect(region).toHaveAttribute('aria-busy', 'false')
  await send('Custom request', custom)
  const currentPID = (await vista.api('/status')).workerMetrics.find((worker: { sessionId: string }) => worker.sessionId === session.id)?.pid
  expect(currentPID).toBe(workerPID)
  await page.reload()
  await openAboutAdvanced(page)
  await expect(input).toHaveValue(custom)
  await expect(preview).toHaveText('User-Agent: ' + custom)
  await page.emulateMedia({ colorScheme: 'dark' })
  await preview.scrollIntoViewIfNeeded()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(testInfo.project.use.viewport!.width + 2)
  await region.screenshot({ path: testInfo.outputPath('user-agent-dark.png'), animations: 'disabled' })
})

test('UA save errors retain the draft and allow retry', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  let rejected = false
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/user-agent', async route => {
    if (route.request().method() === 'PUT' && !rejected) {
      rejected = true
      await route.fulfill({ status: 500, body: 'could not save User-Agent settings' })
    } else if (route.request().method() === 'PUT') {
      const response = await route.fetch()
      await held
      await route.fulfill({ response })
    } else await route.continue()
  })
  await page.goto(vista.origin + '/settings/about')
  await openAboutAdvanced(page, 'User-Agent')
  const region = page.getByRole('region', { name: 'User-Agent', exact: true })
  await region.getByRole('combobox', { name: 'Preset', exact: true }).click()
  await page.getByRole('option', { name: 'Custom', exact: true }).click()
  const input = region.getByRole('textbox', { name: 'Custom UA', exact: true })
  await input.fill('RetainedClient/1')
  const save = page.locator('.about-advanced-modal .ui-modal-footer').getByRole('button', { name: 'Save changes', exact: true })
  await save.click()
  await expect(region.getByRole('alert')).toContainText('could not save User-Agent settings')
  await expect(input).toHaveValue('RetainedClient/1')
  expect((await vista.api('/user-agent')).preset).toBe('vista')
  let releaseFrames: (() => Promise<number>) | undefined
  try {
    await save.click()
    await expect(region).toHaveAttribute('aria-busy', 'true')
    await expect(page.locator('.about-advanced-modal .ui-modal-close:visible, .about-advanced-modal .ui-modal-back:visible')).toBeDisabled()
    if (!isMobile) releaseFrames = await deferPointerDownFrames(page.locator('.ui-modal-wrap:visible').last())
    await page.locator('.ui-modal-wrap:visible').last().click({ position: { x: 5, y: 5 } })
    await page.keyboard.press('Escape')
    await expect(page.locator('.about-advanced-modal')).toBeVisible()
    await expect(input).toHaveValue('RetainedClient/1')
  } finally { release() }
  await expect(save).toBeDisabled()
  await expect(region).toHaveAttribute('aria-busy', 'false')
  if (releaseFrames) expect(await releaseFrames()).toBeGreaterThan(0)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(page.locator('.about-advanced-modal [role="dialog"]')).toHaveAttribute('data-state', 'open')
  await expect(page.locator('.about-advanced-modal')).toBeVisible()
  await expect(input).toHaveValue('RetainedClient/1')
  await expect(region.getByRole('alert')).toHaveCount(0)
  expect((await vista.api('/user-agent')).value).toBe('RetainedClient/1')
  if (page.viewportSize()!.width <= 830) {
    const back = page.locator('.about-advanced-modal .ui-modal-back')
    await back.click()
    await expect(page.locator('.advanced-settings-directory')).toBeVisible()
    await back.click()
  } else await page.locator('.ui-modal-wrap:visible').last().click({ position: { x: 5, y: 5 } })
  await expect(page.locator('.about-advanced-modal')).toHaveCount(0)
  await expect(page).toHaveURL(/\/settings\/about$/)
  await expect(page.locator('.settings-page').getByRole('button', { name: 'Advanced settings', exact: true })).toBeFocused()
})
