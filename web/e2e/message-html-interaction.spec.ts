import type { Message } from '@vista/client'
import { test, expect } from './fixtures'
import { scrollConversationTo, scrollToConversationEntry } from './conversation-scroll'

test.use({
  replyWithPrompt: true, colorScheme: 'light',
  launchOptions: { executablePath: process.env.VISTA_CHROME, ignoreDefaultArgs: ['--disable-popup-blocking'] },
})

test('completed HTML runs its inline controls directly without the trusted bridge', { tag: '@responsive' }, async ({ page, context, hasTouch, vista }) => {
  await vista.api('/agent-settings', { method: 'PUT', body: JSON.stringify({ htmlReplies: true }) })
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${id}`
  await page.addInitScript(() => localStorage.setItem('vista-appearance', 'dark'))
  await page.goto(vista.origin + path)
  const forbidden: string[] = []
  await context.route('**/vista-interaction-canary*', route => {
    forbidden.push(route.request().url())
    return route.fulfill({ body: 'This should not load' })
  })
  const chunks = [
    '<!--vista:html-interactive--><h2>Population timeline</h2><p id="state">Preview only</p>'
      + '<script>document.querySelector("#state").textContent = "Interaction running"</script>',
    `<label for="year">Year</label><input id="year" type="range" min="1949" max="1952" value="1949">
    <button id="play">Play</button>
    <p id="size-growth" hidden style="min-height:180px">The end of the animation.</p>
    <div style="text-align:right"><output id="value">1949</output></div>
    <p id="policy">Not checked</p><a href="https://reply-source.invalid/timeline">Source reference</a>
    <script>
      const slider = document.getElementById('year'), output = document.getElementById('value');
      const show = () => { output.textContent = slider.value; };
      slider.addEventListener('input', show);
      document.querySelector('#play').addEventListener('click', () => {
        function advance() {
          slider.value = String(+slider.value + 1); show();
          if (+slider.value < 1952) requestAnimationFrame(advance);
          else document.querySelector('#size-growth').hidden = false;
        }
        requestAnimationFrame(advance);
      });
      async function checkPolicy() {
        let parentBlocked = false, storageBlocked = false, fetchBlocked = false;
        try { parent.document.body; } catch { parentBlocked = true; }
        try { window.localStorage.getItem('not-readable'); } catch { storageBlocked = true; }
        try { await fetch(${JSON.stringify(vista.origin + '/vista-interaction-canary-fetch')}); } catch { fetchBlocked = true; }
        parent.postMessage({ kind: 'link', index: 0, revision: 1 }, '*');
        document.querySelector('#policy').textContent = [parentBlocked, storageBlocked, fetchBlocked, typeof RTCPeerConnection === 'undefined'].join(',');
      }
      checkPolicy();
    </script>
    <img id="blocked-image" src="${vista.origin}/vista-interaction-canary-image.png">`,
  ]
  const release = vista.pauseModelReplies(true)
  try {
    await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify(chunks))
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    const partial = page.frameLocator('article.main-output .message-html-frame')
    await expect(partial.locator('#state')).toHaveText('Preview only')
    await expect(page.locator('.message-html-interactive')).toHaveCount(0)
    const prompt = vista.modelRequests.at(-1)?.messages?.find(m => m.role === 'system')?.content
    expect(prompt).toContain('<!--vista:html-interactive-->')
    expect(prompt).toContain('Do not create or publish a separate HTML file unless the user explicitly asks')
  } finally { release() }

  const row = 'article.assistant:not(.main-output)'
  const interactive = page.locator(`${row} .message-html-interactive`)
  const active = interactive.contentFrame()
  const extraControl = page.locator(row).getByRole('button', { name: /^(Run|Stop) interaction$/ })
  await scrollToConversationEntry(page, `${row} .message-html-frame`, Infinity)
  await expect(extraControl).toHaveCount(0)
  await expect(active.locator('#state')).toHaveText('Interaction running')
  await expect(active.locator('#policy')).toHaveText('true,true,true,true')
  await expect(active.locator('#blocked-image')).toHaveJSProperty('complete', true)
  expect(forbidden).toEqual([])
  expect(context.pages()).toHaveLength(1)
  expect(await interactive.evaluate((node: HTMLIFrameElement) => node.contentDocument)).toBeNull()
  await expect(interactive).toHaveAttribute('sandbox', 'allow-scripts')
  await expect(active.getByRole('heading')).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(active.locator('a[href]')).toHaveCount(0)
  await expect(active.getByRole('link', { name: 'Source reference', exact: true })).toHaveCount(1)
  await expect(page.getByRole('link', { name: 'Source reference', exact: true })).toHaveCount(0)

  await active.getByRole('slider', { name: 'Year' }).press('ArrowRight')
  await expect(active.locator('#value')).toHaveText('1950')
  const height = await interactive.evaluate(node => node.clientHeight)
  await active.getByRole('button', { name: 'Play' }).click()
  await expect(active.locator('#value')).toHaveText('1952')
  await expect.poll(() => interactive.evaluate(node => node.clientHeight)).toBeGreaterThan(height)
  await page.evaluate(() => dispatchEvent(new StorageEvent('storage', { key: 'vista-appearance', newValue: 'light' })))
  await expect(active.getByRole('heading')).toHaveCSS('color', 'rgb(0, 0, 0)')
  await expect(active.locator('#value')).toHaveText('1952')

  const reply = page.locator(row)
  await expect(reply.getByRole('button', { name: 'Read as text', exact: true })).toHaveCount(0)
  await expect(reply.getByRole('button', { name: 'Copy reply', exact: true })).toHaveCount(0)
  const action = page.getByRole('button', { name: 'Quote selection', exact: true })
  const popover = page.locator('.message-quote-popover')
  const quote = page.locator('.sender-quote p')
  const value = active.locator('#value')
  await value.click()
  await expect(interactive).toBeFocused()
  await value.evaluate(node => {
    const { left, top, right, bottom } = node.getBoundingClientRect()
    parent.postMessage({ kind: 'vista-html-reply-selection', text: 'Unconfirmed candidate',
      rect: [left, top, right, bottom], source: { key: 'forged' } }, '*')
  })
  await expect(popover).toHaveText(/^“\s*Quote selection$/)
  await expect(quote).toHaveCount(0)
  await action.evaluate((button: HTMLButtonElement) => button.click())
  await expect(quote).toHaveCount(0)
  await active.getByRole('slider', { name: 'Year' }).press('Escape')
  await expect(action).toHaveCount(0)
  await value.dblclick()
  await expect(popover).toHaveText(/^“\s*Quote selection$/)
  await expect.poll(async () => {
    const selected = await value.boundingBox(), button = await action.boundingBox(), viewport = page.viewportSize()
    if (!selected || !button || !viewport) return null
    const gap = Math.max(button.y - selected.y - selected.height, selected.y - button.y - button.height)
    return {
      selected, button, gap,
      nearSelection: gap >= 4 && gap <= 16 && button.x <= selected.x + selected.width + 12 && button.x + button.width >= selected.x - 12,
      inViewport: button.x >= 0 && button.y >= 0 && button.x + button.width <= viewport.width && button.y + button.height <= viewport.height,
    }
  }, { message: 'the quote button aligns with the selected value, not the top of the chart' }).toMatchObject({ nearSelection: true, inViewport: true })
  await expect(quote).toHaveCount(0)
  const sourceKey = await reply.evaluate(node => node.closest<HTMLElement>('[data-display-key]')?.dataset.displayKey)
  expect(sourceKey).toBeTruthy()
  await expect(interactive).toBeFocused()
  await expect.poll(() => value.evaluate(() => window.getSelection()?.toString())).toBe('1952')
  if (hasTouch) await action.tap()
  else await action.click()
  await expect(quote).toHaveText('1952')
  await expect(interactive).not.toBeFocused()
  await expect.poll(() => value.evaluate(() => window.getSelection()?.rangeCount)).toBe(0)
  await expect(page.locator('.sender-card textarea')).toBeFocused()
  await expect(interactive).toHaveCount(1)
  await expect.poll(async () => ((await vista.api(path + '/messages')) as Message[]).find(m => m.role === 'assistant')?.content).toBe(chunks.join(''))
  await page.reload()
  await scrollToConversationEntry(page, `${row} .message-html-frame`, Infinity)
  await expect(active.locator('#state')).toHaveText('Interaction running')
  await expect(active.locator('#value')).toHaveText('1949')
  await expect(quote).toHaveText('1952')
  await page.locator('.sender-quote-source').click()
  await expect(page.locator('.quote-source-target')).toHaveAttribute('data-display-key', sourceKey!)
  await expect(extraControl).toHaveCount(0)
})

test('interactive HTML opens inline links like Markdown without a footer list', { tag: '@responsive' }, async ({ page, context, hasTouch, vista }) => {
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${id}`
  const fileText = 'Source data for this conversation only.'
  const { hash } = await vista.api(path + '/resources?attachment=1&name=source.txt', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: fileText,
  })
  const outside = 'https://inline-reply-source.invalid/report'
  await context.route(outside, route => route.fulfill({ body: 'Opened outside the reply' }))
  await page.goto(vista.origin + path)
  const html = `<!--vista:html-interactive--><p id="inline-links">See <a id="source" href="${outside}">Source report</a> and <a href="/api${path}/resources/${hash}">Source data</a>.</p>
    <button id="other-control">Unrelated control</button><a id="unsafe" href="javascript:void(0)">Unsafe link</a>
    <script>document.getElementById('source').setAttribute('data-vista-reply-link', '1')</script>`
  await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify([html]))
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const iframe = await scrollToConversationEntry(page, 'article.assistant:not(.main-output) .message-html-interactive', Infinity)
  const frame = iframe.contentFrame()
  const source = frame.locator('#inline-links').getByRole('link', { name: 'Source report', exact: true })
  const footer = page.locator('article.assistant:not(.main-output) .message-html-tools')
  await expect(source).toBeVisible()
  await expect(source).toHaveAttribute('data-vista-reply-link', '1')
  await expect(footer).toHaveCount(0)
  await expect(frame.locator('a[href]')).toHaveCount(0)
  await expect(frame.locator('meta[name="vista-reply-link-proof"]')).toHaveCount(0)
  await expect(frame.locator('#unsafe')).not.toHaveAttribute('data-vista-reply-link', /./)

  await page.evaluate(() => {
    const root = document.documentElement, open = window.open.bind(window)
    root.dataset.linkOpens = '0'
    window.open = (...args) => { root.dataset.linkOpens = String(Number(root.dataset.linkOpens) + 1); return open(...args) }
    window.addEventListener('message', event => {
      if (event.data?.proof === 'invalid-fixture-proof') root.dataset.invalidLinkReceived = 'true'
    })
  })
  const control = frame.getByRole('button', { name: 'Unrelated control' })
  await control.evaluate(node => node.addEventListener('click', () => {
    document.querySelector<HTMLAnchorElement>('#source')!.click()
    parent.postMessage({ kind: 'vista-interactive-link', proof: 'invalid-fixture-proof', index: 0, separate: false }, '*')
  }, { once: true }))
  await control.click()
  await expect(page.locator('html')).toHaveAttribute('data-invalid-link-received', 'true')
  await expect(page.locator('html')).toHaveAttribute('data-link-opens', '0')
  await expect(footer).toHaveCount(0)

  const [popup] = await Promise.all([page.waitForEvent('popup'), hasTouch ? source.tap() : source.click()])
  await expect(popup).toHaveURL(outside)
  expect(await popup.evaluate(() => ({ opener: !!window.opener, referrer: document.referrer }))).toEqual({ opener: false, referrer: '' })
  await popup.close()
  await frame.getByRole('link', { name: 'Source data', exact: true }).click()
  const preview = page.getByRole('dialog')
  await expect(preview).toBeVisible()
  await expect(preview).toContainText(fileText)
  await page.goBack()
  await expect(preview).toHaveCount(0)
  await expect(source).toBeVisible()
  await expect(footer).toHaveCount(0)

  // A browser refusing the forwarded popup leaves a single trusted retry.
  await page.evaluate(() => { window.open = () => null })
  await source.press('Enter')
  const retry = footer.getByRole('link', { name: 'Source report', exact: true })
  await expect(retry).toHaveAttribute('href', outside)
  await expect(footer.getByRole('link')).toHaveCount(1)
  const [opened] = await Promise.all([page.waitForEvent('popup'), retry.click()])
  await expect(opened).toHaveURL(outside)
  await opened.close()
  await expect(footer).toHaveCount(0)
  await expect(source).toBeVisible()
})

test('long interactive selection remains quotable with its endpoint off-screen', { tag: '@responsive' }, async ({ page, vista }) => {
  await vista.api('/agent-settings', { method: 'PUT', body: JSON.stringify({ htmlReplies: true }) })
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(vista.origin + `/sessions/${id}`)
  await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify([
    '<!--vista:html-interactive--><p id="selection-start">Beginning of quote</p>',
    '<div style="height:1400px" aria-hidden="true"></div><p id="selection-end" tabindex="0">Visible quote tail</p>',
  ]))
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const selector = 'article.assistant:not(.main-output) .message-html-interactive'
  const iframe = await scrollToConversationEntry(page, selector, Infinity)
  const frame = iframe.contentFrame(), start = frame.locator('#selection-start'), end = frame.locator('#selection-end')
  await expect.poll(() => iframe.evaluate(node => node.clientHeight)).toBeGreaterThan(1400)
  await expect(frame.locator('html')).toHaveCSS('scrollbar-width', 'none')
  await expect.poll(() => frame.locator('html').evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1)
  // Keep the reading viewport at the visible tail and select backwards.
  await scrollConversationTo(page, 1)
  await expect.poll(async () => {
    const [bounds, head, tail] = await Promise.all([page.locator('.messages').boundingBox(), start.boundingBox(), end.boundingBox()])
    return !!bounds && !!head && !!tail && head.y + head.height < bounds.y && tail.y >= bounds.y && tail.y + tail.height <= bounds.y + bounds.height
  }).toBe(true)
  await end.evaluate(node => node.focus({ preventScroll: true }))
  await expect(iframe).toBeFocused()
  const scroller = page.locator('.messages')
  await scroller.evaluate(list => {
    const frame = list.querySelector<HTMLIFrameElement>('.message-html-interactive')
    function moveDuringQuoteDelay(event: MessageEvent) {
      if (event.source !== frame?.contentWindow || event.data?.kind !== 'vista-html-reply-selection' || !event.data.text) return
      window.removeEventListener('message', moveDuringQuoteDelay)
      requestAnimationFrame(() => {
        const before = list.scrollTop
        list.addEventListener('scroll', () => {
          if (list.scrollTop !== before) list.setAttribute('data-quote-test-scrolled', 'true')
        }, { once: true })
        list.scrollTop = before - 24
      })
    }
    window.addEventListener('message', moveDuringQuoteDelay)
  })
  await end.evaluate(node => {
    window.getSelection()!.setBaseAndExtent(node, node.childNodes.length, document.getElementById('selection-start')!, 0)
  })
  await expect(scroller).toHaveAttribute('data-quote-test-scrolled', 'true')
  const quote = page.locator('.sender-quote p')
  await expect(quote).toHaveCount(0)
  await page.getByRole('button', { name: 'Quote selection', exact: true }).click()
  await expect(quote).toContainText('Beginning of quote')
  await expect(quote).toContainText('Visible quote tail')
})

test('scrolling over an interactive reply keeps the reader in place through reflow', { tag: '@responsive' }, async ({ page, vista }) => {
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(vista.origin + `/sessions/${id}`)
  await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify([
    '<!--vista:html-interactive--><section id="tall-reply" style="height:calc(1400px + 100vw)">',
    '<p>Responsive chart with a tall reading area.</p></section>',
  ]))
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const list = page.locator('.messages')
  const iframe = list.locator('article.assistant:not(.main-output) .message-html-interactive')
  const chart = iframe.contentFrame().locator('#tall-reply')
  const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect.poll(() => iframe.evaluate(node => node.clientHeight)).toBeGreaterThan(1400)
  const read = () => iframe.evaluate(frame => {
    const view = frame.closest('.messages')!
    const row = frame.closest('article')!
    return { gap: view.scrollHeight - view.clientHeight - view.scrollTop,
      anchor: row.getBoundingClientRect().top - view.getBoundingClientRect().top, height: frame.clientHeight }
  })
  await expect.poll(async () => (await read()).gap).toBeLessThanOrEqual(3)
  await expect(jump).toHaveCount(0)

  async function scrollOverReply(deltaY: number) {
    const point = await iframe.evaluate(frame => {
      const bounds = frame.closest('.messages')!.getBoundingClientRect()
      const box = frame.getBoundingClientRect()
      const x = (box.left + box.right) / 2
      const y = (Math.max(box.top, bounds.top) + Math.min(box.bottom, bounds.bottom)) / 2
      return document.elementFromPoint(x, y) === frame ? { x, y } : null
    })
    expect(point, 'the wheel is dispatched over the actual iframe').not.toBeNull()
    await chart.evaluate(node => {
      delete node.dataset.wheelObserved
      node.ownerDocument.addEventListener('wheel', event => { node.dataset.wheelObserved = String(event.isTrusted) }, { once: true })
    })
    await page.mouse.move(point!.x, point!.y)
    await page.mouse.wheel(0, deltaY)
    await expect(chart).toHaveAttribute('data-wheel-observed', 'true')
  }

  await scrollOverReply(-300)
  await expect.poll(async () => (await read()).gap).toBeGreaterThan(240)
  await expect(jump).toBeVisible()
  const viewport = page.viewportSize()!, before = await read()
  await page.setViewportSize({ ...viewport, width: viewport.width - 40 })
  await expect.poll(async () => (await read()).height).toBeLessThan(before.height)
  // The resized iframe's height has reached the host; let ResizeObserver
  // apply the reading-anchor or follow correction before comparing rows.
  await list.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  expect(Math.abs((await read()).anchor - before.anchor)).toBeLessThanOrEqual(3)
  await expect(jump).toBeVisible()

  await scrollOverReply(1500)
  await expect.poll(async () => (await read()).gap).toBeLessThanOrEqual(3)
  const narrow = await read()
  await page.setViewportSize(viewport)
  await expect.poll(async () => (await read()).height).toBeGreaterThan(narrow.height)
  await expect.poll(async () => (await read()).gap).toBeLessThanOrEqual(3)
  await expect(jump).toHaveCount(0)
})

for (const marker of ['html', 'html-interactive']) {
  test(`${marker} displays its text when the preview is unavailable`, async ({ page, vista }) => {
    await vista.api('/agent-settings', { method: 'PUT', body: JSON.stringify({ htmlReplies: true }) })
    const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
    await page.addInitScript(() => { Reflect.deleteProperty(HTMLIFrameElement.prototype, 'srcdoc') })
    await page.goto(vista.origin + `/sessions/${id}`)
    await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify([
      `<!--vista:${marker}--><p>Text available without the preview.</p>`,
      '<script>document.querySelector("p").textContent = "Script ran"</script>',
    ]))
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    const row = page.locator('article.assistant:not(.main-output)')
    await expect(row.locator('.message-html-text')).toHaveText('Text available without the preview.')
    await expect(row.locator('iframe')).toHaveCount(0)
    await expect(row.getByRole('button', { name: 'Read as text', exact: true })).toHaveCount(0)
  })
}
