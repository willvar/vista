import { test, expect } from './fixtures'

const activeToast = '.ui-result-toast[data-state="open"]'
const personalization = '/settings/personalization'

test('a direct setting reports one confirmed result above the page without taking input @responsive', async ({ page, vista, hasTouch }) => {
  await page.goto(vista.origin + personalization)
  const format = page.getByRole('button', { name: 'HTML', exact: true })
  await expect(format).toBeEnabled()
  // Apply the host geometry after the document and its startup hooks are ready.
  const inset = hasTouch ? 35 : 42
  await page.evaluate(({ property, inset }) => {
    document.documentElement.style.setProperty(property, `${inset}px`)
  }, { property: hasTouch ? '--vista-safe-top' : '--vista-desktop-caption-height', inset })
  const host = page.getByRole('region', { name: 'Operation results', exact: true })
  await expect(host).toHaveAttribute('aria-live', 'polite')
  await expect(host).toHaveAttribute('data-placement', 'top')
  const toast = page.locator(activeToast)
  await expect(toast).toHaveCount(0)
  await page.clock.install()

  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/agent-settings', async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    await gate
    await route.continue()
  })
  try {
    if (hasTouch) await format.tap()
    else await format.press('Enter')
    await expect(format).toBeDisabled()
    await expect(toast).toHaveCount(0)
    release()
    const receipt = host.getByRole('status')
    await expect(receipt).toHaveText('Reply format set to HTML for new runs')
    await expect(toast).toHaveCount(1)
    await expect(receipt).toHaveAttribute('tabindex', '-1')
    await expect(format).toHaveAttribute('aria-pressed', 'true')
    if (!hasTouch) await expect(format).toBeFocused()
    await expect.poll(() => receipt.evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThanOrEqual(inset + 12)
    const bounds = await receipt.evaluate(node => {
      const area = node.getBoundingClientRect()
      const x = area.x + area.width / 2, y = area.y + area.height / 2
      return {
        centerError: Math.abs(x - document.documentElement.clientWidth / 2),
        fits: area.left >= 0 && area.right <= document.documentElement.clientWidth,
        intercepts: !!document.elementFromPoint(x, y)?.closest('.ui-result-toaster'),
      }
    })
    expect(bounds.centerError).toBeLessThanOrEqual(1)
    expect(bounds.fits).toBe(true)
    expect(bounds.intercepts).toBe(false)
    // Success receipts auto-dismiss at four seconds; advance the clock, not network readiness.
    await page.clock.fastForward(4200)
    await expect(toast).toHaveCount(0)
    await format.click()
    await expect(toast).toHaveCount(0)
    await page.reload()
    await expect(format).toHaveAttribute('aria-pressed', 'true')
    await expect(toast).toHaveCount(0)
  } finally { release() }
})

test('an unsuccessful automatic change keeps the editable error in place and does not report success', async ({ page, vista }) => {
  await page.goto(vista.origin + personalization)
  const hint = page.locator('.personalization-settings-content')
  const markdown = hint.getByRole('button', { name: 'Markdown', exact: true })
  const html = hint.getByRole('button', { name: 'HTML', exact: true })
  await expect(html).toBeEnabled()
  await page.route('**/api/agent-settings', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 409, body: 'Settings changed in another client' }) : route.continue())
  await html.click()
  await expect(hint.getByRole('alert')).toContainText('Settings changed in another client')
  await expect(page.locator(activeToast)).toHaveCount(0)
  await expect(markdown).toHaveAttribute('aria-pressed', 'true')
  await expect(html).toBeEnabled()
})

test('a user can retry the same theme after the browser cannot save it', async ({ page, vista }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto(vista.origin + '/settings/general')
  const dark = page.locator('.appearance-options').getByRole('button', { name: 'Dark', exact: true })
  await expect(dark).toBeVisible()
  await page.evaluate(() => {
    const save = Storage.prototype.setItem
    let fail = true
    Storage.prototype.setItem = function (key, value) {
      if (key === 'vista-appearance' && fail) {
        fail = false
        throw new DOMException('Storage is full', 'QuotaExceededError')
      }
      save.call(this, key, value)
    }
  })
  const toast = page.locator(activeToast)
  await dark.click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(toast).toHaveText('Applied for this visit only. The setting could not be saved.')
  expect(await page.evaluate(() => localStorage.getItem('vista-appearance'))).toBeNull()
  await dark.click()
  await expect(toast).toHaveText('Switched to dark mode')
  expect(await page.evaluate(() => localStorage.getItem('vista-appearance'))).toBe('dark')
  await page.reload()
  await expect(dark).toHaveAttribute('aria-pressed', 'true')
  await expect(toast).toHaveCount(0)
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`toast entry respects motion preference ${reducedMotion} @responsive`, async ({ page, vista, hasTouch }) => {
    await page.emulateMedia({ reducedMotion })
    await page.goto(vista.origin + '/settings/general')
    const dark = page.locator('.appearance-options').getByRole('button', { name: 'Dark', exact: true })
    await expect(dark).toBeEnabled()
    await page.evaluate(selector => {
      document.addEventListener('transitionend', event => {
        if (event.target instanceof HTMLElement && event.target.matches(selector)) {
          event.target.setAttribute(`data-tested-${event.propertyName}`, String(Math.round(event.elapsedTime * 1000)))
        }
      })
    }, activeToast)
    if (hasTouch) await dark.tap()
    else await dark.click()
    const toast = page.locator(activeToast)
    await expect(toast).toHaveText('Switched to dark mode')
    if (reducedMotion === 'no-preference') {
      await expect(toast).toHaveAttribute('data-tested-opacity', '180')
      await expect(toast).toHaveAttribute('data-tested-transform', '180')
    } else {
      // The app sets a global 1ms duration for cleanup events in this mode.
      // The Toast itself must not move or run an entry transition.
      await expect(toast).toHaveAttribute('data-mounted', '')
      await expect(toast).toHaveCSS('transform', 'none')
      await expect(toast).not.toHaveAttribute('data-tested-opacity', /./)
      await expect(toast).not.toHaveAttribute('data-tested-transform', /./)
    }
    await expect(toast).toHaveCSS('opacity', '1')
  })
}

test.describe('Simplified Chinese receipts', () => {
  test.use({ locale: 'zh-CN' })
  test('a quick setting shows exactly which choice took effect @responsive', async ({ page, vista, hasTouch }) => {
    await page.goto(vista.origin + '/settings/general')
    const appearance = page.locator('.appearance-options')
    const toast = page.locator(activeToast)
    for (const [name, receipt] of [
      ['深色', '已切换到深色模式'],
      ['浅色', '已切换到浅色模式'],
      ['跟随系统', '外观现已跟随系统'],
    ] as const) {
      const option = appearance.getByRole('button', { name, exact: true })
      if (hasTouch) await option.tap()
      else await option.click()
      await expect(option).toHaveAttribute('aria-pressed', 'true')
      await expect(toast).toHaveText(receipt)
    }
    await page.goto(vista.origin + personalization)
    const branches = page.getByRole('group', { name: '分支', exact: true })
    for (const [name, receipt] of [['开启', '已开启分支'], ['关闭', '已关闭分支']] as const) {
      const option = branches.getByRole('button', { name, exact: true })
      if (hasTouch) await option.tap()
      else await option.click()
      await expect(option).toHaveAttribute('aria-pressed', 'true')
      await expect(toast).toHaveText(receipt)
    }
  })
})
