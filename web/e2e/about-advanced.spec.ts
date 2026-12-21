import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, setWorkspaceDebug } from './fixtures'
import { confirmAdvancedDebugDraft, openAboutAdvanced } from './settings-navigation'

test('About lists the client runtime separately from the host OS @responsive', async ({ page, vista }) => {
  await page.goto(vista.origin + '/settings/about')
  const info = page.locator('.about-build-info')
  const runtime = info.locator('dt:text-is("Runtime environment") + dd')
  await expect(runtime).toHaveText('Browser')
  await expect(info.locator('dt:text-is("Host OS") + dd + dt')).toHaveText('Runtime environment')
  const hostOS = info.locator('dt:text-is("Host OS") + dd')
  const serverOS = await hostOS.innerText()

  // Direct About navigation may render before the desktop runtime is ready.
  await page.evaluate(() => {
    Object.assign(window, { _wails: { environment: { OS: 'windows' } } })
    window.dispatchEvent(new Event('wails:runtime-config-ready'))
  })
  await expect(runtime).toHaveText('Desktop app · Wails · WebView2')
  await page.evaluate(() => {
    Object.assign(window, { _wails: {
      environment: { OS: 'linux' },
      flags: { vistaWailsVersion: '3.1.0', vistaWebViewVersion: '2.54.2' },
    } })
    window.dispatchEvent(new Event('wails:runtime-config-ready'))
  })
  await expect(runtime).toHaveText('Desktop app · Wails 3.1.0 · WebKitGTK 2.54.2')
  await expect(hostOS).toHaveText(serverOS)

  const fontFamily = (element: Element) => getComputedStyle(element.firstElementChild ?? element).fontFamily
  expect(await hostOS.evaluate(fontFamily), 'host and runtime values use the same font').toBe(await runtime.evaluate(fontFamily))

  await page.evaluate(() => localStorage.setItem('vista-language', 'zh-CN'))
  await page.reload()
  await expect(info.locator('dt:text-is("宿主系统") + dd')).toHaveText(serverOS)
  await expect(info.locator('dt:text-is("宿主系统") + dd + dt')).toHaveText('运行环境')
})

test('About keeps Restart unless a native tray controls this origin @responsive', async ({ page, vista }) => {
  await page.goto(vista.origin + '/settings/about')
  const restart = page.locator('.restart-vista-setting').getByRole('button', { name: 'Restart Vista', exact: true })
  const runtime = page.locator('.about-build-info dt:text-is("Runtime environment") + dd')
  const client = (os: string, origin?: string) => page.evaluate(({ os, origin }) => {
    Object.assign(window, { _wails: { environment: { OS: os }, flags: { vistaRestartTrayOrigin: origin } } })
    window.dispatchEvent(new Event('wails:runtime-config-ready'))
  }, { os, origin })

  await expect(restart).toBeVisible()
  await client('windows')
  await expect(runtime).toHaveText('Desktop app · Wails · WebView2')
  await expect(restart).toBeVisible()
  await client('windows', 'http://127.0.0.1:1')
  await expect(restart).toBeVisible()
  await client('windows', vista.origin)
  await expect(restart).toHaveCount(0)
  await client('windows')
  await expect(restart).toBeVisible()

  await restart.click()
  const confirmation = page.locator('.restart-vista-modal')
  await expect(confirmation).toBeVisible()
  await client('windows', vista.origin)
  await expect(confirmation).toBeVisible()
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(restart).toHaveCount(0)

  await client('linux', vista.origin)
  await expect(runtime).toHaveText('Desktop app · Wails · WebKitGTK')
  await expect(restart).toHaveCount(0)
  await client('linux')
  await expect(restart).toBeVisible()
  await client('darwin', vista.origin)
  await expect(runtime).toHaveText('Desktop app · Wails · WKWebView')
  await expect(restart).toHaveCount(0)
  await client('darwin')
  await expect(restart).toBeVisible()
})

for (const host of ['android', 'ios'] as const) {
  test(`About identifies the ${host} preview and hides desktop service controls @responsive`, async ({ page, vista }) => {
    await page.addInitScript(kind => Object.assign(window, kind === 'ios'
      ? { _vistaIOSApp: true }
      : { _vistaAndroidApp: true, _vistaAndroidWebViewLabel: 'Test WebView 14.0' }), host)
    await page.goto(vista.origin + '/settings/about')
    await expect(page.locator('.about-build-info dt:text-is("Runtime environment") + dd')).toHaveText(
      host === 'ios' ? 'iOS app · WKWebView' : 'Android app · Test WebView 14.0',
    )
    await expect(page.locator('.restart-vista-setting')).toHaveCount(0)
    await page.goto(`${vista.origin}/settings/about?layer=advanced:&layer=advanced-section:server`)
    await expect(page).toHaveURL(url => url.searchParams.getAll('layer').join(',') === 'advanced:')
    const dialog = await openAboutAdvanced(page)
    if (page.viewportSize()!.width <= 830) {
      await expect(dialog.getByRole('button', { name: 'Service configuration', exact: true })).toHaveCount(0)
      await expect(dialog.getByRole('button', { name: 'Debug mode', exact: true })).toBeVisible()
    } else {
      await expect(dialog.getByRole('tab', { name: 'Service configuration', exact: true })).toHaveCount(0)
      await expect(dialog.getByRole('tab', { name: 'Debug mode', exact: true })).toBeVisible()
    }
  })
}

const footer = (page: import('@playwright/test').Page) => page.locator('.about-advanced-modal .ui-modal-footer')

test('advanced tabs retain shared drafts and one save applies all tabs @responsive', async ({ page, vista }, testInfo) => {
  const runningPort = new URL(vista.origin).port
  const savedPort = runningPort === '5186' ? 5187 : 5186
  // The fixture starts with a port override. Seed a different saved port.
  const configPath = join(vista.stateDirectory, '..', 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  writeFileSync(configPath, JSON.stringify({ ...config, server: { port: savedPort } }))
  const reads: string[] = [], writes: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (!/^\/api\/(user-agent|server-config|memory-config|debug)$/.test(path)) return
    if (request.method() === 'GET') reads.push(path)
    if (request.method() === 'PUT') writes.push(path)
  })
  await page.goto(vista.origin + '/settings/about')
  expect(reads).toEqual([])
  const narrow = page.viewportSize()!.width <= 830
  const menuStyle = (menu: import('@playwright/test').Locator) => menu.evaluate(element => {
    const selected = element.querySelector('.settings-directory-row.active, .settings-directory-row[data-selected]')!
    const rail = getComputedStyle(element), row = getComputedStyle(selected)
    const frame = element.closest('.ui-modal-container')!
    const rect = frame.getBoundingClientRect(), header = frame.querySelector('.ui-modal-header')!.getBoundingClientRect(), sidebar = element.getBoundingClientRect()
    return { frame: { headerLeft: Math.round(header.left - rect.left), headerTop: Math.round(header.top - rect.top),
      headerRight: Math.round(rect.right - header.right), headerHeight: Math.round(header.height),
      sidebarLeft: Math.round(sidebar.left - rect.left), sidebarGap: Math.round(sidebar.top - header.bottom) },
      rail: { padding: rail.padding, gap: rail.gap, background: rail.backgroundColor, border: rail.borderRight },
      row: { padding: row.padding, gap: row.gap, radius: row.borderRadius, color: row.color, background: row.backgroundColor,
        font: row.fontSize, lineHeight: row.lineHeight, icons: [...selected.querySelectorAll(':scope > svg')].filter(icon => icon.getBoundingClientRect().width > 0).length } }
  })
  const outerStyle = narrow ? null : await menuStyle(page.locator('.settings-page .settings-nav'))
  const outerTopPadding = narrow ? null : await page.locator('.settings-page .settings-content').evaluate(el => getComputedStyle(el).paddingTop)
  const dialog = await openAboutAdvanced(page)
  const save = footer(page).getByRole('button', { name: 'Save changes', exact: true })
  const nav = dialog.getByRole('tablist', { name: 'Advanced settings', exact: true })
  if (narrow) {
    await expect(nav).toBeHidden()
    await expect(dialog.locator('.advanced-settings-directory button')).toHaveCount(4)
    await expect(dialog.getByRole('button', { name: 'Debug mode', exact: true })).toBeVisible()
  } else {
    await expect(dialog.getByRole('tab')).toHaveCount(4)
    await expect(nav).toHaveAttribute('aria-orientation', 'vertical')
    await expect(dialog.getByRole('tab', { name: 'User-Agent', exact: true })).toHaveAttribute('aria-selected', 'true')
    expect(await menuStyle(nav)).toEqual(outerStyle)
    expect(outerStyle?.row.icons).toBe(1)
    const tabs = await dialog.getByRole('tab').all()
    const positions = await Promise.all(tabs.map(tab => tab.boundingBox()))
    for (let i = 1; i < positions.length; i++) {
      expect(Math.abs(positions[i]!.x - positions[0]!.x)).toBeLessThanOrEqual(1)
      expect(positions[i]!.y).toBeGreaterThanOrEqual(positions[i - 1]!.y + positions[i - 1]!.height)
    }
    const panel = dialog.getByRole('tabpanel', { name: 'User-Agent', exact: true })
    await expect(panel).toHaveCSS('padding-top', outerTopPadding!)
    expect((await panel.boundingBox())!.x).toBeGreaterThan((await nav.boundingBox())!.x + (await nav.boundingBox())!.width)
    const address = page.url()
    const historyLength = await page.evaluate(() => history.length)
    await tabs[0]!.press('ArrowDown')
    await expect(tabs[1]!).toBeFocused()
    await expect(tabs[1]!).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(address)
    expect(await page.evaluate(() => history.length)).toBe(historyLength)
    await tabs[1]!.press('ArrowUp')
    await expect(tabs[0]!).toBeFocused()
    await expect(tabs[0]!).toHaveAttribute('aria-selected', 'true')
  }
  await expect.poll(() => [...reads].sort()).toEqual(['/api/debug', '/api/server-config', '/api/user-agent'])
  await openAboutAdvanced(page, 'Service configuration')
  await expect(dialog.getByRole('spinbutton', { name: 'Listening port', exact: true })).toHaveValue(runningPort)
  await expect(dialog.getByText(/^Current listening port:/)).toHaveCount(0)
  await expect(save).toBeDisabled()
  await openAboutAdvanced(page, 'User-Agent')
  await dialog.getByRole('combobox', { name: 'Preset', exact: true }).click()
  await page.getByRole('option', { name: 'Custom', exact: true }).click()
  await dialog.getByRole('textbox', { name: 'Custom UA', exact: true }).fill('TabbedClient/1')
  const bounds: number[] = []
  for (const label of ['Memory and capacity', 'Service configuration', 'Debug mode', 'User-Agent']) {
    const opened = await openAboutAdvanced(page, label)
    if (label === 'Debug mode') {
      await opened.getByRole('switch', { name: 'Debug mode', exact: true }).check()
      await confirmAdvancedDebugDraft(page)
    }
    bounds.push((await dialog.boundingBox())!.height)
    const button = await save.boundingBox()
    expect(button!.y).toBeGreaterThanOrEqual(0)
    expect(button!.y + button!.height).toBeLessThanOrEqual(testInfo.project.use.viewport!.height)
    if (label === 'Memory and capacity') {
      await dialog.getByRole('combobox', { name: 'Capacity preset', exact: true }).click()
      await page.getByRole('option', { name: '1 GiB', exact: true }).click()
    }
  }
  expect(Math.max(...bounds) - Math.min(...bounds)).toBeLessThanOrEqual(1)
  await expect(dialog.getByRole('textbox', { name: 'Custom UA', exact: true })).toHaveValue('TabbedClient/1')
  expect(writes).toEqual([])
  expect((await vista.api('/user-agent')).preset).toBe('vista')
  expect((await vista.api('/memory-config')).budgetMiB).toBe(2048)
  expect((await vista.api('/debug')).enabled).toBe(false)
  if (narrow) {
    await dialog.locator('.ui-modal-back').click()
    await expect(dialog.locator('.advanced-settings-directory')).toBeVisible()
  } else await openAboutAdvanced(page, 'Debug mode')
  await save.click()
  await expect(save).not.toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  await expect.poll(async () => (await vista.api('/user-agent')).value).toBe('TabbedClient/1')
  expect((await vista.api('/memory-config')).budgetMiB).toBe(1024)
  expect((await vista.api('/debug')).enabled).toBe(true)
  expect((await vista.api('/server-config')).config.port).toBe(savedPort)
  expect(writes).toEqual(['/api/user-agent', '/api/memory-config', '/api/debug'])
  expect([...reads].sort()).toEqual(['/api/debug', '/api/server-config', '/api/user-agent'])
  await openAboutAdvanced(page, 'Memory and capacity')
  await expect(dialog.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })).toHaveValue('1024')
  const memoryPanel = dialog.getByRole('tabpanel', { name: 'Memory and capacity', exact: true })
  expect(await memoryPanel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await memoryPanel.evaluate(element => { element.scrollTop = element.scrollHeight })
  if (narrow) {
    const panel = (await memoryPanel.boundingBox())!
    const dialogBox = (await dialog.boundingBox())!
    expect(panel.width).toBeGreaterThanOrEqual(dialogBox.width - 36)
    await expect(nav).toBeHidden()
  } else await expect(nav).toBeInViewport()
  await expect(save).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(testInfo.project.use.viewport!.width + 2)
  await page.screenshot({ path: testInfo.outputPath('advanced-tabs.png'), animations: 'disabled' })
})

test('invalid drafts lock other tabs and dismissal confirms discarding all tabs @responsive', async ({ page, vista }) => {
  const writes: string[] = []
  page.on('request', request => {
    if (request.method() === 'PUT' && /^\/api\/(user-agent|memory-config|server-config|debug)$/.test(new URL(request.url()).pathname)) writes.push(request.url())
  })
  await page.goto(vista.origin + '/settings/about')
  const narrow = page.viewportSize()!.width <= 830
  const dialog = await openAboutAdvanced(page, 'User-Agent')
  await dialog.getByRole('combobox', { name: 'Preset', exact: true }).click()
  await page.getByRole('option', { name: 'Custom', exact: true }).click()
  const input = dialog.getByRole('textbox', { name: 'Custom UA', exact: true })
  await input.fill('无效的 UA')
  if (narrow) {
    await dialog.locator('.ui-modal-back').click()
    await expect(dialog.locator('.advanced-settings-directory')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Memory and capacity', exact: true })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: 'Service configuration', exact: true })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: 'Debug mode', exact: true })).toBeDisabled()
    await openAboutAdvanced(page, 'User-Agent')
    await expect(input).toHaveValue('无效的 UA')
  } else {
    for (const label of ['Memory and capacity', 'Service configuration', 'Debug mode']) {
      const other = dialog.getByRole('tab', { name: label, exact: true })
      await expect(other).toBeDisabled()
      await expect(other).toHaveCSS('cursor', 'not-allowed')
      await other.click({ force: true })
    }
    const current = dialog.getByRole('tab', { name: 'User-Agent', exact: true })
    await current.focus()
    await current.press('ArrowDown')
    await expect(current).toHaveAttribute('aria-selected', 'true')
  }
  await footer(page).getByRole('button', { name: 'Save changes', exact: true }).click()
  if (!narrow) await expect(dialog.getByRole('tab', { name: 'User-Agent', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(input).toBeFocused()
  expect(writes).toEqual([])
  expect((await vista.api('/debug')).enabled).toBe(false)
  await input.fill('KeptDraft/1')
  const debug = await openAboutAdvanced(page, 'Debug mode')
  await debug.getByRole('switch', { name: 'Debug mode', exact: true }).check()
  await confirmAdvancedDebugDraft(page)
  await openAboutAdvanced(page, 'User-Agent')
  await page.keyboard.press('Escape')
  if (narrow) {
    await expect(dialog.locator('.advanced-settings-directory')).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Discard unsaved changes', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
  const discard = page.getByRole('dialog', { name: 'Discard unsaved changes', exact: true })
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(discard).toBeHidden()
  await openAboutAdvanced(page, 'User-Agent')
  await expect(input).toHaveValue('KeptDraft/1')
  if (narrow) {
    await dialog.locator('.ui-modal-back').click()
    await expect(dialog.locator('.advanced-settings-directory')).toBeVisible()
    await dialog.locator('.ui-modal-back').click()
  } else await page.locator('.ui-modal-wrap').filter({ has: dialog }).click({ position: { x: 5, y: 5 } })
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: 'Discard unsaved changes', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  const reopened = await openAboutAdvanced(page, 'Debug mode')
  await expect(reopened.getByRole('switch', { name: 'Debug mode', exact: true })).not.toBeChecked()
  expect(writes).toEqual([])
})

test('narrow Debug editor restores as a small dialog and commits only to the shared draft', { tag: ['@responsive', '@mobile-only'] }, async ({ page, vista }) => {
  const directoryURL = `${vista.origin}/settings/about?layer=advanced:`
  const debugURL = `${directoryURL}&layer=advanced-section:debug`
  await page.goto(debugURL)
  const popup = page.getByRole('dialog', { name: 'Debug mode', exact: true })
  const toggle = popup.getByRole('switch', { name: 'Debug mode', exact: true })
  const cancel = popup.getByRole('button', { name: 'Cancel', exact: true })
  await expect(toggle).toBeEnabled()
  const bounds = (await popup.boundingBox())!
  expect(bounds.width).toBeLessThan(page.viewportSize()!.width)
  expect(bounds.height).toBeLessThan(page.viewportSize()!.height)
  await expect(toggle).toHaveAccessibleDescription(/record HTTP headers, prompts and responses, with credentials redacted/)
  await page.reload()
  await expect(toggle).not.toBeChecked()
  await expect.poll(() => popup.evaluate(el => el.contains(document.activeElement))).toBe(true)
  await cancel.click()
  await expect(page).toHaveURL(directoryURL)
  const directory = page.getByRole('dialog', { name: 'Advanced settings', exact: true })
  const entry = directory.getByRole('button', { name: 'Debug mode', exact: true })
  await expect(entry).toBeFocused()
  await expect(entry).toHaveAccessibleDescription('Off')
  await entry.click()
  await toggle.check()
  await page.goBack()
  await expect(page).toHaveURL(directoryURL)
  await expect(entry).toHaveAccessibleDescription('Off')
  await page.goForward()
  await expect(page).toHaveURL(debugURL)
  await expect(toggle).not.toBeChecked()
  await toggle.check()
  await confirmAdvancedDebugDraft(page)
  await expect(entry).toBeFocused()
  await expect(popup).toBeHidden()
  await expect(entry).toHaveAccessibleDescription('On')
  expect((await vista.api('/debug')).enabled).toBe(false)
  await footer(page).getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect.poll(async () => (await vista.api('/debug')).enabled).toBe(true)
})

test('narrow advanced sections restore from links, return to the directory and preserve drafts', { tag: ['@responsive', '@mobile-only'] }, async ({ page, vista }) => {
  const about = `${vista.origin}/settings/about`
  const directoryURL = `${about}?layer=advanced:`
  const viewport = page.viewportSize()!
  const headerHeight = (dialog: import('@playwright/test').Locator) =>
    dialog.locator('.ui-modal-header').evaluate(el => Math.round(el.getBoundingClientRect().height))
  const rowStyle = (row: import('@playwright/test').Locator) => row.evaluate(el => {
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el)
    return { height: Math.round(rect.height), left: Math.round(rect.left), padding: style.padding, gap: style.gap,
      radius: style.borderRadius, borderBottom: style.borderBottomWidth, fontSize: style.fontSize, lineHeight: style.lineHeight,
      icons: el.querySelectorAll(':scope > svg').length }
  })
  await page.goto(`${vista.origin}/settings`)
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  const settingsRow = settings.locator('.settings-directory-row').first()
  await expect(settingsRow).toBeVisible()
  const expectedHeader = await headerHeight(settings)
  const expectedRow = await rowStyle(settingsRow)

  await page.goto(`${directoryURL}&layer=advanced-section:capacity`)
  const memory = page.getByRole('dialog', { name: 'Memory and capacity', exact: true })
  await expect(memory.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })).toBeEnabled()
  await expect(memory.getByRole('tablist')).toHaveCount(0)
  expect(await headerHeight(memory)).toBe(expectedHeader)
  await page.reload()
  await expect(memory.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })).toBeEnabled()
  await expect.poll(() => memory.evaluate(el => el.contains(document.activeElement))).toBe(true)
  await memory.locator('.ui-modal-back').click()
  await expect(page).toHaveURL(directoryURL)
  const directory = page.getByRole('dialog', { name: 'Advanced settings', exact: true })
  await expect(directory.getByRole('button', { name: 'Memory and capacity', exact: true })).toBeFocused()
  expect(await headerHeight(directory)).toBe(expectedHeader)
  expect(await rowStyle(directory.locator('.settings-directory-row').first())).toEqual(expectedRow)

  const editor = await openAboutAdvanced(page, 'User-Agent')
  const sectionURL = page.url()
  await expect(page).toHaveURL(url => url.searchParams.getAll('layer').join(',') === 'advanced:,advanced-section:user-agent')
  await editor.getByRole('combobox', { name: 'Preset', exact: true }).click()
  await page.getByRole('option', { name: 'Custom', exact: true }).click()
  const input = editor.getByRole('textbox', { name: 'Custom UA', exact: true })
  await input.fill('DraftAcrossLayouts/1')
  await page.goBack()
  await expect(page).toHaveURL(directoryURL)
  await expect(directory).toBeVisible()
  await expect(footer(page).getByRole('button', { name: 'Save changes', exact: true })).toBeEnabled()
  expect((await vista.api('/user-agent')).preset).toBe('vista')
  await page.goForward()
  await expect(page).toHaveURL(sectionURL)
  await expect(input).toHaveValue('DraftAcrossLayouts/1')
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(editor.getByRole('tab', { name: 'User-Agent', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(input).toHaveValue('DraftAcrossLayouts/1')
  await expect(page).toHaveURL(sectionURL)
  await editor.getByRole('tab', { name: 'Debug mode', exact: true }).click()
  await expect(page).toHaveURL(directoryURL)
  await expect(editor.getByRole('tab', { name: 'Debug mode', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.goForward()
  await expect(page).toHaveURL(sectionURL)
  await expect(input).toHaveValue('DraftAcrossLayouts/1')
  await page.setViewportSize(viewport)
  await expect(editor.getByRole('tablist')).toHaveCount(0)
  await expect(input).toHaveValue('DraftAcrossLayouts/1')
  await expect(page).toHaveURL(sectionURL)
})

test('port confirmation precedes every tab save and port changes are sent last', async ({ page, vista }) => {
  const writes: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'PUT' && /^\/api\/(user-agent|memory-config|server-config|debug)$/.test(path)) writes.push(path)
  })
  await page.route('**/api/server-config', async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    expect((await vista.api('/user-agent')).value).toBe('BeforeRestart/1')
    expect((await vista.api('/memory-config')).budgetMiB).toBe(1024)
    expect((await vista.api('/debug')).enabled).toBe(true)
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'port_unavailable', error: 'Port unavailable' }) })
  })
  await page.goto(vista.origin + '/settings/about')
  const dialog = await openAboutAdvanced(page)
  await dialog.getByRole('combobox', { name: 'Preset', exact: true }).click()
  await page.getByRole('option', { name: 'Custom', exact: true }).click()
  await dialog.getByRole('textbox', { name: 'Custom UA', exact: true }).fill('BeforeRestart/1')
  await dialog.getByRole('tab', { name: 'Memory and capacity', exact: true }).click()
  await dialog.getByRole('combobox', { name: 'Capacity preset', exact: true }).click()
  await page.getByRole('option', { name: '1 GiB', exact: true }).click()
  await dialog.getByRole('tab', { name: 'Service configuration', exact: true }).click()
  const port = dialog.getByRole('spinbutton', { name: 'Listening port', exact: true })
  const runningPort = Number(new URL(vista.origin).port)
  await expect(port).toHaveValue(String(runningPort))
  const next = String(runningPort === 65535 ? 65534 : runningPort + 1)
  await port.fill(next)
  await dialog.getByRole('tab', { name: 'Debug mode', exact: true }).click()
  await dialog.getByRole('switch', { name: 'Debug mode', exact: true }).check()
  const save = footer(page).getByRole('button', { name: 'Save changes', exact: true })
  await save.click()
  const confirmation = page.getByRole('dialog', { name: 'Save and restart', exact: true })
  await expect(confirmation).toBeVisible()
  expect(writes).toEqual([])
  expect((await vista.api('/debug')).enabled).toBe(false)
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(writes).toEqual([])
  await save.click()
  await confirmation.getByRole('button', { name: 'Save and restart', exact: true }).click()
  await expect(dialog.getByRole('tab', { name: 'Service configuration', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(port).toHaveValue(next)
  await expect(dialog.getByRole('alert')).toContainText('cannot be reserved')
  expect(writes).toEqual(['/api/user-agent', '/api/memory-config', '/api/debug', '/api/server-config'])
})

test('debug settings reject stale edits and reload the workspace value @responsive', async ({ page, vista }) => {
  await page.goto(vista.origin + '/settings/about')
  const editor = await openAboutAdvanced(page, 'Debug mode')
  const toggle = editor.getByRole('switch', { name: 'Debug mode', exact: true })
  await toggle.check()
  await confirmAdvancedDebugDraft(page)
  const save = page.locator('.about-advanced-modal .ui-modal-footer').getByRole('button', { name: 'Save changes', exact: true })
  // A second client saves an explicit off value after this client read the default.
  const initial = await vista.api('/debug')
  await page.route('**/api/debug', async route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().postDataJSON()).toEqual({ enabled: true, revision: initial.revision })
      await setWorkspaceDebug(vista, false)
    }
    await route.continue()
  })
  const rejected = page.waitForResponse(r => r.url().endsWith('/api/debug') && r.status() === 409)
  await save.click()
  await rejected
  await expect(editor.getByRole('alert')).toContainText('Your draft is kept')
  await expect(toggle).toBeChecked()
  expect((await vista.api('/debug')).enabled).toBe(false)
  await editor.getByRole('button', { name: 'Reload current values', exact: true }).click()
  await expect(toggle).not.toBeChecked()
  await expect(editor.getByRole('alert')).toHaveCount(0)
  await confirmAdvancedDebugDraft(page)
  await expect(save).toBeDisabled()
})

test('unavailable diagnostic counters do not block Advanced settings or turning off debug @responsive', async ({ page, vista }) => {
  const initial = await setWorkspaceDebug(vista, true)
  const blocked = join(vista.stateDirectory, 'model-diagnostics')
  writeFileSync(blocked, '', { flag: 'wx' })
  try {
    await page.goto(vista.origin + '/settings/about')

    const editor = await openAboutAdvanced(page, 'Debug mode')
    const toggle = editor.getByRole('switch', { name: 'Debug mode', exact: true })
    const usage = editor.locator('.debug-diagnostics-usage')
    await expect(usage).toHaveText('Storage usage is unavailable.')
    await expect(toggle).toBeChecked()
    await expect(toggle).toBeEnabled()

    // Unknown usage isn't an empty store; a real clear error remains visible.
    const clear = editor.getByRole('button', { name: 'Clear records', exact: true })
    const confirm = page.locator('.debug-clear-popover')
    await clear.click()
    await confirm.getByRole('button', { name: 'Clear records', exact: true }).click()
    await expect(confirm).toContainText('could not clear model diagnostics')
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()

    const save = footer(page).getByRole('button', { name: 'Save changes', exact: true })
    const ua = await openAboutAdvanced(page, 'User-Agent')
    await ua.getByRole('combobox', { name: 'Preset', exact: true }).click()
    await page.getByRole('option', { name: 'Custom', exact: true }).click()
    await ua.getByRole('textbox', { name: 'Custom UA', exact: true }).fill('WithoutStorageStats/1')
    await save.click()
    await expect.poll(async () => (await vista.api('/user-agent')).value).toBe('WithoutStorageStats/1')

    await openAboutAdvanced(page, 'Debug mode')
    await toggle.uncheck()
    await confirmAdvancedDebugDraft(page)
    await save.click()
    await expect.poll(async () => (await vista.api('/debug')).enabled).toBe(false)
    const { enabled, revision, diagnostics } = await vista.api('/debug')
    expect({ enabled, diagnostics }).toEqual({ enabled: false, diagnostics: null })
    expect(revision).not.toBe(initial.revision)
    await expect(save).toBeDisabled()
  } finally {
    rmSync(blocked, { force: true })
  }
})
