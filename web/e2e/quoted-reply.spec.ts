import type { Locator, Page } from '@playwright/test'
import { scrollToConversationEntry, scrollToMessage } from './conversation-scroll'
import { test, expect, type VistaFixture } from './fixtures'
import { test as historyTest } from './long-history-fixture'
import type { MainOutput, Message, QueuedInput } from '@vista/client'
import { quoteStoragePrefix } from '../src/state/quotedReply'

test.use({ replyWithPrompt: true })
const passage = 'A quoted passage with café and 中文🙂.'
const secondPassage = 'A separate paragraph can be quoted alongside the first.'

for (const scenario of ['covered missing', 'older missing', 'opening valid', 'opening read error', 'opening switch', 'older valid', 'older long valid', 'older long interrupted'] as const) {
  const long = scenario.startsWith('older long')
  const opening = scenario.startsWith('opening ')
  const valid = scenario.endsWith('valid') || long || opening
  historyTest(`quote source navigation stops at its sequence boundary: ${scenario}`, { tag: valid ? '@responsive' : [] }, async ({ page, vista, historySeed }) => {
    historyTest.setTimeout(90_000)
    const base = `/sessions/${historySeed.sessionId}`
    const messages: Message[] = await vista.api(base + '/messages')
    const runId = messages[0]!.runId
    const path = `${base}/runs/${runId}/main-outputs`
    const latest: MainOutput[] = await vista.api(path)
    const earlier: MainOutput[] = await vista.api(`${path}?before=${latest[0]!.sequence}`)
    const outputs = [...earlier, ...latest]
    const target = scenario === 'covered missing' ? outputs.at(-3)! : long ? outputs[0]! : valid ? outputs[10]! : outputs[Math.floor(outputs.length / 2)]!
    const key = `output/${runId}/main/${target.turn}${valid ? '' : '/deleted'}`
    await page.goto(vista.origin)
    await page.evaluate(({ storageKey, key, target }) => localStorage.setItem(storageKey, JSON.stringify({ nextId: 2, items: [{ id: 1, role: 'assistant', text: 'Preserved quote',
      source: { key, sequence: target.sequence, createdAt: target.createdAt } }] })), { storageKey: quoteStoragePrefix + historySeed.sessionId, key, target })
    if (scenario === 'older long interrupted') await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        const list = document.querySelector<HTMLElement>('.messages')
        const source = list?.querySelector<HTMLElement>('.quote-source-target')
        if (!list || !source || !document.querySelector('.history-loading')) return
        const bounds = list.getBoundingClientRect(), box = source.getBoundingClientRect()
        if (box.top < bounds.bottom && box.bottom > bounds.top) return
        const wheel = new WheelEvent('wheel', { deltaY: 200, bubbles: true, cancelable: true })
        list.dispatchEvent(wheel)
        document.body.dataset.quoteInterrupted = String(!wheel.defaultPrevented)
        observer.disconnect()
      })
      observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
    })
    const other = scenario === 'opening switch' ? await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Other conversation' }) }) : null
    let releaseIndex = () => {}
    let releaseOverview = () => {}
    let indexStarted = false
    let overviewStarted = false
    if (opening) {
      const held = new Promise<void>(resolve => { releaseIndex = resolve })
      await page.route(`**/api${path}*`, async route => {
        indexStarted = true
        await held
        if (scenario === 'opening read error') await route.fulfill({ status: 503, body: 'Fixture index unavailable' })
        else await route.continue()
      })
    }
    if (scenario === 'opening valid') {
      const held = new Promise<void>(resolve => { releaseOverview = resolve })
      await page.route(`**/api${base}/runs/${runId}/overview*`, async route => {
        overviewStarted = true
        await held
        await route.continue()
      })
    }
    let release = () => {}
    let sourceReadStarted = false
    if (scenario === 'older long valid') {
      // The native fitting probes can reach this body before the quote click.
      // Hold the first matching read, even if it starts during opening.
      const held = new Promise<void>(resolve => { release = resolve })
      page.once('close', release)
      let first = true
      await page.route(url => url.pathname === `/api${base}/runs/${runId}/model-output`
        && url.searchParams.get('turn') === String(target.turn), async route => {
        if (!first) return route.continue()
        first = false
        sourceReadStarted = true
        await held
        await route.continue()
      })
    }
    const reads: string[] = []
    page.on('request', request => {
      if (/\/(?:model-output|main-outputs)(?:\?|$)|\/messages\?before=/.test(request.url())) reads.push(request.url())
    })
    await page.goto(vista.origin + base)
    const list = page.locator('.messages')
    if (opening) {
      try {
        await expect.poll(() => indexStarted).toBe(true)
        // The source click must overlap the held index, not a whole-view
        // loading flag: a complete saved reply can already be readable.
        await page.locator('.sender-quote-source').click()
        const reply = page.locator('article.assistant:not(.main-output)')
        await expect(reply).toContainText('Final progress answer.')
        if (scenario === 'opening valid') {
          // Delayed execution metadata need not mount offscreen rows during
          // an opening quote lookup. It must not displace the saved reply.
          await expect.poll(() => overviewStarted).toBe(true)
          const received = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === `/api${base}/runs/${runId}/overview`)
          releaseOverview()
          await (await received).finished()
          await expect.poll(() => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(3)
          await expect(reply).toBeInViewport()
        }
        await expect(page.locator('.quote-source-target')).not.toBeInViewport()
        if (other) {
          const drawer = page.locator('.mobile-sessions-trigger')
          if (await drawer.isVisible()) await drawer.click()
          await page.locator('.session-card').filter({ hasText: 'Other conversation' }).click()
          await expect(page).toHaveURL(`${vista.origin}/sessions/${other.id}`)
          await expect(list).toHaveAttribute('aria-busy', 'false')
        }
      } finally { releaseOverview(); releaseIndex() }
      if (other) {
        await expect(page.locator('.quote-source-target')).toHaveCount(0)
        await expect(page.locator('.history-loading')).toHaveCount(0)
        expect(vista.modelRequests).toHaveLength(0)
        return
      }
      if (scenario === 'opening read error') {
        await expect(page.locator('.error')).toContainText('Output could not be loaded.')
        await expect(page.locator('.sender-quote p')).toHaveText('Preserved quote')
        await expect(list).toHaveAttribute('aria-busy', 'false')
        await expect(page.locator('article.assistant:not(.main-output)')).toContainText('Final progress answer.')
        expect(vista.modelRequests).toHaveLength(0)
        return
      }
    } else {
      await expect(list).toHaveAttribute('aria-busy', 'false')
    }
    // Readable text can precede the output index that defines the initial
    // history boundary. An older missing quote must start outside that range.
    if (scenario === 'older missing') {
      await expect.poll(async () => Number(await list.getAttribute('data-history-start'))).toBeGreaterThan(target.sequence)
    }
    if (scenario === 'covered missing') {
      // Establish the actual indexed tail and let its bodies settle before
      // asserting that looking up a missing key makes no additional reads.
      await expect.poll(async () => Number(await list.getAttribute('data-history-start'))).toBeGreaterThan(outputs[0]!.sequence)
      const visibleOutput = list.locator(`[data-display-key="output/${runId}/main/${target.turn}"] .markdown`)
      await expect(visibleOutput).toContainText(`Progress ${target.turn}.`)
      await expect(list).toHaveAttribute('data-history-loading', 'false')
    }
    const start = Number(await list.getAttribute('data-history-start'))
    const before = reads.length
    try {
      if (scenario !== 'opening valid') await page.locator('.sender-quote-source').click()
      if (scenario === 'older long valid') {
        await expect.poll(() => sourceReadStarted).toBe(true)
        await expect(page.locator('article.assistant:not(.main-output)')).toBeInViewport()
      }
      release()
      if (scenario === 'older long interrupted') {
        await expect(page.locator('body')).toHaveAttribute('data-quote-interrupted', 'true')
        await expect(list).toHaveAttribute('aria-busy', 'false')
        await expect(page.locator('article.assistant:not(.main-output)')).toBeInViewport()
        await expect(page.locator('.quote-source-target')).not.toBeInViewport()
      } else if (valid) {
        await expect(page.locator('.quote-source-target')).toHaveAttribute('data-display-key', key)
        await expect(page.locator('.quote-source-target')).toBeInViewport()
        await expect(page.locator('.quote-source-target')).toContainText(long ? 'Long progress ending.' : 'Saved progress text.')
        await expect(list).toHaveAttribute('aria-busy', 'false')
        // The measured source remains visible after navigation has settled.
        await expect(page.locator('.quote-source-target')).toBeInViewport()
        await expect(list).toHaveCSS('overflow-y', 'auto')
        if (scenario === 'opening valid') {
          // The viewport and the click share one paginated index read.
          const indexPages = reads.filter(read => new URL(read).pathname === `/api${path}`)
          expect(indexPages).toHaveLength(2)
          expect(new Set(indexPages).size).toBe(2)
        }
        if (long) {
          await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
          await expect(list).toHaveAttribute('aria-busy', 'false')
          await expect(page.locator('article.assistant:not(.main-output)')).toBeInViewport()
          await page.locator('.sender-quote-source').click()
          await expect(page.locator('.quote-source-target')).toBeInViewport()
          await expect(list).toHaveAttribute('aria-busy', 'false')
        }
      } else {
        await expect(page.locator('.error')).toContainText('The original message is no longer available.')
        await expect(page.locator('.sender-quote p')).toHaveText('Preserved quote')
        const after = Number(await list.getAttribute('data-history-start'))
        expect(after).toBeLessThanOrEqual(target.sequence)
        expect(after).toBeGreaterThan(outputs[0]!.sequence)
        if (scenario === 'covered missing') {
          expect(start).toBeLessThanOrEqual(target.sequence)
          expect(after).toBe(start)
          expect(reads.length).toBe(before)
        } else {
          expect(start).toBeGreaterThan(target.sequence)
          expect(after).toBeLessThan(start)
        }
      }
    } finally { release() }
    expect(vista.modelRequests).toHaveLength(0)
  })
}

async function createConversation(page: Page, vista: VistaFixture, content = `${passage}\n\n${secondPassage}`) {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await vista.api(`/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ content, modelKey: 'test' }) })
  await expect.poll(async () => (await vista.api(`/sessions/${session.id}/messages`) as Message[]).filter(message => message.role === 'assistant').length).toBe(1)
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await expect(page.locator('article.assistant [data-quote-role]')).toContainText(content.split('\n')[0]!)
  return session
}

async function selectText(source: Locator, text?: string, occurrence = 1) {
  await source.scrollIntoViewIfNeeded()
  return source.evaluate((element, { text, occurrence }) => {
    const range = document.createRange()
    if (text) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      let node: Node | null
      let remaining = occurrence
      find: while ((node = walker.nextNode())) {
        const body = node.textContent || ''
        for (let offset = body.indexOf(text); offset >= 0; offset = body.indexOf(text, offset + text.length)) {
          if (--remaining) continue
          range.setStart(node, offset)
          range.setEnd(node, offset + text.length)
          break find
        }
      }
      if (range.collapsed) throw new Error('Quoted passage was not found')
    } else range.selectNodeContents(element)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    return selection.toString()
  }, { text, occurrence })
}

async function quoteSelected(page: Page, touch: boolean) {
  const action = page.getByRole('button', { name: 'Quote selection', exact: true })
  await expect(action).toBeVisible()
  const bounds = (await action.boundingBox())!
  const viewport = page.viewportSize()!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width)
  expect(bounds.y).toBeGreaterThanOrEqual(0)
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height)
  if (touch) await action.tap()
  else await action.click()
  await expect(page.getByRole('group', { name: 'Quoted text', exact: true })).toBeVisible()
  await expect(page.locator('.sender-card textarea')).toBeFocused()
}

test('selected text reaches the model with the question and remains quoted after refresh', { tag: '@responsive' }, async ({ page, vista, isMobile }, testInfo) => {
  const session = await createConversation(page, vista)
  const input = page.locator('.sender-card textarea')
  const reply = page.locator('article.assistant')
  await input.fill('Explain this passage.')
  await selectText(reply.locator('[data-quote-role]'), passage)
  await expect(page.locator('.message-quote-action')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('selection-action.png'), animations: 'disabled' })
  await quoteSelected(page, isMobile)
  await expect(input).toHaveValue('Explain this passage.')
  await expect(page.locator('.sender-quote p')).toHaveText(passage)
  await expect(page.locator('.sender-quote-source')).toHaveText(`Quoted reply · ${await reply.locator('time').innerText()}`)
  await page.screenshot({ path: testInfo.outputPath('quoted-draft-light.png'), animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.screenshot({ path: testInfo.outputPath('quoted-draft-dark.png'), animations: 'disabled' })
  await scrollToConversationEntry(page, 'article.user [data-quote-role]')
  await selectText(page.locator('article.user [data-quote-role]'), secondPassage)
  await quoteSelected(page, isMobile)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const expected = `Quote 1\n> Immediately before: Mock reply:\n> Selected text: ${passage}\n\nQuote 2\n> Immediately before: ${passage}\n> Selected text: ${secondPassage}\n\nExplain this passage.`
  await expect.poll(() => vista.modelRequests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)?.content).toBe(expected)
  await expect(page.locator('.sender-quote')).toHaveCount(0)
  await expect(input).toHaveValue('')
  await expect.poll(async () => (await vista.api(`/sessions/${session.id}/messages`) as Message[]).filter(message => message.role === 'assistant').length).toBe(2)
  const saved: Message[] = await vista.api(`/sessions/${session.id}/messages`)
  const sent = saved.filter(item => item.role === 'user').at(-1)!
  expect(sent.content).toBe(expected)
  await page.reload()
  await scrollToMessage(page, sent.sequence)
  const message = page.locator('article.user').last()
  await expect(message.locator('blockquote')).toHaveText([
    `Immediately before: Mock reply: Selected text: ${passage}`,
    `Immediately before: ${passage} Selected text: ${secondPassage}`,
  ])
  await expect(message).toContainText('Explain this passage.')
  await expect(message).toContainText('Quote 1')
  await expect(message).toContainText('Quote 2')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
})

test('repeated text in one code block sends the cue from the actual selection', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  const repeated = '[Existing actions and usage]'
  const cues = ['The main answer ends here.', 'The follow-up ends here.']
  const sourceText = ['Proposed layout:', '', '```', cues[0], repeated, cues[1], repeated, 'Total time 2m 5s', '```'].join('\n')
  for (const [index, cue] of cues.entries()) {
    const session = await createConversation(page, vista, sourceText)
    const source = page.locator('article.assistant pre code')
    await expect(source).toContainText(cues[1]!)
    expect(await selectText(source, repeated, index + 1)).toBe(repeated)
    await quoteSelected(page, isMobile)
    const card = page.locator('.sender-quote')
    await expect(card.locator('p')).toHaveText(repeated)
    await expect(card.locator('.sender-quote-hint')).toHaveCount(0)
    await expect.poll(async () => (await vista.api(`/drafts/${session.id}`)).quote?.items[0]?.hint).toEqual({ side: 'before', text: cue })
    await page.reload()
    await card.getByRole('button', { name: 'Expand quote', exact: true }).click()
    await expect(card.locator('.sender-quote-hint')).toHaveText(`Immediately before: ${cue}`)
    await card.getByRole('button', { name: 'Collapse quote', exact: true }).click()
    const question = 'Should this be here?'
    await page.locator('.sender-card textarea').fill(question)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    // Check the new user message alone: resolving the occurrence must not depend
    // on the original reply being in the retained model history.
    const expected = `Quote 1\n> Immediately before: ${cue}\n> Selected text: ${repeated}\n\n${question}`
    await expect.poll(() => vista.modelRequests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)?.content).toBe(expected)
  }
})

test('restored legacy quote drafts show the new question in the anchor preview', { tag: '@responsive' }, async ({ page, vista }) => {
  const session = await createConversation(page, vista)
  const text = Array.from({ length: 60 }, (_, i) => `Legacy quoted paragraph ${i + 1}.`).join('\n\n')
  await page.evaluate(({ key, text }) => localStorage.setItem(key, JSON.stringify({ role: 'assistant', text })), { key: quoteStoragePrefix + session.id, text })
  await page.reload()
  await expect(page.locator('.sender-quote p')).toHaveText(text)
  const question = 'Please explain the new question.'
  await page.locator('.sender-card textarea').fill(question)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(async () => (await vista.api(`/sessions/${session.id}/messages`) as Message[]).filter(message => message.role === 'assistant').length).toBe(2)
  await expect(page.locator('.conversation-recent-message')).toHaveCount(0)
  const expected = 'Quote 1\n' + text.split('\n').map(line => '> ' + line).join('\n') + '\n\n' + question
  expect(vista.modelRequests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)?.content).toBe(expected)
  const messages = await vista.api(`/sessions/${session.id}/messages`) as Message[]
  expect(messages.filter(message => message.role === 'user').at(-1)?.content).toBe(expected)
  await expect(page.locator('.sender-quote')).toHaveCount(0)
  const snapshot = await vista.api(`/sessions/${session.id}/snapshot`) as { anchors?: { preview: string }[] }
  expect(snapshot.anchors?.at(-1)?.preview).toBe(question)
  await page.reload()
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  if (page.viewportSize()!.width > 830 && page.viewportSize()!.height > 520) {
    await page.locator('.conversation-anchor-rail .anchor-dot-btn').last().hover()
    await expect(page.locator('.anchor-preview-popover')).toContainText(question)
  } else {
    await page.locator('.mobile-anchors-trigger').click()
    await expect(page.locator('.mobile-anchor-item').last()).toContainText(question)
  }
})

test('quotes append, persist with their own session draft, and can be removed independently', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  const first = await createConversation(page, vista)
  const input = page.locator('.sender-card textarea')
  await input.fill('Keep my existing question.')
  const source = page.locator('article.assistant [data-quote-role]')
  await selectText(source, passage)
  await quoteSelected(page, isMobile)
  await scrollToConversationEntry(page, 'article.user [data-quote-role]')
  await selectText(page.locator('article.user [data-quote-role]'), secondPassage)
  await quoteSelected(page, isMobile)
  await selectText(source, secondPassage)
  await quoteSelected(page, isMobile)
  await expect(page.locator('.sender-quote p')).toHaveText([passage, secondPassage, secondPassage])
  const third = page.locator('.sender-quote[data-quote-id="3"]')
  await third.getByRole('button', { name: 'Expand quote', exact: true }).click()
  await page.getByRole('button', { name: 'Remove quote 2', exact: true }).click()
  await expect(third.getByRole('button', { name: 'Collapse quote', exact: true })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.sender-quote-header strong')).toHaveText(['Quote 1', 'Quote 2'])
  await expect(third.getByRole('button', { name: 'Remove quote 2', exact: true })).toBeVisible()
  await page.reload()
  await expect(page.locator('.sender-quote p')).toHaveText([passage, secondPassage])
  await expect(page.locator('.sender-quote-header strong')).toHaveText(['Quote 1', 'Quote 2'])
  await expect(input).toHaveValue('Keep my existing question.')
  const second = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(`${vista.origin}/sessions/${second.id}`)
  await expect(page.locator('.sender-quote')).toHaveCount(0)
  await input.fill('A different question.')
  await page.goto(`${vista.origin}/sessions/${first.id}`)
  await expect(page.locator('.sender-quote p')).toHaveText([passage, secondPassage])
  await expect(input).toHaveValue('Keep my existing question.')
  await page.locator('.sender-quote-source').first().click()
  await expect(page.locator('.quote-source-target')).toContainText(passage)
  await expect(page.locator('.quote-source-target')).toBeInViewport()
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  await scrollToConversationEntry(page, 'article.user [data-quote-role]')
  await selectText(page.locator('article.user [data-quote-role]'), passage)
  await quoteSelected(page, isMobile)
  await expect(page.locator('.sender-quote-header strong')).toHaveText(['Quote 1', 'Quote 2', 'Quote 3'])
  await expect(page.locator('.sender-quote-source').last()).toContainText('Quoted message')
  await page.getByRole('button', { name: 'Remove quote 1', exact: true }).click()
  await page.getByRole('button', { name: 'Remove quote 1', exact: true }).click()
  await page.getByRole('button', { name: 'Remove quote 1', exact: true }).click()
  await expect(page.locator('.sender-quote')).toHaveCount(0)
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Keep my existing question.')
  await page.reload()
  await expect(page.locator('.sender-quote')).toHaveCount(0)
  await input.fill('')
  await scrollToConversationEntry(page, 'article.user [data-quote-role]')
  await selectText(page.locator('article.user [data-quote-role]'), passage)
  await quoteSelected(page, isMobile)
  await expect(page.locator('.sender-quote-header strong')).toHaveText('Quote 1')
  await expect(page.locator('.sender-quote')).toHaveAttribute('data-quote-id', '5')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await input.fill('Explain the remaining quote.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => vista.modelRequests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)?.content)
    .toBe(`Quote 1\n> Immediately after: ${secondPassage}\n> Selected text: ${passage}\n\nExplain the remaining quote.`)
  const messages = await vista.api(`/sessions/${first.id}/messages`) as Message[]
  expect(messages.find(message => message.role === 'user')!.content).toBe(`${passage}\n\n${secondPassage}`)
})

test('the quote action waits for a settled selection and stays dismissed after copying, scrolling, or Escape', { tag: '@responsive' }, async ({ page, vista, isMobile }) => {
  await createConversation(page, vista)
  const source = page.locator('article.assistant [data-quote-role]')
  const action = page.locator('.message-quote-action')
  await selectText(source, passage)
  await page.waitForTimeout(200)
  await expect(action).toHaveCount(0)
  await selectText(source, secondPassage)
  await page.waitForTimeout(200)
  await expect(action).toHaveCount(0)
  await expect(action).toBeVisible()

  await source.dispatchEvent('pointerdown', { pointerType: isMobile ? 'touch' : 'mouse', buttons: 1 })
  await selectText(source, passage)
  await page.waitForTimeout(500)
  await expect(action).toHaveCount(0)
  await source.dispatchEvent('pointerup', { pointerType: isMobile ? 'touch' : 'mouse', buttons: 0 })
  await expect(action).toHaveCount(0)
  await expect(action).toBeVisible()
  await page.evaluate(() => document.dispatchEvent(new Event('copy')))
  await source.dispatchEvent('pointerdown')
  await source.dispatchEvent('pointerup')
  await page.waitForTimeout(500)
  await expect(action).toHaveCount(0)
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(passage)

  await selectText(source, secondPassage)
  await source.dispatchEvent(isMobile ? 'touchmove' : 'wheel')
  await page.locator('.messages').dispatchEvent('scroll')
  await page.waitForTimeout(500)
  await expect(action).toHaveCount(0)
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(secondPassage)
  await selectText(source, passage)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(500)
  await expect(action).toHaveCount(0)
  await expect(page.locator('.sender-quote')).toHaveCount(0)
})

test('selection stays within one message and Escape dismisses the action without sending', async ({ page, vista }) => {
  await createConversation(page, vista)
  await page.locator('.messages').evaluate(element => {
    const sources = element.querySelectorAll('[data-quote-role]')
    const range = document.createRange()
    range.setStart(sources[0]!.firstChild!.firstChild!, 0)
    range.setEnd(sources[1]!.firstChild!.firstChild!, 4)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await expect(page.locator('.message-quote-action')).toHaveCount(0)
  await selectText(page.locator('article.assistant [data-quote-role]'), passage)
  await expect(page.locator('.message-quote-action')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.message-quote-action')).toHaveCount(0)
  await expect(page.locator('.sender-quote')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  expect(vista.modelRequests).toHaveLength(1)
})

test('a quote sent during execution reaches the next model request intact', async ({ page, vista, isMobile }) => {
  const session = await createConversation(page, vista)
  const release = vista.pauseModelReplies()
  try {
    const input = page.locator('.sender-card textarea')
    await input.fill('Keep working.')
    await input.press('Enter')
    await expect(page.getByRole('button', { name: 'Stop current execution', exact: true })).toBeEnabled()
    await selectText(page.locator('article.assistant [data-quote-role]'), passage)
    await quoteSelected(page, isMobile)
    await input.fill('Explain this next.')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    const expected = `Quote 1\n> Immediately before: Mock reply:\n> Selected text: ${passage}\n\nExplain this next.`
    await expect.poll(async () => (await vista.api(`/sessions/${session.id}/inputs`) as QueuedInput[]).find(item => item.content.endsWith('Explain this next.'))).toMatchObject({ status: 'queued', content: expected })
    await expect(page.locator('.sender-quote')).toHaveCount(0)
    release()
    await expect.poll(() => vista.modelRequests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)?.content).toBe(expected)
  } finally { release() }
})

test('long selections remain complete while the quote preview keeps the composer reachable', { tag: '@responsive' }, async ({ page, vista, isMobile }, testInfo) => {
  const content = 'Long quoted text café 中文🙂. '.repeat(160) + 'End of the full quote.'
  await createConversation(page, vista, content)
  const source = page.locator('article.assistant [data-quote-role]')
  await expect(source).toContainText('End of the full quote.')
  const selected = await selectText(source)
  expect(new TextEncoder().encode(selected).length).toBeGreaterThan(4096)
  await quoteSelected(page, isMobile)
  await expect(page.locator('.sender-quote p')).toHaveText(selected)
  await page.getByRole('button', { name: 'Expand quote', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Collapse quote', exact: true })).toHaveAttribute('aria-expanded', 'true')
  await page.getByRole('button', { name: 'Collapse quote', exact: true }).click()
  const input = page.locator('.sender-card textarea')
  await input.fill('Explain the ending.')
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toBeInViewport()
  await page.screenshot({ path: testInfo.outputPath('long-quote-preview.png'), animations: 'disabled' })
  await send.click()
  const expected = 'Quote 1\n' + selected.split('\n').map(line => `> ${line}`).join('\n') + '\n\nExplain the ending.'
  await expect.poll(() => vista.modelRequests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)?.content).toBe(expected)
})

test('a quoted message crosses the inline threshold without losing or truncating the draft', async ({ page, vista, isMobile }) => {
  await createConversation(page, vista, 'Quoted text. '.repeat(630))
  const selected = await selectText(page.locator('article.assistant [data-quote-role]'))
  expect(Buffer.byteLength(selected)).toBeGreaterThan(8192)
  await quoteSelected(page, isMobile)
  const input = page.locator('.sender-card textarea')
  const question = 'Explain this quote. ' + 'x'.repeat(60000)
  await input.fill(question)
  await expect(page.locator('.message-size-hint')).toContainText('message.txt')
  await expect(page.locator('.sender-quote p')).toHaveText(selected)
  await expect(input).toHaveValue(question)
  await input.fill('Explain this quote.')
  await expect(page.locator('.message-size-hint')).toHaveCount(0)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const expected = 'Quote 1\n' + selected.split('\n').map(line => `> ${line}`).join('\n') + '\n\nExplain this quote.'
  await expect.poll(() => vista.modelRequests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)?.content).toBe(expected)
})

test('a real mouse drag can quote text without changing the existing question', { tag: '@desktop-only' }, async ({ page, vista, isMobile }) => {
  await createConversation(page, vista)
  const input = page.locator('.sender-card textarea')
  await input.fill('Keep this question.')
  await selectText(page.locator('article.assistant [data-quote-role]'), passage)
  const bounds = await page.evaluate(() => {
    const selection = window.getSelection()!
    const rect = selection.getRangeAt(0).getBoundingClientRect()
    selection.removeAllRanges()
    return { left: rect.left, right: rect.right, top: rect.top, height: rect.height }
  })
  await page.mouse.move(bounds.left + 1, bounds.top + bounds.height / 2)
  await page.mouse.down()
  await page.mouse.move(bounds.right - 1, bounds.top + bounds.height / 2, { steps: 12 })
  await page.mouse.up()
  const selected = await page.evaluate(() => window.getSelection()?.toString() || '')
  expect(selected.length).toBeGreaterThan(10)
  expect(passage).toContain(selected)
  await quoteSelected(page, false)
  await expect(page.locator('.sender-quote p')).toHaveText(selected)
  await expect(input).toHaveValue('Keep this question.')
})

test('long message: quoted text and escaped paths share the exact inline byte limit', { tag: '@responsive' }, async ({ page, vista }) => {
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const root = `/sessions/${id}`
  const paths = ['/folder/a&b<界>.txt']
  const suffix = '\n\nLocal file attachments (read with tools if needed): ["/folder/a\\u0026b\\u003c界\\u003e.txt"]'
  const prefix = 'Quote 1\n> selected 🙂\n> second line\n\n'
  const start = ' \t界🙂\n', end = ' end  \n'
  const inline = start + 'x'.repeat(65536 - Buffer.byteLength(prefix + start + end + suffix)) + end
  await vista.api(`/drafts/${id}`, { method: 'PUT', body: JSON.stringify({ revision: 0, text: inline, paths, images: [],
    quote: { items: [{ id: 1, role: 'user', text: 'selected 🙂\nsecond line', hint: { side: 'before', text: 'context' } }], nextId: 2 } }) })
  await page.goto(vista.origin + root)
  const input = page.locator('.sender-card textarea')
  await expect(input).toHaveValue(inline)
  await expect(page.locator('.sender-attachment')).toContainText(paths[0]!)
  // A nearby cue is optional; it cannot force an otherwise inline message into a file.
  const hint = page.locator('.message-size-hint')
  await expect(hint).toHaveCount(0)
  const text = inline + ' '
  await input.fill(text)
  await expect(hint).toContainText('message.txt')
  await page.locator('.composer-send').click()
  const user = page.locator('article.user')
  await expect(user.locator('.message-file')).toContainText('Full message')
  const [message] = await vista.api(`${root}/messages`)
  expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(512)
  const [file] = await vista.api(`${root}/messages/${message.id}/attachments`)
  expect(file).toMatchObject({ messageText: true, name: 'message.txt', bytes: 65537 })
  const data = await page.request.get(`${vista.origin}/api${root}/resources/${file.hash}`)
  expect(await data.text()).toBe(prefix + text + suffix)
  await expect.poll(async () => (await vista.api(`${root}/checkpoint`)).session.executing).toBe(false)
  await user.hover()
  await user.getByRole('button', { name: 'Edit message', exact: true }).click()
  await expect(input).toHaveValue(prefix + text + suffix)
  await expect(page.locator('.sender-attachment, .sender-quote')).toHaveCount(0)
})
