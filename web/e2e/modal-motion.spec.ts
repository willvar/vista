import { closeSettings, openSettingsSection } from './settings-navigation'
import { test, expect } from './fixtures'

for (const modal of [
  { route: '/settings/general', page: '.settings-page', close: 'Close settings' },
  { route: '/sessions', page: '.session-manager-page', close: 'Close session manager' },
]) {
  test(`${modal.route} switches directly on narrow screens and keeps the desktop leave animation`, async ({ page, vista }) => {
    await page.goto(vista.origin + modal.route)
    const modalPage = page.locator(modal.page)
    await expect(modalPage).toBeVisible()
    const narrow = page.viewportSize()!.width <= 830
    const frame = page.locator('.workspace-modal .ui-modal-container')
    await expect(frame).toHaveCSS('animation-name', narrow ? 'none' : 'ui-dialog-in')
    await expect(page.locator('.ui-modal-mask:visible')).toHaveCount(narrow ? 0 : 1)
    // Finish any opening motion before checking how the open frame leaves.
    await frame.evaluate(async element => { await Promise.allSettled(element.getAnimations().map(animation => animation.finished)) })
    await page.evaluate(() => {
      const modal = document.querySelector('.workspace-modal .ui-modal-container')!
      const observed = { leave: false, removedDuringLeave: false, animation: 'none' }
      ;(window as any).__modalMotion = observed
      const observer = new MutationObserver(() => {
        if (modal.getAttribute('data-state') === 'closed') {
          observed.leave = true
          observed.removedDuringLeave ||= !modal.isConnected
          if (modal.isConnected) observed.animation = getComputedStyle(modal).animationName
        }
      })
      observer.observe(modal, { attributes: true, attributeFilter: ['data-state'] })
    })
    if (modal.page === '.settings-page') await closeSettings(page)
    else await modalPage.getByRole('button', { name: new RegExp(`^(?:${modal.close}|Back to conversation)$`) }).click()
    await expect(page).toHaveURL(vista.origin + '/')
    await expect(page.locator('.workspace-modal')).toHaveCount(0)
    const observed = await page.evaluate(() => (window as any).__modalMotion)
    if (narrow) expect(observed.animation).toBe('none')
    else expect(observed).toEqual({ leave: true, removedDuringLeave: false, animation: 'ui-dialog-out' })
  })
}

test('settings navigation reuses the open frame and browser Back returns to the parent', async ({ page, vista }) => {
  await page.goto(vista.origin + '/')
  await page.locator('.settings-trigger').evaluate((button: HTMLButtonElement) => button.click())
  await expect(page.locator('.settings-page')).toBeVisible()
  await page.locator('.workspace-modal .ui-modal-container').evaluate(async element => { await Promise.allSettled(element.getAnimations().map(animation => animation.finished)) })
  await page.evaluate(() => {
    const modal = document.querySelector('.workspace-modal .ui-modal-container')!
    ;(window as any).__workspaceModal = modal
    ;(window as any).__modalLeaveCount = 0
    new MutationObserver(() => {
      if (modal.getAttribute('data-state') === 'closed') (window as any).__modalLeaveCount++
    }).observe(modal, { attributes: true, attributeFilter: ['data-state'] })
  })
  await openSettingsSection(page, 'models')
  await expect(page).toHaveURL(vista.origin + '/settings/models')
  expect(await page.evaluate(() => document.querySelector('.workspace-modal .ui-modal-container') === (window as any).__workspaceModal)).toBe(true)
  expect(await page.evaluate(() => (window as any).__modalLeaveCount)).toBe(0)
  if (page.viewportSize()!.width <= 830) {
    await page.goBack()
    await expect(page).toHaveURL(vista.origin + '/settings')
    expect(await page.evaluate(() => (window as any).__modalLeaveCount)).toBe(0)
  }
  await page.goBack()
  await expect(page).toHaveURL(vista.origin + '/')
  await expect(page.locator('.workspace-modal')).toHaveCount(0)
  if (page.viewportSize()!.width > 830) expect(await page.evaluate(() => (window as any).__modalLeaveCount)).toBeGreaterThan(0)
})
