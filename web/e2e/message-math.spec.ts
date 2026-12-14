import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'

test.use({ replyWithPrompt: true })

const source = [
  String.raw`Inline \(x^2\) and $\sqrt{2}$.`, '',
  String.raw`\[`,
  String.raw`(x-5)^2=x^2-10x+25,\qquad`,
  '(x-5)(x+5)=x^2+5x-5x-25=x^2-25。',
  String.raw`\]`, '',
  '$$', String.raw`\frac{1}{2} + `.repeat(64) + '1', '$$', '',
  String.raw`Prices: $5 or $10. Escaped: \$5.`,
  'Inline code: `$x^2$`.', '',
  '```tex', String.raw`\[x^2\]`, '```', '',
  String.raw`Invalid: \(\frac{1}\). Disabled: \(\htmlClass{extra-math-class}{x}\).`, '',
  '**Unfinished:** $x+1',
].join('\n')

test('messages render LaTeX while retaining copyable source and keeping wide formulas inside the conversation', { tag: '@responsive' }, async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.locator('.sender-card textarea').fill(source)
  await page.getByRole('button', { name: 'Send', exact: true }).click()

  const sentSelector = 'article.user .markdown'
  const replySelector = 'article.assistant:not(.main-output) .markdown'
  const sent = await scrollToConversationEntry(page, sentSelector)
  await expect(sent.locator('math msup').first()).toBeAttached()
  await expect(sent.locator('p .katex math').first()).toBeAttached()
  await expect(sent.locator('math msqrt')).toHaveCount(1)
  await expect(sent.locator('.math-block .katex-display')).toHaveCount(2)
  await expect(sent.locator('.math-block math').first()).toContainText('25。')
  await expect(sent).toContainText('Prices: $5 or $10. Escaped: $5.')
  await expect(sent.locator('p code')).toHaveText('$x^2$')
  await expect(sent.locator('pre code')).toHaveText(String.raw`\[x^2\]`)
  await expect(sent).toContainText(String.raw`Invalid: \frac{1}.`)
  await expect(sent.locator('.extra-math-class')).toHaveCount(0)
  await expect(sent.locator('strong')).toHaveText('Unfinished:')
  await expect(sent).toContainText('$x+1')
  await expect.poll(() => page.evaluate(() => [...document.fonts].some(font => font.family === 'KaTeX_Main' && font.status === 'loaded'))).toBe(true)

  const wide = sent.locator('.math-block').nth(1)
  await expect.poll(() => wide.evaluate(block => {
    const equation = block.querySelector('.katex-display > .katex')!
    block.scrollLeft = 0
    const startVisible = equation.getBoundingClientRect().left >= block.getBoundingClientRect().left - 1
    block.scrollLeft = block.scrollWidth
    const messages = block.closest('.messages')!
    return startVisible && block.scrollLeft > 0 && messages.scrollWidth <= messages.clientWidth + 1
  })).toBe(true)

  const reply = await scrollToConversationEntry(page, replySelector, Infinity)
  await expect(reply.locator('math msqrt')).toHaveCount(1)
  await expect(reply.locator('.math-block math').first()).toContainText('25。')
  await page.locator('article.assistant').getByRole('button', { name: 'Copy reply', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`Mock reply: ${source}`)

  await page.reload()
  await scrollToConversationEntry(page, replySelector, Infinity)
  await expect(reply.locator('.math-block math mfrac').first()).toBeAttached()
})
