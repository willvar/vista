import { closeSettings, openSettingsSection } from './settings-navigation'
import { scrollToConversationEntry } from './conversation-scroll'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

async function expectReducedMotion(page: Page) {
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('*')].flatMap(element =>
    ['', '::before', '::after'].flatMap(pseudo => {
      const style = getComputedStyle(element, pseudo || null)
      const long = (value: string) => value.split(',').some(time => parseFloat(time) > 0.0011)
      const transition = style.transitionProperty !== 'none' && (long(style.transitionDuration) || long(style.transitionDelay))
      const animation = style.animationName !== 'none' && (long(style.animationDuration) || long(style.animationDelay)
        || style.animationIterationCount.split(',').some(count => count.trim() === 'infinite' || parseFloat(count) > 1))
      return transition || animation ? [{ element: element.tagName, class: element.getAttribute('class'), pseudo,
        transition: style.transition, animation: style.animation }] : []
    }))), { message: 'Controls, portals and pseudo-elements must respect reduced motion' }).toEqual([])
}

test('system changes update existing controls, dropdowns and both modal levels without reloading', async ({ page, vista }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(vista.origin + '/settings/models')
  const settings = page.locator('.settings-page')
  const connect = settings.getByRole('button', { name: 'Connect provider', exact: true })
  const duration = () => connect.evaluate(element => Math.max(...getComputedStyle(element).transitionDuration.split(',').map(parseFloat)))
  // Focus-visible removes outline transitions independently of motion settings.
  await connect.evaluate(element => (element as HTMLButtonElement).blur())
  await expect.poll(duration).toBeGreaterThan(0.001)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expectReducedMotion(page)
  await connect.click()
  const inner = page.locator('.provider-connection-modal')
  await expect(inner).toBeVisible()
  await inner.getByRole('combobox', { name: 'Provider', exact: true }).click()
  const dropdown = page.locator('.ui-select-dropdown:visible')
  await expect(dropdown).toBeVisible()
  await expectReducedMotion(page)
  await page.keyboard.press('Escape')
  await expect(dropdown).toHaveCount(0)
  await inner.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(inner).toHaveCount(0)
  await closeSettings(page)
  await expect(page).toHaveURL(vista.origin + '/')
  await expect(page.locator('.workspace-modal')).toHaveCount(0)

  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.locator('.settings-trigger').evaluate((button: HTMLButtonElement) => button.click())
  await openSettingsSection(page, 'models')
  await connect.evaluate(element => (element as HTMLButtonElement).blur())
  await expect.poll(duration).toBeGreaterThan(0.001)
})

test.describe('conversation motion', () => {
  test.use({ progressCalls: 1 })

  test('loading, traces, quoting, jump scrolling and the mobile drawer respect reduced motion', async ({ page, vista, isMobile }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.reload()
    const release = vista.pauseModelReplies(true)
    try {
      const input = page.locator('.sender-card textarea')
      await input.fill('Scrollable paragraph.\n\n'.repeat(60))
      await input.press('Control+Enter')
      await expect(page.locator('.main-output')).toContainText('Progress 1.')
      await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeEnabled()
      await expectReducedMotion(page)
      release()
      await expect(page.locator('article.assistant').last()).toContainText('Final progress answer.')
      await scrollToConversationEntry(page, '[data-step-key="reasoning/main/1"]')
      await expect(page.locator('.trace-reasoning').first()).toBeVisible()
      await expectReducedMotion(page)
      await expect(page.locator('.trace-reasoning')).toHaveCount(2)

      const source = page.locator('article.user [data-quote-role] p').first()
      await scrollToConversationEntry(page, 'article.user [data-quote-role]')
      await source.scrollIntoViewIfNeeded()
      await source.evaluate(element => {
        const range = document.createRange()
        range.selectNodeContents(element)
        const selection = window.getSelection()!
        selection.removeAllRanges()
        selection.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await expect(page.locator('.message-quote-action')).toBeVisible()
      await expectReducedMotion(page)
      await page.keyboard.press('Escape')
      await page.locator('.jump-latest').click()
      expect(await page.locator('.messages').evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(3)

      if (isMobile) {
        await page.locator('.mobile-sessions-trigger:visible').tap()
        await expect(page.locator('.sessions-panel')).toHaveClass(/mobile-open/)
        await expectReducedMotion(page)
        await page.locator('.mobile-sessions-close:visible').tap()
        await expect(page.locator('.mobile-sessions-backdrop')).toHaveCount(0)
      }
    } finally { release() }
  })
})
