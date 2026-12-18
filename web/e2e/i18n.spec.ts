import { closeSettings, openSettingsSection } from './settings-navigation'
import { test, expect } from './fixtures'
import { test as layoutTest } from './settings-layout-fixture'
import type { Page } from '@playwright/test'
import { messages } from '../src/i18n/catalogs.ts'
import { languages, type Language } from '../src/i18n/languages.ts'

// These workflows check language, persistence and geometry. Normal opening and
// closing motion is exercised separately in modal-motion and reduced-motion.
test.use({ contextOptions: { reducedMotion: 'reduce' } })

const cases: { browser: string; locale: Language; reply: string }[] = [
  { browser: 'en-US', locale: 'en', reply: 'English' },
  { browser: 'zh-CN', locale: 'zh-CN', reply: 'Simplified Chinese' },
  { browser: 'zh-TW', locale: 'zh-TW', reply: 'Traditional Chinese (Taiwan)' },
  { browser: 'zh-HK', locale: 'zh-HK', reply: 'Traditional Chinese (Hong Kong)' },
  { browser: 'zh-MO', locale: 'zh-MO', reply: 'Traditional Chinese (Macau)' },
  { browser: 'zh-SG', locale: 'zh-SG', reply: 'Simplified Chinese (Singapore)' },
  { browser: 'zh-MY', locale: 'zh-MY', reply: 'Simplified Chinese (Malaysia)' },
  { browser: 'es-MX', locale: 'es-MX', reply: 'Spanish (Mexico)' },
  { browser: 'de-DE', locale: 'de', reply: 'German' },
  { browser: 'ja-JP', locale: 'ja', reply: 'Japanese' },
  { browser: 'ko-KR', locale: 'ko', reply: 'Korean' },
  { browser: 'fr-FR', locale: 'fr', reply: 'French' },
  { browser: 'pt-PT', locale: 'pt-PT', reply: 'European Portuguese' },
  { browser: 'ru-RU', locale: 'ru', reply: 'Russian' },
  { browser: 'en-GB', locale: 'en-GB', reply: 'British English' },
  { browser: 'de-CH', locale: 'de-CH', reply: 'Swiss Standard German' },
]

// Node and Chrome may ship different CLDR names for the same region.
function displayRegions(page: Page, locale: string, regions: readonly string[]) {
  return page.evaluate(({ locale, regions }) => {
    const names = new Intl.DisplayNames([locale], { type: 'region' })
    return regions.map(region => names.of(region)!)
  }, { locale, regions })
}

test('Chinese region selection keeps script groups, fixed defaults and the saved regional catalog', { tag: '@responsive' }, async ({ page, vista }, testInfo) => {
  await page.goto(vista.origin + '/settings/general')
  const picker = page.locator('.language-setting .ui-select')
  const region = page.locator('.region-setting .ui-select')
  const options = page.locator('.ui-select-dropdown:visible .ui-select-item-option')
  for (const [script, locales] of [
    ['zh-Hans', ['zh-CN', 'zh-SG', 'zh-MY']],
    ['zh-Hant', ['zh-TW', 'zh-HK', 'zh-MO']],
  ] as const) {
    await picker.click()
    await picker.locator('input').fill(script)
    await options.click()
    await expect(page.locator('html')).toHaveAttribute('lang', locales[0])
    for (const locale of locales) {
      const current = await page.locator('html').getAttribute('lang')
      const variant = languages.find(language => language.value === locale)!
      const [regionName] = await displayRegions(page, current!, [variant.region])
      await region.click()
      await options.getByText(regionName!, { exact: true }).click()
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(picker).toContainText(variant.label)
      // Narrow layouts hide the settings directory while a section is open.
      const back = page.locator('.settings-page .ui-modal-back')
      const narrow = await back.isVisible()
      if (narrow) {
        await back.click()
        await expect(page.locator('.settings-page')).toHaveClass(/settings-index/)
      }
      await expect(page.getByRole('link', { name: messages[locale].modelConnections, exact: true })).toBeVisible()
      if (narrow) await openSettingsSection(page, 'general')
      await expect.poll(() => page.evaluate(() => localStorage.getItem('vista-language'))).toBe(locale)
      await page.reload()
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(region).toContainText((await displayRegions(page, locale, [variant.region]))[0]!)
      await page.screenshot({ path: testInfo.outputPath(`${locale}-manual-region.png`), animations: 'disabled' })
    }
  }
})

test('a language with one region hides the region picker and keeps its selection after reload', { tag: '@responsive' }, async ({ page, vista }, testInfo) => {
  await page.goto(vista.origin + '/settings/general')
  const picker = page.locator('.language-setting .ui-select')
  const options = page.locator('.ui-select-dropdown:visible .ui-select-item-option')
  for (const [search, locale] of [['French', 'fr'], ['Russian', 'ru'], ['Korean', 'ko'], ['Japanese', 'ja']] as const) {
    await picker.click()
    await picker.locator('input').fill(search)
    await options.click()
    await expect(page.locator('html')).toHaveAttribute('lang', locale)
    await expect(page.locator('.region-setting')).toHaveCount(0)
    await expect(page.locator('.locale-settings')).toHaveClass(/locale-settings-auto/)
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', locale)
    await expect(picker).toContainText(languages.find(language => language.value === locale)!.label)
    await expect(page.locator('.region-setting')).toHaveCount(0)
  }
  await page.screenshot({ path: testInfo.outputPath('single-region-language.png'), animations: 'disabled' })
  await picker.click()
  await picker.locator('input').fill('English')
  await options.click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('.region-setting')).toBeVisible()
})

test('regional wording and formatting choices survive manual selection and reload', async ({ page, vista }, testInfo) => {
  await page.route('**/api/model-catalog', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), updatedAt: '2026-10-20T03:15:42Z' } })
  })
  await page.goto(vista.origin + '/settings/general')
  const picker = page.locator('.language-setting .ui-select')
  const region = page.locator('.region-setting .ui-select')
  const options = page.locator('.ui-select-dropdown:visible .ui-select-item-option')
  for (const [search, initial, selected] of [
    ['English', 'en', 'en-GB'], ['Português', 'pt-BR', 'pt-PT'],
    ['Deutsch', 'de', 'de-CH'], ['Español', 'es', 'es-MX'],
  ] as const) {
    await picker.click()
    await picker.locator('input').fill(search)
    await options.click()
    await expect(page.locator('html')).toHaveAttribute('lang', initial)
    const variant = languages.find(language => language.value === selected)!
    const [label] = await displayRegions(page, initial, [variant.region])
    await region.click()
    await region.locator('input').fill(label!)
    await options.getByText(label!, { exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('lang', selected)
    const settings = page.locator('.settings-trigger')
    // The open settings dialog hides the sidebar from the accessibility tree.
    await expect(settings).toHaveAttribute('aria-label', messages[selected].settings)
    await expect(settings).toHaveAttribute('title', messages[selected].settings)
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', selected)
    await expect(region).toContainText((await displayRegions(page, selected, [variant.region]))[0]!)
    await expect.poll(() => page.evaluate(() => localStorage.getItem('vista-language'))).toBe(selected)
    const expected = await page.evaluate(locale => new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(new Date('2026-10-20T03:15:42Z')), selected)
    await openSettingsSection(page, 'about')
    await expect(page.locator('.model-catalog-updated')).toContainText(expected)
    await openSettingsSection(page, 'general')
    await page.screenshot({ path: testInfo.outputPath(`${selected}-manual.png`), animations: 'disabled' })
  }
})

for (const { browser, locale, reply } of cases) {
  test.describe(`UI language ${locale}`, () => {
    test.use({ locale: browser })
    layoutTest('translated settings and nested dialogs fit each viewport', { tag: '@responsive' }, async ({ page, mockOrigin }, testInfo) => {
      const text = messages[locale]
      await page.addInitScript(value => localStorage.setItem('vista-language', value), locale)
      await page.goto(mockOrigin + '/settings/general')
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme as 'light' | 'dark' })
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
        for (const section of ['general', 'models', 'network', 'mcp', 'skills', 'storage', 'about', 'search']) {
          await openSettingsSection(page, section)
          const geometry = await page.locator('.settings-page').evaluate(element => ({
            page: document.documentElement.scrollWidth - innerWidth,
            overflow: Math.max(element.scrollWidth - element.clientWidth, ...[...element.querySelectorAll<HTMLElement>('.settings-content')].map(item => item.scrollWidth - item.clientWidth)),
            left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right, width: innerWidth,
          }))
          expect(geometry.page).toBeLessThanOrEqual(2)
          expect(geometry.overflow, `${locale} ${theme} ${section}`).toBeLessThanOrEqual(2)
          expect(geometry.left).toBeGreaterThanOrEqual(-1)
          expect(geometry.right).toBeLessThanOrEqual(geometry.width + 1)
          if (section === 'network') {
            await page.getByRole('button', { name: text.networkAdd, exact: true }).click()
            const profile = page.getByRole('dialog', { name: text.networkAdd, exact: true })
            await expect(profile.getByRole('button', { name: text.saveChanges, exact: true })).toBeDisabled()
            expect(await profile.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2)
            await profile.getByRole('button', { name: text.cancel === '取消' ? /^取\s*消$/ : text.cancel, exact: true }).click()
          }
        }
        const name = text.editSearchKey.replace('{name}', 'Exa')
        await page.locator('.search-credentials').getByRole('button', { name, exact: true }).click()
        const dialog = page.getByRole('dialog', { name, exact: true })
        await expect(dialog.getByRole('button', { name: text.saveChanges, exact: true })).toBeVisible()
        expect(await dialog.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2)
        await page.screenshot({ path: testInfo.outputPath(`${locale}-layout-${theme}.png`), animations: 'disabled' })
        await dialog.getByRole('button', { name: text.cancel === '取消' ? /^取\s*消$/ : text.cancel, exact: true }).click()
      }
    })
    test('browser detection, searchable override, settings layout and reply language', async ({ page, vista }, testInfo) => {
      const text = messages[locale]
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(page.locator('.welcome h2')).toHaveText(text.welcomeHeading)
      await expect(page.locator('.welcome-toolbar')).not.toContainText(text.newConversation)
      await expect(page.locator('.welcome-intro > p')).toHaveCount(0)
      await page.goto(vista.origin + '/settings/general')
      await expect(page.locator('.ui-modal-title')).toHaveText(text.desktopGeneral)
      const picker = page.locator('.language-setting .ui-select')
      const region = page.locator('.region-setting .ui-select')
      await expect(page.locator('.region-setting')).toHaveCount(0)
      await picker.click()
      const options = page.locator('.ui-select-dropdown:visible .ui-select-item-option')
      // Query filtered options so the check also works with virtual lists.
      if (locale === 'ko') {
        const input = picker.locator('input')
        for (const alias of ['韩语', '朝鲜语', '조선말', '조선어']) {
          // Replace the previous query with native editing keys. Chromium's
          // fill selection can race the controlled combobox's caret sync.
          await input.press('ControlOrMeta+A')
          await input.press('Backspace')
          await expect(input).toHaveValue('')
          await input.pressSequentially(alias)
          await expect(input).toHaveValue(alias)
          await expect(options).toHaveText(['한국어'])
        }
      }
      if (locale === 'pt-BR') {
        const variant = languages.find(language => language.value === locale)!
        await picker.locator('input').fill(variant.label)
        await options.click()
        await expect(region.getByRole('combobox')).toBeEnabled()
        await expect(region).toContainText((await displayRegions(page, locale, [variant.region]))[0]!)
        await page.screenshot({ path: testInfo.outputPath(`${locale}-manual-region-light.png`), animations: 'disabled' })
        await picker.click()
      }
      const override = locale === 'en' ? 'zh-TW' : 'en'
      await picker.locator('input').fill(override === 'en' ? 'English' : '繁体')
      await expect(options).toHaveText([languages.find(language => language.value === override)!.label])
      await options.click()
      await expect(page.locator('html')).toHaveAttribute('lang', override)
      const variant = languages.find(language => language.value === override)!
      const [selectedRegion] = await displayRegions(page, override, [variant.region])
      await expect(region.getByRole('combobox')).toBeEnabled()
      await expect(region).toContainText(selectedRegion)
      await region.click()
      // Filter using the current locale's region name.
      await region.locator('input').fill(selectedRegion!)
      await options.getByText(selectedRegion!, { exact: true }).click()
      const alignment = await page.locator('.locale-settings').evaluate(element => {
        const language = element.querySelector('.language-setting .ui-select')!.getBoundingClientRect()
        const region = element.querySelector('.region-setting .ui-select')!.getBoundingClientRect()
        return { gap: region.x - language.right, languageY: language.y, regionY: region.y }
      })
      expect(alignment.gap).toBeGreaterThanOrEqual(0)
      expect(alignment.regionY).toBe(alignment.languageY)
      await page.reload()
      await expect(page.locator('html')).toHaveAttribute('lang', override)
      await expect(region).toContainText(selectedRegion)
      await picker.click()
      await picker.locator('input').fill('auto')
      await options.click()
      await expect(page.locator('.region-setting')).toHaveCount(0)
      await page.reload()
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(picker).toContainText(text.automaticLanguage)
      await expect(page.locator('.region-setting')).toHaveCount(0)

      // The responsive case above owns page-wide geometry, both themes and
      // nested-dialog rendering for this locale. Keep this flow focused on
      // detection, saved overrides, localized page controls and model metadata.
      for (const [path, label, action] of [
        ['models', text.modelConnections, text.connectProvider],
        ['mcp', text.mcpSettings, text.mcpAdd],
        ['skills', text.skillsSettings, undefined],
        ['storage', text.storageSettings, text.storageAdd],
        ['about', text.aboutSettings, text.modelCatalogCheck],
      ]) {
        await openSettingsSection(page, path!)
        await expect(page.locator('.ui-modal-title')).toHaveText(label!)
        if (action) {
          const button = page.getByRole('button', { name: action, exact: true })
          await expect(button).toHaveAttribute('aria-label', action)
          await expect(button).toBeEnabled()
          await expect(page.locator('.settings-content').getByRole('button', { name: action, exact: true })).toHaveCount(0)
          const gap = await button.evaluate(element => {
            const close = document.querySelector('.ui-modal-close')?.getBoundingClientRect()
            return close ? close.x - element.getBoundingClientRect().right : null
          })
          if (gap !== null) {
            expect(gap).toBeGreaterThanOrEqual(0)
            expect(gap).toBeLessThanOrEqual(16)
          }
        } else if (path === 'skills') {
          await expect(page.getByRole('button', { name: text.refresh, exact: true })).toHaveCount(0)
        } else {
          const storage = page.getByRole('dialog', { name: label, exact: true })
          await expect(storage.locator('.workspace-modal-header')).toBeVisible()
          await expect(storage.locator('.ui-modal-header-actions button:not(.ui-modal-close)')).toHaveCount(0)
        }
        expect(new URL(page.url()).pathname).toBe(`/settings/${path}`)
      }
      await openSettingsSection(page, 'search')
      const orders = page.locator('.search-config-form')
      const preview = page.locator('.web-preview-section')
      await expect(orders.locator('.schema-array')).toHaveCount(2)
      await expect(preview.locator('figure')).toHaveCount(1)
      await expect(orders.getByRole('spinbutton')).toHaveCount(2)
      await expect(preview.locator('figure')).not.toContainText(/[↘↗→]/)
      await closeSettings(page)
      const sender = page.locator('.sender-card textarea')
      await sender.fill('Check language metadata')
      await sender.press('Enter')
      await expect.poll(() => vista.modelRequests.length).toBeGreaterThan(0)
      const request = vista.modelRequests[0]!
      const prompt = String(request.messages?.find(message => message.role === 'system')?.content)
      expect(prompt).toContain(`Default to replies in ${reply}; follow the user's explicit language requests.`)
      expect(request.messages?.filter(message => message.role === 'user').at(-1)?.content).toBe('Check language metadata')
      expect(errors).toEqual([])
    })
  })
}
