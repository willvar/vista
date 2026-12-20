import type { Locator } from '@playwright/test'
import { test, expect } from './fixtures'

async function expectDesktopHeaderHeight(header: Locator) {
  const height = await header.evaluate(() => {
    const tokens = getComputedStyle(document.documentElement)
    const pixels = (name: string) => parseFloat(tokens.getPropertyValue(name))
    return pixels('--button-icon-size') + 2 * pixels('--modal-header-padding-block') + 1
  })
  await expect(header).toHaveCSS('height', `${height}px`)
}

test('macOS fuses Vista with the native traffic light row @desktop-only', async ({ page, vista }) => {
  // The native navigation policy consumes this without loading a document.
  await page.route('**/__vista_desktop_locale/**', route => route.fulfill({ status: 204 }))
  await page.addInitScript(() => {
    Reflect.set(window, '_wails', { flags: { vistaDesktopLocaleOrigin: location.origin } })
  })
  await page.goto(vista.origin + '/settings/general')
  const caption = page.locator('.vista-macos-titlebar')
  const modal = page.getByRole('dialog', { name: 'General', exact: true })
  await expect(modal).toBeVisible()
  await page.evaluate(() => {
    Reflect.set(window, '_vistaMacCaption', { origin: 'http://127.0.0.1:1', leading: 104, center: 29 })
    window.dispatchEvent(new Event('vista:desktop-caption-ready'))
  })
  await expect(caption).toHaveCount(0)
  await page.evaluate(() => {
    Reflect.set(window, '_vistaMacCaption', { origin: location.origin, leading: 104, center: 29 })
    window.dispatchEvent(new Event('vista:desktop-caption-ready'))
  })
  await expectDesktopHeaderHeight(caption)
  await expectDesktopHeaderHeight(modal.locator('.workspace-modal-header'))
  await expect(caption.getByText('Vista', { exact: true })).toHaveCSS('font-size', '18px')
  await expect(caption.getByRole('button')).toHaveCount(0)
  const mark = caption.locator('.vista-mark')
  const headerBox = (await caption.boundingBox())!
  const markBox = (await mark.boundingBox())!
  expect(markBox.x - headerBox.x).toBe(104)
  expect(markBox.y - headerBox.y + markBox.height / 2).toBe(29)
  await expect(caption.locator('.vista-windows-caption-scrim')).toHaveCount(1)
  await modal.locator('.ui-modal-close').click()
  await expect(caption.locator('.vista-windows-caption-scrim')).toHaveCount(0)
})

test('Windows desktop paints the Modal-height caption and routes only its window actions @desktop-only', async ({ page, vista }) => {
  const reports: string[] = []
  await page.route('**/__vista_desktop_locale/**', route => route.fulfill({ status: 204 }))
  await page.route('**/__vista_desktop_caption/**', async route => {
    reports.push(new URL(route.request().url()).pathname.split('/').slice(3).join('/'))
    await route.fulfill({ status: 204 })
  })
  await page.addInitScript(() => {
    Reflect.set(window, '_wails', { flags: { vistaDesktopLocaleOrigin: location.origin } })
  })
  await page.goto(vista.origin + '/settings/general')
  const caption = page.locator('.vista-windows-titlebar')
  const modal = page.getByRole('dialog', { name: 'General', exact: true })
  await expect(modal).toBeVisible()
  await expect(caption).toHaveCount(0)
  await page.evaluate(() => {
    Reflect.set(window, '_vistaWindowsCaption', { origin: location.origin, token: 'A'.repeat(26), maximized: false })
    window.dispatchEvent(new Event('vista:desktop-caption-ready'))
  })
  await expectDesktopHeaderHeight(caption)
  await expectDesktopHeaderHeight(modal.locator('.workspace-modal-header'))
  await expect(modal).toBeVisible()
  await expect(caption.locator('.vista-windows-caption-scrim')).toHaveCount(1)
  await expect.poll(() => reports.some(v => v.startsWith('layout/'))).toBe(true)
  const max = caption.locator('button[aria-label="Maximize"]')
  await max.click()
  await expect.poll(() => reports.includes('maximize')).toBe(true)
  await expect(max).toHaveCSS('outline-style', 'none')
  await expect(modal).toBeVisible()
  await page.evaluate(() => {
    Object.assign(Reflect.get(window, '_vistaWindowsCaption'), { maximized: true })
    window.dispatchEvent(new Event('vista:windows-caption'))
  })
  await expect(caption.locator('button[aria-label="Restore"]')).toBeVisible()
  await modal.locator('.ui-modal-close').click()
  await expect(caption.locator('.vista-windows-caption-scrim')).toHaveCount(0)
})

test('native titlebar follows stacked modal scrims and clears the last layer @desktop-only', async ({ page, vista }) => {
  const reports: number[] = []
  await page.route('**/__vista_desktop_locale/**', async route => {
    const value = new URL(route.request().url()).searchParams.get('scrims')
    if (value !== null) reports.push(Number(value))
    await route.fulfill({ status: 204 })
  })
  await page.goto(vista.origin + '/settings/models')
  const settings = page.getByRole('dialog', { name: 'Service connections', exact: true })
  await expect(settings).toBeVisible()
  await page.evaluate(() => {
    Reflect.set(window, '_wails', { flags: { vistaDesktopLocaleOrigin: location.origin } })
    document.documentElement.setAttribute('data-vista-quiet-titlebar', 'scrim')
    window.dispatchEvent(new Event('vista:quiet-titlebar-ready'))
  })
  await expect.poll(() => reports.at(-1)).toBe(1)
  await settings.getByRole('button', { name: 'Connect provider', exact: true }).click()
  const provider = page.getByRole('dialog', { name: 'Connect provider', exact: true })
  await expect(provider).toBeVisible()
  await expect.poll(() => reports.at(-1)).toBe(2)
  await provider.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(provider).toHaveCount(0)
  await expect(settings).toBeVisible()
  await expect.poll(() => reports.at(-1)).toBe(1)
  await settings.locator('.ui-modal-close').click()
  await expect(settings).toHaveCount(0)
  await expect.poll(() => reports.at(-1)).toBe(0)
})

async function controlAppearance(control: Locator) {
  await expect(control).toBeVisible()
  await control.evaluate(async element => { await Promise.allSettled(element.closest('[role="dialog"]')!.getAnimations().map(animation => animation.finished)) })
  await control.page().mouse.move(0, 0)
  await control.evaluate(async element => { await Promise.allSettled(element.getAnimations().map(animation => animation.finished)) })
  const appearance = await control.evaluate(element => {
    const style = getComputedStyle(element)
    const bounds = element.getBoundingClientRect()
    const header = element.closest('.ui-modal-header')!.getBoundingClientRect()
    return {
      width: bounds.width, height: bounds.height,
      padding: style.padding, radius: style.borderRadius, fontSize: style.fontSize,
      color: style.color,
      alignment: Math.abs(bounds.y + bounds.height / 2 - header.y - header.height / 2),
    }
  })
  expect(appearance.alignment, 'Header controls are vertically centered').toBeLessThanOrEqual(1)
  await control.hover()
  // Button colors transition between idle and hover.
  await control.evaluate(async element => { await Promise.allSettled(element.getAnimations().map(animation => animation.finished)) })
  const hover = await control.evaluate(element => {
    const style = getComputedStyle(element)
    return { color: style.color, background: style.backgroundColor, border: style.borderColor }
  })
  return { ...appearance, alignment: undefined, hover }
}

async function expectPageFrame(dialog: Locator, full: boolean) {
  await expect(dialog).toBeVisible()
  await dialog.evaluate(async element => { await Promise.allSettled(element.getAnimations().map(animation => animation.finished)) })
  const viewport = dialog.page().viewportSize()!
  const bounds = (await dialog.boundingBox())!
  if (full) {
    expect([bounds.x, bounds.y, bounds.width, bounds.height]).toEqual([0, 0, viewport.width, viewport.height])
  } else {
    expect(bounds.width).toBeLessThan(viewport.width)
    expect(bounds.x).toBeGreaterThan(0)
  }
}

test('workspace and secondary dialogs share header controls and keep actions out of their accessible titles', async ({ page, vista }, info) => {
  await page.goto(vista.origin + '/settings/models')
  const mobile = page.viewportSize()!.width <= 830
  const settings = page.getByRole('dialog', { name: 'Service connections', exact: true })
  const workspaceControl = settings.locator(mobile ? '.ui-modal-back' : '.ui-modal-close')
  const expectedAppearance = await controlAppearance(workspaceControl)
  expect(expectedAppearance.width).toBe(expectedAppearance.height)
  expect(expectedAppearance.width).toBeGreaterThanOrEqual(mobile ? 44 : 32)
  const header = settings.locator('.workspace-modal-header')
  if (!mobile) {
    await expectDesktopHeaderHeight(header)
    await expect(header.locator('.ui-modal-title')).toHaveCSS('font-size', '18px')
    await expect(header.locator('.ui-modal-title')).toHaveCSS('font-weight', '600')
  }
  const actions = header.locator('.ui-modal-header-actions')
  await expect(header.getByRole('button', { name: mobile ? 'Back to settings' : 'Close settings', exact: true })).toBeVisible()
  await expect(actions.getByRole('button').filter({ visible: true })).toHaveCount(mobile ? 1 : 2)
  await expect(header.getByRole('button')).toHaveCount(2)
  await actions.getByRole('button', { name: 'Connect provider', exact: true }).click()
  const provider = page.getByRole('dialog', { name: 'Connect provider', exact: true })
  const closeProvider = provider.getByRole('button', { name: 'Close', exact: true })
  await expect(provider.getByRole('heading')).toHaveText('Connect provider')
  expect(await controlAppearance(closeProvider)).toEqual(expectedAppearance)
  await expect(closeProvider.locator('svg')).toHaveClass(mobile ? /tabler-icon-arrow-left/ : /tabler-icon-x/)
  await expectPageFrame(provider, mobile)
  await closeProvider.click()
  await expect(provider).toHaveCount(0)
  await expect(settings).toBeVisible()

  await page.goto(vista.origin + '/settings/network')
  const network = page.getByRole('dialog', { name: 'Network configuration', exact: true })
  const addProxy = network.locator('.workspace-modal-header .ui-modal-header-actions').getByRole('button', { name: 'Add proxy profile', exact: true })
  await expect(addProxy).toHaveText('')
  await expect(addProxy.locator('svg')).toHaveClass(/tabler-icon-plus/)
  expect(await controlAppearance(addProxy)).toEqual(expectedAppearance)
  await expect(network.locator('.network-settings').getByRole('button', { name: 'Add proxy profile', exact: true })).toHaveCount(0)
  await expect(network).toContainText('No proxy profiles yet. Use + in the upper right to add one.')
  await addProxy.click()
  const profile = page.getByRole('dialog', { name: 'Add proxy profile', exact: true })
  await expectPageFrame(profile, mobile)
  await profile.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(profile).toHaveCount(0)
  await expect(network).toBeVisible()

  await page.goto(vista.origin + '/settings/personalization')
  await page.locator('.delegation-depth-setting').getByRole('button', { name: 'Edit', exact: true }).click()
  const delegation = page.getByRole('dialog', { name: 'Delegation depth', exact: true })
  const closeDelegation = delegation.getByRole('button', { name: 'Close', exact: true })
  expect(await controlAppearance(closeDelegation)).toEqual(expectedAppearance)
  await expect(closeDelegation.locator('svg')).toHaveClass(/tabler-icon-x/)
  await expectPageFrame(delegation, false)
  await page.screenshot({ path: info.outputPath('shared-delegation-header.png'), animations: 'disabled' })
  await closeDelegation.click()
  await expect(delegation).toBeHidden()

  await page.goto(vista.origin + '/sessions')
  const sessions = page.getByRole('dialog', { name: 'Manage sessions', exact: true })
  expect(await controlAppearance(sessions.locator(mobile ? '.ui-modal-back' : '.ui-modal-close'))).toEqual(expectedAppearance)
  await page.screenshot({ path: info.outputPath('shared-session-header.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(sessions).toHaveCount(0)
})

test('the proxy editor adapts to the visible viewport and Back respects the draft', async ({ page, vista }) => {
  const url = vista.origin + '/settings/network'
  await page.goto(url)
  const parent = page.getByRole('dialog', { name: 'Network configuration', exact: true })
  await parent.getByRole('button', { name: 'Add proxy profile', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Add proxy profile', exact: true })
  const narrow = page.viewportSize()!.width <= 830
  await expect(editor).toHaveCSS('animation-name', narrow ? 'none' : 'ui-dialog-in')
  if (narrow) await expect(page.locator('.ui-modal-mask:visible')).toHaveCount(0)
  const name = editor.getByLabel(/^Profile name/)
  await name.fill('Unsaved proxy')

  if (narrow) {
    // Simulate the software keyboard changing only the visual viewport.
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      Object.defineProperties(viewport, { height: { value: 220 }, offsetTop: { value: 20 } })
      viewport.dispatchEvent(new Event('resize'))
    })
    await expect.poll(async () => {
      const bounds = (await editor.boundingBox())!
      return [bounds.y, bounds.height]
    }).toEqual([20, 220])
    const save = editor.getByRole('button', { name: 'Save changes', exact: true })
    await save.scrollIntoViewIfNeeded()
    const bounds = (await save.boundingBox())!
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(240)
  }

  await editor.locator('header').getByRole('button', { name: 'Close', exact: true }).click()
  const discard = page.getByRole('dialog', { name: 'Discard unsaved changes', exact: true })
  await expectPageFrame(discard, false)
  await expect(discard).toHaveCSS('animation-name', 'ui-dialog-in')
  await discard.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(name).toHaveValue('Unsaved proxy')
  await expect(page).toHaveURL(url => url.searchParams.has('layer'))
  await page.goBack()
  await discard.getByRole('button', { name: 'Discard unsaved changes', exact: true }).click()
  await expect(page).toHaveURL(url)
  await expect(editor).toBeHidden()
  await expect(parent).toBeVisible()
})
