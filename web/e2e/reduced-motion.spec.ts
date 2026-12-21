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

for (const { label, field, selector } of [
  { label: 'reply', field: 'content', selector: '.main-output .markdown' },
  { label: 'reasoning', field: 'reasoning_content', selector: '.trace-reasoning' },
] as const) {
  test(`short streaming ${label} opens intact after reload and still reveals its Markdown suffix`, async ({ page, vista }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    type MotionLog = { mounts: string[]; fades: { text: string; animation: string; mask: string; transform: string }[] }
    await page.addInitScript(selector => {
      const log: MotionLog = { mounts: [], fades: [] }
      Object.assign(window, { markdownMotionLog: log })
      const reveal = '[data-vista-stream-reveal], [data-vista-stream-reveal-inline], .vista-stream-reveal-block'
      const seen = new WeakSet<Element>()
      function visit(added: Element, match: string, record: (element: Element) => void) {
        if (added.matches(match)) record(added)
        added.querySelectorAll(match).forEach(record)
      }
      new MutationObserver(records => {
        for (const mutation of records) for (const added of mutation.addedNodes) {
          if (!(added instanceof Element)) continue
          visit(added, selector, node => { log.mounts.push(node.textContent!.trim()) })
          visit(added, reveal, node => {
            if (seen.has(node) || !node.closest(selector)) return
            seen.add(node)
            const { animationName, maskImage, transform } = getComputedStyle(node)
            log.fades.push({ text: node.textContent!, animation: animationName, mask: maskImage, transform })
          })
        }
      }).observe(document, { childList: true, subtree: true })
    }, selector)
    const motion = () => page.evaluate(() => (window as unknown as { markdownMotionLog: MotionLog }).markdownMotionLog)
    const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
    await page.goto(`${vista.origin}/sessions/${id}`)
    const stream = vista.streamNextChatReply()
    try {
      await page.locator('.sender-card textarea').fill('Show Markdown as it arrives')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeEnabled()
      const body = page.locator(selector)
      const prefix = 'Start **clear'
      stream.write({ [field]: prefix })
      await expect(body).toHaveText(prefix)
      expect((await motion()).fades.some(fade => fade.animation === 'vista-stream-fade')).toBe(true)

      // Keep the very first, short fragment in flight. Waiting for completion
      // (or just checking the eventual text) would miss a replay at mount.
      await page.reload()
      await expect(body).toHaveText(prefix)
      const restored = await motion()
      expect.soft(restored.mounts[0], 'Recovered prefix is complete on first render').toBe(prefix)
      expect.soft(restored.fades, 'The recovered prefix does not fade again').toEqual([])

      stream.write({ [field]: 'ly** now.' })
      await expect(body.locator('strong')).toHaveText('clearly')
      await expect(body).toHaveText('Start clearly now.')
      const suffix = (await motion()).fades.slice(restored.fades.length)
      expect(suffix.map(fade => fade.text).join('')).toBe('ly now.')
      for (const fade of suffix) expect(fade).toMatchObject({ animation: 'vista-stream-fade', mask: 'none', transform: 'none' })
      await expect(body.locator('[data-vista-stream-reveal]')).toHaveCount(0)
    } finally {
      stream.finish()
    }
  })
}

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
      await expect(page.locator('[data-vista-stream-reveal]')).toHaveCount(0)
      await expect(page.locator('[data-vista-live-enter]')).toHaveCount(0)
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

  test('streaming replies, reasoning, and newly entered conversation items animate once and settle to static DOM', async ({ page, vista }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.reload()
    const installObserver = () => page.evaluate(() => {
      const seen: { scope: string; text: string; animation: string; mask: string }[] = []
      const liveEnters: { kind: string; animation: string }[] = []
      let jumpLatestMounts = 0
      ;(window as unknown as { __streamReveals: typeof seen; __liveEnters: typeof liveEnters; __jumpLatestMounts: () => number }).__streamReveals = seen
      ;(window as unknown as { __streamReveals: typeof seen; __liveEnters: typeof liveEnters; __jumpLatestMounts: () => number }).__liveEnters = liveEnters
      ;(window as unknown as { __streamReveals: typeof seen; __liveEnters: typeof liveEnters; __jumpLatestMounts: () => number }).__jumpLatestMounts = () => jumpLatestMounts
      const recordReveal = (node: Element) => {
        const scope = node.closest('.trace-reasoning') ? 'reasoning' : node.closest('.main-output') ? 'reply' : 'other'
        const style = getComputedStyle(node)
        seen.push({
          scope,
          text: node.textContent || '',
          animation: style.animationName,
          mask: style.maskImage || (style as unknown as { webkitMaskImage?: string }).webkitMaskImage || '',
        })
      }
      const recordEnter = (node: Element) => {
        const kind = node.getAttribute('data-vista-live-enter') || ''
        const style = getComputedStyle(node)
        liveEnters.push({ kind, animation: style.animationName })
      }
      new MutationObserver(records => {
        for (const mutation of records) {
          for (const added of mutation.addedNodes) {
            if (!(added instanceof Element)) continue
            if (added.hasAttribute('data-vista-stream-reveal')) recordReveal(added)
            for (const nested of added.querySelectorAll('[data-vista-stream-reveal]')) recordReveal(nested)
            if (added.hasAttribute('data-vista-live-enter')) recordEnter(added)
            for (const nested of added.querySelectorAll('[data-vista-live-enter]')) recordEnter(nested)
            if (added.matches('.jump-latest') || added.querySelector('.jump-latest')) jumpLatestMounts++
          }
        }
      }).observe(document.body, { childList: true, subtree: true })
    })
    await installObserver()
    const release = vista.pauseModelReplies(true)
    try {
      const input = page.locator('.sender-card textarea')
      await input.fill('Stream check')
      await input.press('Control+Enter')
      await expect(page.locator('.trace-reasoning').first()).toContainText('Private progress reasoning.')
      await expect(page.locator('.main-output')).toContainText('Progress 1.')
      const seen = await page.evaluate(() => (window as unknown as { __streamReveals: { scope: string; text: string; animation: string; mask: string }[] }).__streamReveals)
      expect(seen.some(item => item.scope === 'reasoning' && item.animation === 'vista-stream-fade')).toBe(true)
      expect(seen.some(item => item.scope === 'reply' && item.animation === 'vista-stream-fade')).toBe(true)
      release()
      await expect(page.locator('article.assistant').last()).toContainText('Final progress answer.')
      await expect(page.locator('[data-vista-stream-reveal]')).toHaveCount(0)
      await expect(page.locator('.vista-stream-reveal-block')).toHaveCount(0)
      await expect(page.locator('[data-vista-live-enter]')).toHaveCount(0)
      const liveEnters = await page.evaluate(() => (window as unknown as { __liveEnters: { kind: string; animation: string }[] }).__liveEnters)
      expect(liveEnters.some(item => item.kind === 'user' && item.animation === 'vista-live-enter-fade')).toBe(true)
      expect(liveEnters.some(item => item.kind === 'step' && item.animation === 'vista-live-enter-fade')).toBe(true)
      expect(liveEnters.some(item => item.kind === 'footer' && item.animation === 'vista-live-enter-fade')).toBe(true)
      expect(await page.evaluate(() => (window as unknown as { __jumpLatestMounts: () => number }).__jumpLatestMounts())).toBe(0)

      // Reloading the existing conversation must never animate historical rows.
      await page.addInitScript(() => {
        const reloadEnters: string[] = []
        ;(window as unknown as { __reloadEnters: string[] }).__reloadEnters = reloadEnters
        new MutationObserver(records => {
          for (const mutation of records) {
            for (const added of mutation.addedNodes) {
              if (!(added instanceof Element)) continue
              if (added.hasAttribute('data-vista-live-enter')) reloadEnters.push(added.getAttribute('data-vista-live-enter') || '')
              for (const nested of added.querySelectorAll('[data-vista-live-enter]')) reloadEnters.push(nested.getAttribute('data-vista-live-enter') || '')
            }
          }
        }).observe(document, { childList: true, subtree: true })
      })
      await page.reload()
      await expect(page.locator('article.assistant').last()).toContainText('Final progress answer.')
      const reloadEnters = await page.evaluate(() => (window as unknown as { __reloadEnters: string[] }).__reloadEnters)
      expect(reloadEnters).toEqual([])
    } finally { release() }
  })
})
