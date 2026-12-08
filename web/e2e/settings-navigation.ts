import { expect, type Page } from '@playwright/test'

export async function openSettingsSection(page: Page, section: string) {
  await closeAboutAdvanced(page)
  const settings = page.locator('.settings-page')
  await expect(settings).toBeVisible()
  const back = settings.locator('.ui-modal-back:visible')
  if (await back.count() && !await settings.evaluate(element => element.classList.contains('settings-index'))) {
    await back.click()
    await expect(settings).toHaveClass(/settings-index/)
  }
  const link = settings.locator(`.settings-nav a[href^="/settings/${section}"]`)
  await link.click()
  await expect(link).toHaveAttribute('aria-current', 'page')
}

export async function closeSettings(page: Page) {
  await closeAboutAdvanced(page)
  const settings = page.locator('.settings-page')
  await expect(settings).toBeVisible()
  const back = settings.locator('.ui-modal-back:visible')
  if (await back.count() && !await settings.evaluate(element => element.classList.contains('settings-index'))) {
    await back.click()
    await expect(settings).toHaveClass(/settings-index/)
  }
  await settings.locator('.ui-modal-close:visible, .ui-modal-back:visible').click()
  await expect(settings).toHaveCount(0)
}

const hasAdvancedSection = (url: URL) => url.searchParams.getAll('layer').some(layer => layer.startsWith('advanced-section:'))
const hasAdvancedDebug = (url: URL) => url.searchParams.getAll('layer').includes('advanced-section:debug')
const debugDialog = (page: Page) => page.getByRole('dialog', { name: 'Debug mode', exact: true })

async function closeAboutAdvanced(page: Page) {
  const advanced = page.locator('.about-advanced-modal:visible')
  if (!await advanced.count()) return
  const close = advanced.getByRole('button', { name: 'Close', exact: true })
  if (hasAdvancedSection(new URL(page.url()))) {
    if (hasAdvancedDebug(new URL(page.url()))) await debugDialog(page).getByRole('button', { name: 'Cancel', exact: true }).click()
    else await close.click()
    await expect(page).toHaveURL(url => !hasAdvancedSection(url))
  }
  await close.click()
  await expect(advanced).toBeHidden()
}

export async function openAboutAdvanced(page: Page, tab?: string) {
  const dialog = page.locator('.about-advanced-modal .ui-modal-container[data-state="open"]')
  if (!new URL(page.url()).searchParams.getAll('layer').includes('advanced:')) {
    await page.locator('.settings-page').getByRole('button', { name: 'Advanced settings', exact: true }).click()
  }
  await expect(dialog).toBeVisible()
  if (!tab) return dialog
  if (hasAdvancedDebug(new URL(page.url()))) {
    const popup = debugDialog(page)
    await expect(popup).toBeVisible()
    if (tab === 'Debug mode') return popup
    await popup.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page).toHaveURL(url => !hasAdvancedDebug(url))
  }
  if (page.viewportSize()!.width > 830) {
    const control = dialog.getByRole('tab', { name: tab, exact: true })
    await control.click()
    await expect(control).toHaveAttribute('aria-selected', 'true')
    return dialog
  }
  const title = dialog.locator('.ui-modal-title')
  if (hasAdvancedSection(new URL(page.url()))) {
    if (await title.textContent() === tab) return dialog
    await dialog.locator('.ui-modal-back').click()
    await expect(title).toHaveText('Advanced settings')
  }
  await dialog.getByRole('button', { name: tab, exact: true }).click()
  if (tab === 'Debug mode') {
    const popup = debugDialog(page)
    await expect(popup).toBeVisible()
    return popup
  }
  await expect(title).toHaveText(tab)
  await expect(page).toHaveURL(hasAdvancedSection)
  return dialog
}

export async function confirmAdvancedDebugDraft(page: Page) {
  if (!hasAdvancedDebug(new URL(page.url()))) return
  await debugDialog(page).getByRole('button', { name: 'Done', exact: true }).click()
  await expect(page).toHaveURL(url => !hasAdvancedDebug(url))
}

export async function saveAboutAdvanced(page: Page) {
  await confirmAdvancedDebugDraft(page)
  const save = page.locator('.about-advanced-modal .ui-modal-footer').getByRole('button', { name: 'Save changes', exact: true })
  await save.click()
  await expect(save).not.toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
}
