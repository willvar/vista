import type { Page } from '@playwright/test'
import { closeSettings, openAboutAdvanced, openSettingsSection } from './settings-navigation'
import { test, expect } from './fixtures'

for (const modal of [
  { route: '/settings/general', page: '.settings-page', close: 'Close settings' },
  { route: '/sessions', page: '.session-manager-page', close: 'Close session manager' },
]) {
  test(`${modal.route} restores directly on narrow screens and returns with the appropriate motion`, async ({ page, vista }) => {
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
        if (modal.getAttribute('data-state') === 'closed' || (modal as HTMLElement).dataset.pageMotion === 'pop') {
          observed.leave = true
          observed.removedDuringLeave ||= !modal.isConnected
          if (modal.isConnected) observed.animation = getComputedStyle(modal).animationName
        }
      })
      observer.observe(modal, { attributes: true, attributeFilter: ['data-state', 'data-page-motion'] })
    })
    if (modal.page === '.settings-page') await closeSettings(page)
    else await modalPage.getByRole('button', { name: new RegExp(`^(?:${modal.close}|Back to conversation)$`) }).click()
    await expect(page).toHaveURL(vista.origin + '/')
    await expect(page.locator('.workspace-modal')).toHaveCount(0)
    const observed = await page.evaluate(() => (window as any).__modalMotion)
    expect(observed).toEqual({ leave: true, removedDuringLeave: false, animation: narrow ? 'ui-page-pop' : 'ui-dialog-out' })
  })
}

test('settings navigation reuses the open frame and browser Back returns to the parent', async ({ page, vista }) => {
  await page.goto(vista.origin + '/')
  await recordPageMotion(page)
  await page.locator('.settings-trigger').evaluate((button: HTMLButtonElement) => button.click())
  await expect(page.locator('.settings-page')).toBeVisible()
  const narrow = page.viewportSize()!.width <= 830
  if (narrow) await expect.poll(() => pageMotion(page)).toEqual(['frame:ui-page-push'])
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
  if (narrow) {
    await expect.poll(() => pageMotion(page)).toEqual(['frame:ui-page-push', 'pane:ui-page-push'])
    await page.goBack()
    await expect(page).toHaveURL(vista.origin + '/settings')
    expect(await page.evaluate(() => (window as any).__modalLeaveCount)).toBe(0)
    await expect.poll(() => pageMotion(page)).toEqual(['frame:ui-page-push', 'pane:ui-page-push', 'pane:ui-page-pop'])
  }
  await page.goBack()
  await expect(page).toHaveURL(vista.origin + '/')
  await expect(page.locator('.workspace-modal')).toHaveCount(0)
  if (page.viewportSize()!.width > 830) expect(await page.evaluate(() => (window as any).__modalLeaveCount)).toBeGreaterThan(0)
})

async function recordPageMotion(page: Page) {
  await page.evaluate(() => {
    const events: string[] = []
    ;(window as typeof window & { pageMotion: string[] }).pageMotion = events
    document.addEventListener('animationstart', event => {
      const target = event.target
      if (!(target instanceof HTMLElement) || !event.animationName.startsWith('ui-page-')) return
      const surface = target.classList.contains('ui-modal-container') ? 'frame' : 'pane'
      events.push(`${surface}:${event.animationName}`)
    })
  })
}

function pageMotion(page: Page) {
  return page.evaluate(() => (window as typeof window & { pageMotion: string[] }).pageMotion)
}

test('nested mobile pages slide once per step and respect reduced motion', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const about = `${vista.origin}/settings/about`
  await page.goto(about)
  await recordPageMotion(page)
  const advanced = await openAboutAdvanced(page)
  await expect.poll(() => pageMotion(page)).toEqual(['frame:ui-page-push'])
  const memory = await openAboutAdvanced(page, 'Memory and capacity')
  await expect(memory.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })).toBeEnabled()
  await expect.poll(() => pageMotion(page)).toEqual(['frame:ui-page-push', 'pane:ui-page-push'])
  await page.goBack()
  await expect(advanced.getByRole('button', { name: 'Memory and capacity', exact: true })).toBeFocused()
  await expect.poll(() => pageMotion(page)).toEqual(['frame:ui-page-push', 'pane:ui-page-push', 'pane:ui-page-pop'])
  await page.goForward()
  await expect(memory.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })).toBeVisible()
  await expect.poll(() => pageMotion(page)).toHaveLength(4)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goBack()
  const back = advanced.getByRole('button', { name: 'Close', exact: true })
  await back.click()
  await expect(page).toHaveURL(about)
  await expect(advanced).toHaveCount(0)
  expect(await pageMotion(page)).toHaveLength(4)
})
