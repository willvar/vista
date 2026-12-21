import { createHash } from 'node:crypto'
import type { AgentSettingsUpdate } from '@vista/client'
import { initialAgentSettings, installMockStateStream } from './state-stream-fixture'
import { openSettingsSection } from './settings-navigation'
import { test, expect } from './frontend-fixture'
import type { Locator, Page } from '@playwright/test'
import { fillTextFixture } from './text-fixture'

async function mockAgentSettings(page: Page, origin: string, section = 'general') {
  const instructions = 'Keep responses concise.'
  const saved = { ...initialAgentSettings, instructions, instructionsSha256: createHash('sha256').update(instructions).digest('hex') }
  const puts: AgentSettingsUpdate[] = []
  let revision = 0
  const forbidden: string[] = []
  const unexpected: string[] = []
  await page.addInitScript(() => {
    if (!localStorage.getItem('vista-language')) localStorage.setItem('vista-language', 'en')
  })
  await installMockStateStream(page)
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.slice(4)
    const method = request.method()
    const reply = (json: unknown) => route.fulfill({ json })
    if (path === '/activity' && method === 'POST') return route.fulfill({ status: 204 })
    if (path === '/agent-settings' && method === 'GET') return reply(saved)
    if (path === '/agent-settings' && method === 'PUT') {
      const body: AgentSettingsUpdate = request.postDataJSON()
      puts.push(body)
      if (body.instructions !== undefined && typeof body.instructions !== 'string'
        || body.delegationEnabled !== undefined && typeof body.delegationEnabled !== 'boolean'
        || body.htmlReplies !== undefined && typeof body.htmlReplies !== 'boolean'
        || body.automaticTitles !== undefined && typeof body.automaticTitles !== 'boolean') {
        return route.fulfill({ status: 400, body: 'Invalid settings' })
      }
      const { expectedSha256, ...changes } = body
      if (changes.instructions !== undefined) {
        if (expectedSha256 !== saved.instructionsSha256) return route.fulfill({ status: 409, body: 'Instructions changed' })
        saved.instructionsSha256 = createHash('sha256').update(changes.instructions).digest('hex')
      }
      Object.assign(saved, changes)
      const instructionsSha256 = changes.instructions === undefined ? undefined : saved.instructionsSha256
      if (changes.delegationEnabled !== undefined || changes.htmlReplies !== undefined) {
        saved.version = `mock-state:${++revision}`
        const { delegationEnabled, htmlReplies, version } = saved
        return reply({ delegationEnabled, htmlReplies, version, instructionsSha256 })
      }
      return instructionsSha256 ? reply({ instructionsSha256 }) : route.fulfill({ status: 204 })
    }
    if (method !== 'GET') { forbidden.push(`${method} ${path}`); return route.abort() }
    if (path === '/workspaces/default') return reply({ id: 'default', name: '' })
    if (path === '/preferences') return reply({ userId: 'settings-user', manualModelKey: '', reasoningByModelId: {} })
    if (path === '/models') return reply({ default: '', models: [] })
    if (path === '/sessions') return reply([])
    if (path === '/status') return reply({ state: 'running', sessions: { total: 0, open: 0, closed: 0, running: 0, workers: 0 }, workerMetrics: [] })
    unexpected.push(`${method} ${path}`)
    return route.fulfill({ status: 404, body: 'Unmocked API request' })
  })
  await page.goto(`${origin}/settings/${section}`)
  if (section === 'general') await expect(page.getByRole('group', { name: 'Color mode', exact: true })).toBeVisible()
  else await expect(page.getByRole('heading', { name: 'Global instructions', exact: true })).toBeVisible()
  return { saved, puts, forbidden, unexpected }
}

async function reachable(control: Locator) {
  await control.scrollIntoViewIfNeeded()
  await expect(control).toBeVisible()
  const bounds = await control.evaluate(element => {
    const rect = element.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight, uncovered: !!hit && (hit === element || element.contains(hit)) }
  })
  expect(bounds.left).toBeGreaterThanOrEqual(-1)
  expect(bounds.right).toBeLessThanOrEqual(bounds.width + 1)
  expect(bounds.top).toBeGreaterThanOrEqual(-1)
  expect(bounds.bottom).toBeLessThanOrEqual(bounds.height + 1)
  expect(bounds.uncovered).toBe(true)
}

async function noHorizontalOverflow(page: Page) {
  const result = await page.locator('.settings-page:visible').evaluate(section => {
    const modal = section.closest('.ui-modal-container')!
    const content = section.querySelector('.settings-content')!
    return {
      viewport: innerWidth,
      page: document.documentElement.scrollWidth,
      modal: modal.scrollWidth - modal.clientWidth,
      content: content.scrollWidth - content.clientWidth,
      form: Math.max(0, ...Array.from(section.querySelectorAll('form'), form => form.scrollWidth - form.clientWidth)),
    }
  })
  expect(result.page).toBeLessThanOrEqual(result.viewport + 2)
  expect(result.modal).toBeLessThanOrEqual(2)
  expect(result.content).toBeLessThanOrEqual(2)
  expect(result.form).toBeLessThanOrEqual(2)
}

test('automatic titles toggle persists at the bottom of General with an independent update', async ({ page, mockOrigin }) => {
  const fixture = await mockAgentSettings(page, mockOrigin)
  const setting = page.locator('.automatic-title-setting')
  const toggle = setting.getByRole('switch', { name: 'Generate conversation titles', exact: true })
  await expect(toggle).toBeEnabled()
  await expect(toggle).toBeChecked()
  await expect(setting).toContainText('extra model request')
  await reachable(toggle)
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect.poll(() => fixture.puts).toEqual([{ automaticTitles: false }])
  await expect(page.locator('.ui-result-toast[data-state="open"]')).toHaveText('Turned off: Generate conversation titles')
  expect(fixture.saved.instructions).toBe('Keep responses concise.')
  expect(fixture.saved.delegationEnabled).toBe(true)
  await noHorizontalOverflow(page)
  const layout = await setting.evaluate(element => {
    const label = element.querySelector('label')!.getBoundingClientRect()
    const toggle = element.querySelector('[role="switch"]')!.getBoundingClientRect()
    return { switchLeft: toggle.left, labelRight: label.right, isLast: element === element.parentElement!.lastElementChild }
  })
  expect(layout.isLast).toBe(true)
  expect(layout.switchLeft).toBeGreaterThan(layout.labelRight)
  await page.reload()
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect.poll(() => fixture.puts).toEqual([{ automaticTitles: false }, { automaticTitles: true }])
  await openSettingsSection(page, 'personalization')
  await expect(toggle).toHaveCount(0)
  expect(fixture.forbidden).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('Personalization saves delegation and instructions independently @responsive', async ({ page, mockOrigin, hasTouch }, testInfo) => {
  const fixture = await mockAgentSettings(page, mockOrigin)
  const settings = page.locator('.settings-page:visible')
  const choices = settings.getByRole('group', { name: 'Agent delegation', exact: true })
  const off = choices.getByRole('button', { name: 'Off', exact: true })
  const on = choices.getByRole('button', { name: 'On', exact: true })
  await expect(settings.locator('.settings-nav a[aria-current="page"]')).toHaveText('General')
  await expect(choices).toHaveCount(0)
  await openSettingsSection(page, 'personalization')
  await expect(choices.getByRole('button')).toHaveCount(2)
  await expect(choices.locator('.delegation-preview')).toHaveCount(2)
  await expect(choices.locator('.settings-preview-hint').first()).not.toHaveCSS('text-wrap-style', 'balance')
  await expect(settings.locator('.delegation-setting').getByRole('switch')).toHaveCount(0)
  await expect(off).toHaveAccessibleDescription(/One agent.*consistent.*may miss some angles/)
  await expect(on).toHaveAccessibleDescription(/split work.*different angles.*more tokens.*miss or misread/)
  await expect(on).toBeEnabled()
  await expect(on).toHaveAttribute('aria-pressed', 'true')
  await expect(off).toHaveAttribute('aria-pressed', 'false')
  await on.click() // Selecting the active card must not write again.
  await expect(settings.getByRole('textbox', { name: 'Global instructions', exact: true })).toHaveCount(0)
  await expect(settings.getByRole('spinbutton')).toHaveCount(0)
  await expect(settings.getByRole('complementary', { name: 'Want to add rules for a specific folder?', exact: true })).toContainText('AGENTS.md')
  await settings.getByRole('button', { name: 'Full-screen editor', exact: true }).click()
  const instructionsDialog = page.getByRole('dialog', { name: 'Global instructions', exact: true })
  const instructions = instructionsDialog.getByRole('textbox', { name: 'Global instructions', exact: true })
  await instructions.fill('Keep this instruction draft unsaved.')
  await instructions.press('Escape')
  await expect(instructionsDialog).toBeHidden()
  const url = page.url()
  await reachable(off)
  if (hasTouch) await off.locator('.delegation-preview').tap()
  else await off.press('Space')
  await expect(off).toHaveAttribute('aria-pressed', 'true')
  await expect(on).toHaveAttribute('aria-pressed', 'false')
  await expect(off).toBeEnabled()
  if (!hasTouch) await expect(off).toBeFocused()
  expect(fixture.puts).toEqual([{ delegationEnabled: false }])
  expect(fixture.saved.instructions).toBe('Keep responses concise.')
  await expect(page).toHaveURL(url)
  const receipt = page.locator('.ui-result-toast[data-state="open"]')
  await expect(receipt).toHaveText('Turned off: Agent delegation')
  await expect(receipt).toHaveCount(1)
  await page.screenshot({ path: testInfo.outputPath('agent-delegation-saved.png'), animations: 'disabled' })
  await noHorizontalOverflow(page)
  await settings.getByRole('button', { name: 'Full-screen editor', exact: true }).click()
  await expect(instructions).toHaveValue('Keep this instruction draft unsaved.')
  const saveInstructions = instructionsDialog.getByRole('button', { name: 'Save changes', exact: true })
  await instructions.fill('Use project instructions before changing code.\n保留用户指定的限制。')
  await saveInstructions.click()
  await expect.poll(() => fixture.puts.length).toBe(2)
  expect(fixture.puts[1]).toEqual({ instructions: 'Use project instructions before changing code.\n保留用户指定的限制。', expectedSha256: createHash('sha256').update('Keep responses concise.').digest('hex') })
  expect(fixture.saved.delegationEnabled).toBe(false)
  await page.reload()
  await expect(instructionsDialog).toBeVisible()
  await expect(instructions).toHaveValue(fixture.saved.instructions)
  await page.goBack()
  await expect(instructionsDialog).toBeHidden()
  await expect(page).toHaveURL(url)
  await page.goForward()
  await expect(instructions).toBeFocused()
  await expect(saveInstructions).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(on).toBeEnabled()
  await expect(off).toHaveAttribute('aria-pressed', 'true')
  await on.locator('.delegation-preview').click()
  await expect(receipt).toHaveText('Turned on: Agent delegation')
  await expect(on).toHaveAttribute('aria-pressed', 'true')
  await expect(off).toHaveAttribute('aria-pressed', 'false')
  expect(fixture.puts.slice(2)).toEqual([{ delegationEnabled: true }])
  expect(fixture.forbidden).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('full-screen instructions keep an unsaved draft, focus the editor and save long content', async ({ page, mockOrigin }, testInfo) => {
  test.setTimeout(60_000)
  // Old editor bookmarks now lead to the inline setting, not a phantom layer.
  const fixture = await mockAgentSettings(page, mockOrigin, 'personalization?layer=delegation:')
  await expect(page).toHaveURL(`${mockOrigin}/settings/personalization`)
  const settings = page.locator('.settings-page:visible')
  const expand = settings.getByRole('button', { name: 'Full-screen editor', exact: true })
  await expect(settings.getByRole('textbox', { name: 'Global instructions', exact: true })).toHaveCount(0)
  await expect(settings.getByRole('button', { name: 'Save changes', exact: true })).toHaveCount(0)
  await expect(settings.locator('.instructions-figure')).toBeVisible()
  await expand.click()
  const dialog = page.locator('.instructions-editor-modal')
  const editor = dialog.getByRole('textbox', { name: 'Global instructions', exact: true })
  const save = dialog.getByRole('button', { name: 'Save changes', exact: true })
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue(fixture.saved.instructions)
  await expect(save).toBeDisabled()
  const draft = Array.from({ length: 1800 }, (_, index) => `${index + 1}. Keep this constraint.`).join('\n') + '\n保留用户指定的要求。'
  await fillTextFixture(editor, draft)
  const viewport = page.viewportSize()!
  const bounds = await dialog.boundingBox()
  expect(bounds!.x).toBe(0)
  expect(bounds!.y).toBe(0)
  expect(bounds!.width).toBe(viewport.width)
  expect(bounds!.height).toBe(viewport.height)
  await reachable(editor)
  expect(await editor.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true)
  await editor.evaluate(element => { element.scrollTop = element.scrollHeight })
  expect(await editor.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
  await reachable(save)
  await page.screenshot({ path: testInfo.outputPath('instructions-fullscreen-light.png'), animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.screenshot({ path: testInfo.outputPath('instructions-fullscreen-dark.png'), animations: 'disabled' })
  await editor.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(expand).toBeFocused()
  expect(fixture.puts).toEqual([])
  await expand.click()
  await expect(editor).toHaveValue(draft)
  await fillTextFixture(editor, '中'.repeat(18000))
  expect(await editor.evaluate(element => (element as HTMLTextAreaElement).checkValidity())).toBe(true)
  await dialog.getByRole('button', { name: 'Exit full screen', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expand.click()
  await expect(editor).toHaveValue('中'.repeat(18000))
  await fillTextFixture(editor, draft)
  await save.click()
  await expect.poll(() => fixture.puts).toEqual([{ instructions: draft, expectedSha256: createHash('sha256').update('Keep responses concise.').digest('hex') }])
  await expect(save).toBeDisabled()
  await page.reload()
  await expect(dialog).toBeVisible()
  await expect(editor).toHaveValue(draft)
  await expect(save).toBeDisabled()
  expect(fixture.forbidden).toEqual([])
  expect(fixture.unexpected).toEqual([])
})

test('General and Personalization remain usable in English and Chinese', async ({ page, mockOrigin }, testInfo) => {
  const fixture = await mockAgentSettings(page, mockOrigin)
  for (const language of ['en', 'zh-CN']) {
    await page.evaluate(value => localStorage.setItem('vista-language', value), language)
    await page.goto(`${mockOrigin}/settings/general`)
    const settings = page.locator('.settings-page:visible')
    const labels = language === 'en' ? { delegation: 'Agent delegation', instructions: 'Global instructions', expand: 'Full-screen editor', exit: 'Exit full screen', save: 'Save changes' } : { delegation: '智能体委派', instructions: '全局提示词', expand: '全屏编辑', exit: '退出全屏', save: '保存更改' }
    await expect(settings.getByRole('group', { name: language === 'en' ? 'Color mode' : '颜色模式', exact: true })).toBeVisible()
    await expect(settings.locator('.settings-nav')).not.toContainText(/Agent|Subagent/i)
    await expect(settings.locator('.automatic-title-setting')).toBeVisible()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: testInfo.outputPath(`appearance-${language}.png`), animations: 'disabled' })
    await openSettingsSection(page, 'personalization')
    await expect(settings.getByRole('heading', { name: labels.instructions, exact: true })).toBeVisible()
    const choices = settings.getByRole('group', { name: labels.delegation, exact: true })
    const off = choices.getByRole('button', { name: language === 'en' ? 'Off' : '关闭', exact: true })
    const on = choices.getByRole('button', { name: language === 'en' ? 'On' : '开启', exact: true })
    await expect(choices.locator('.settings-preview-label')).toHaveText(language === 'en' ? ['Off', 'On'] : ['关闭', '开启'])
    await expect(on).toBeEnabled()
    await expect(on).toHaveAttribute('aria-pressed', 'true')
    await expect(off).toHaveAccessibleDescription(language === 'en' ? /consistent.*may miss some angles/ : /全程处理.*思路更连贯.*可能顾此失彼/)
    await expect(on).toHaveAccessibleDescription(language === 'en' ? /different angles.*more tokens.*miss or misread/ : /多角度复核.*可能多耗词元.*漏传或误读/)
    await expect(settings.getByRole('region', { name: labels.delegation, exact: true })).not.toContainText(/default|automatic|默认|自动/i)
    await expect(settings.locator('.instructions-figure')).toBeVisible()
    await expect(settings.getByRole('spinbutton')).toHaveCount(0)
    await expect(settings.getByRole('textbox')).toHaveCount(0)
    await noHorizontalOverflow(page)
    await reachable(off)
    await reachable(on)
    await page.screenshot({ path: testInfo.outputPath(`agent-delegation-${language}.png`), animations: 'disabled' })
    await settings.getByRole('button', { name: labels.expand, exact: true }).click()
    const editor = page.locator('.instructions-editor-modal')
    await expect(editor).not.toContainText(fixture.saved.instructionsPath)
    await expect(editor.getByRole('textbox', { name: labels.instructions, exact: true })).toBeFocused()
    await editor.getByRole('textbox', { name: labels.instructions, exact: true }).fill(language === 'en' ? 'Follow the review checklist.' : '遵循审核清单。')
    await reachable(editor.getByRole('button', { name: labels.save, exact: true }))
    await expect(editor.getByRole('button', { name: labels.save, exact: true })).toBeEnabled()
    await editor.getByRole('button', { name: labels.exit, exact: true }).click()
    await expect(editor).toBeHidden()
    await expect(settings).toBeVisible()
  }
  expect(fixture.puts).toEqual([])
  expect(fixture.forbidden).toEqual([])
  expect(fixture.unexpected).toEqual([])
})


test('desktop-only login startup uses the native setting without a server request @responsive', async ({ page, mockOrigin }) => {
  await mockAgentSettings(page, mockOrigin)
  const token = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.replace('I', '2').replace('O', '3')
  let commands = 0
  await page.route('**/__vista_desktop_locale/**', route => route.fulfill({ status: 204 }))
  await page.route('**/__vista_desktop_login/**', async route => {
    expect(new URL(route.request().url()).pathname).toBe(`/__vista_desktop_login/${token}/enable`)
    commands++
    await route.fulfill({ status: 204 })
  })
  await page.goto(`${mockOrigin}/settings/general`)
  const launch = page.getByRole('switch', { name: 'Launch Vista at login' })
  await expect(launch).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'General', exact: true })).toBeVisible()
  await page.evaluate(({ origin, token }) => {
    Object.assign(window, { _wails: { environment: { OS: 'linux' }, flags: { vistaDesktopLocaleOrigin: origin, vistaLoginToken: token, vistaLoginAvailable: true, vistaLoginEnabled: false } } })
    window.dispatchEvent(new Event('wails:runtime-config-ready'))
  }, { origin: mockOrigin, token })
  await expect(page.getByRole('heading', { name: 'General', exact: true })).toBeVisible()
  await expect(launch).not.toBeChecked()
  await launch.click()
  await expect.poll(() => commands).toBe(1)
  await expect(launch).not.toBeChecked()
  await expect(page.locator('.ui-result-toast[data-state="open"]')).toHaveCount(0)
  await page.evaluate(() => {
    const w = window as Window & { _wails?: { flags: { vistaLoginEnabled: boolean } } }
    w._wails!.flags.vistaLoginEnabled = true
    window.dispatchEvent(new Event('wails:runtime-config-ready'))
  })
  await expect(launch).toBeChecked()
  await expect(page.locator('.ui-result-toast[data-state="open"]')).toHaveText('Turned on: Launch Vista at login')
})
