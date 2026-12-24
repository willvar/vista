import type { Message } from '@vista/client'
import { test, expect } from './fixtures'
import { scrollToConversationEntry } from './conversation-scroll'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLW8AAAAASUVORK5CYII=', 'base64')
test.use({
  replyWithPrompt: true, colorScheme: 'light',
  // Exercise forwarding under the browser's real popup policy.
  launchOptions: { executablePath: process.env.VISTA_CHROME, ignoreDefaultArgs: ['--disable-popup-blocking'] },
})

test('HTML replies stream, fit the message, follow theme and keep sources usable', { tag: '@responsive' }, async ({ page, context, hasTouch, vista }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  expect((await vista.api('/agent-settings')).htmlReplies).toBe(false)
  await vista.api('/agent-settings', { method: 'PUT', body: JSON.stringify({ htmlReplies: true }) })
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${id}`
  const { hash } = await vista.api(path + '/resources?name=screenshot.png', {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png,
  })
  await page.addInitScript(() => localStorage.setItem('vista-appearance', 'dark'))
  await page.goto(vista.origin + path)
  const forbidden: string[] = []
  await context.route('**/vista-reply-network-canary*', route => {
    forbidden.push(route.request().url())
    return route.abort()
  })
  const sourceURL = 'https://reply-source.invalid/report'
  await context.route(sourceURL, route => route.fulfill({ body: 'Opened by Vista' }))
  const chunks = ['<!--vista:html--><p id="reply-prose">Visible already<strong', `> and complete.</strong></p>
    <style>.reply-grid{display:grid;grid-template-columns:minmax(0,1fr)} @media (min-width:700px){.reply-grid{grid-template-columns:1fr 1fr}}</style>
    <div class="reply-grid"><figure>
      <svg width="160" height="125" role="img" aria-label="Diagram"><rect width="40" height="20" fill="teal" />
        <text x="0" y="50">AXIS-ONLY</text></svg>
      <figcaption>Trend over time.</figcaption>
    </figure><div style="min-height:340px" aria-hidden="true"></div></div>
    <table><tr><th>Metric</th><th>Value</th></tr><tr><td>Samples</td><td>2</td></tr></table>
    <table id="wide-table"><tr><td style="white-space:nowrap">${'wide '.repeat(50)}</td></tr></table>
    <pre>  line one\n    line two</pre>
    <img id="owned-image" src="/api${path}/resources/${hash}" alt="Screenshot">
    <img id="blocked-image" src="${vista.origin}/vista-reply-network-canary.png" onerror="document.querySelector('#reply-prose').textContent = 'handler ran'">
    <meta http-equiv="refresh" content="0;url=${vista.origin}/vista-reply-network-canary.html">
    <script>document.querySelector('#reply-prose').textContent = 'script ran'</script>
    <p><a href="${sourceURL}">Read source</a> · <a href="/api${path}/resources/${hash}">Open attachment</a></p>`,
  ]
  const release = vista.pauseModelReplies(true)
  try {
    await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify(chunks))
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    const live = page.frameLocator('article.main-output .message-html-frame')
    await expect(live.locator('#reply-prose')).toHaveText('Visible already')
    await expect(live.locator('p strong')).toHaveCount(0)
    expect(vista.modelRequests.at(-1)?.messages?.find(m => m.role === 'system')?.content).toContain('<!--vista:html-->')
    await vista.api('/agent-settings', { method: 'PUT', body: JSON.stringify({ htmlReplies: false }) })
  } finally { release() }

  const selector = 'article.assistant:not(.main-output) .message-html-frame'
  const iframe = await scrollToConversationEntry(page, selector, Infinity)
  const frame = page.frameLocator(selector)
  const reply = page.locator('article.assistant:not(.main-output)').filter({ has: page.locator('.message-html') })
  const prose = frame.locator('#reply-prose')
  await expect(prose).toHaveText('Visible already and complete.')
  await expect(frame.getByRole('img', { name: 'Diagram' })).toBeVisible()
  await expect(reply.getByRole('button', { name: 'Run interaction' })).toHaveCount(0)
  await expect.poll(() => frame.locator('#owned-image').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
  await expect(frame.locator('#blocked-image')).toHaveJSProperty('complete', true)
  await expect(frame.locator('#blocked-image')).toHaveJSProperty('naturalWidth', 0)
  expect(forbidden).toEqual([])
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
  expect(await iframe.evaluate(node => (node as HTMLIFrameElement).contentDocument)).toBeNull()
  await expect(page.locator('#reply-prose')).toHaveCount(0)
  await expect(page.locator('article.user iframe')).toHaveCount(0)
  await expect.poll(async () => ((await vista.api(path + '/messages')) as Message[]).find(m => m.role === 'assistant')?.content).toBe(chunks.join(''))

  await expect(prose).toHaveCSS('color', 'rgb(255, 255, 255)')
  await page.evaluate(() => dispatchEvent(new StorageEvent('storage', { key: 'vista-appearance', newValue: 'light' })))
  await expect(prose).toHaveCSS('color', 'rgb(0, 0, 0)')
  const grid = frame.locator('.reply-grid')
  const columns = () => grid.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length)
  const fitsContent = async () => {
    const assigned = await iframe.evaluate(node => node.clientHeight)
    const actual = await frame.locator('main').evaluate(node => ({ content: Math.ceil(node.getBoundingClientRect().height), scroll: document.scrollingElement!.scrollHeight }))
    return { fits: assigned > 400 && Math.abs(assigned - actual.content) <= 1 && actual.scroll <= assigned + 1, assigned, actual }
  }
  const viewport = page.viewportSize()!
  await expect.poll(columns).toBe(viewport.width >= 700 ? 2 : 1)
  await expect.poll(fitsContent).toMatchObject({ fits: true })
  const overflow = await frame.locator('#wide-table').evaluate(node => ({ insideTable: node.scrollWidth > node.clientWidth, wholeDocument: document.documentElement.scrollWidth > document.documentElement.clientWidth }))
  expect(overflow).toEqual({ insideTable: true, wholeDocument: false })
  if (viewport.width >= 700) {
    await page.setViewportSize({ width: 564, height: viewport.height })
    await expect.poll(columns).toBe(1)
    await expect.poll(fitsContent).toMatchObject({ fits: true })
    await page.setViewportSize(viewport)
    await expect.poll(columns).toBe(2)
    await expect.poll(fitsContent).toMatchObject({ fits: true })
  }

  await expect(reply.locator('.message-html-tools a')).toHaveCount(0)
  const source = frame.getByRole('link', { name: 'Read source' })
  await expect(source).not.toHaveAttribute('href', /./)
  const [popup] = await Promise.all([page.waitForEvent('popup'), source.press('Enter')])
  await expect(popup).toHaveURL(sourceURL)
  expect(await popup.evaluate(() => ({ opener: !!window.opener, referrer: document.referrer }))).toEqual({ opener: false, referrer: '' })
  await popup.close()
  const attachment = frame.getByRole('link', { name: 'Open attachment' })
  if (!hasTouch) for (const gesture of [{ button: 'middle' as const }, { modifiers: ['Control' as const] }]) {
    const [separate] = await Promise.all([page.waitForEvent('popup'), attachment.click(gesture)])
    await expect(separate).toHaveURL(`${vista.origin}/api${path}/resources/${hash}`)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await separate.close()
  }
  await expect(prose).toHaveText('Visible already and complete.')
  // WebKit can deny the forwarded popup even after a real click. The fallback
  // is a user-clicked host link, not a navigation of the reply document.
  await page.evaluate(() => { window.open = () => null })
  await source.press('Enter')
  const fallback = reply.locator('.message-html-tools').getByRole('link', { name: 'Read source' })
  await expect(fallback).toHaveAttribute('href', sourceURL)
  const [fallbackPopup] = await Promise.all([page.waitForEvent('popup'), fallback.click()])
  await expect(fallbackPopup).toHaveURL(sourceURL)
  await fallbackPopup.close()
  await expect(fallback).toHaveCount(0)
  await expect(prose).toHaveText('Visible already and complete.')
  await attachment.click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(prose).toHaveText('Visible already and complete.')

  await expect(reply.getByRole('button', { name: 'Read as text', exact: true })).toHaveCount(0)
  await reply.getByRole('button', { name: 'Copy reply', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('Visible already and complete.')
  const transcript = await page.evaluate(() => navigator.clipboard.readText())
  expect(transcript).not.toContain('AXIS-ONLY')
  expect(transcript).toContain('Trend over time.')
  expect(transcript).toContain('Metric\tValue\nSamples\t2')
  expect(transcript).toContain('  line one\n    line two')

  // Select part of the rendered reply without replacing the frame with text.
  const excerpt = prose.locator('strong')
  if (hasTouch) await excerpt.tap()
  else await excerpt.click()
  await expect(iframe).toBeFocused()
  await excerpt.evaluate(node => window.getSelection()?.selectAllChildren(node))
  const quote = page.getByRole('button', { name: 'Quote selection', exact: true })
  await expect(quote).toBeVisible()
  if (hasTouch) await quote.tap()
  else await quote.click()
  await expect(page.locator('.sender-quote p')).toHaveText('and complete.')
  await expect(page.locator('.sender-card textarea')).toBeFocused()
  await expect.poll(() => prose.evaluate(() => window.getSelection()?.rangeCount)).toBe(0)
  await expect(prose).toHaveText('Visible already and complete.')
  await page.getByRole('button', { name: 'Remove quote 1', exact: true }).click()
  await page.reload()
  await scrollToConversationEntry(page, selector, Infinity)
  await expect(frame.locator('p strong')).toHaveText('and complete.')
  await page.locator('.sender-card textarea').fill('Plain reply after switching off')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('article.assistant:not(.main-output) .markdown').filter({ hasText: 'Mock reply: Plain reply after switching off' })).toBeVisible()
  // Preserve the existing cache baseline; Vista appends a newer trusted
  // snapshot on the first admitted input after an instruction change.
  const policy = vista.modelRequests.at(-1)?.messages?.filter(m => m.role === 'system')
  expect(policy?.[0]?.content).toContain('<!--vista:html-->')
  const effective = policy?.at(-1)?.content
  expect(effective).toMatch(/^Current instruction snapshot\./)
  expect(effective).toContain('Use Markdown for your final user-facing reply')
  expect(effective).not.toContain('<!--vista:html-->')
})

for (const mode of ['static', 'interactive'] as const) {
  test(`desktop ${mode} HTML uses a hosted frame even without srcdoc`, async ({ page, context, vista }) => {
    await page.addInitScript(mode => {
      // Wails can supply its runtime flags only after the initial document.
      if (mode === 'interactive') Object.assign(window, { _wails: { environment: { OS: 'linux' } } })
      Reflect.deleteProperty(HTMLIFrameElement.prototype, 'srcdoc')
    }, mode)
    const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
    const path = `/sessions/${id}`
    const { hash } = await vista.api(`${path}/resources?name=fixture.png`, {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png,
    })
    const unexpected: string[] = []
    await context.route('**/vista-hosted-reply-unused-image', route => {
      unexpected.push(route.request().url())
      return route.abort()
    })
    await page.goto(vista.origin + path)
    const html = `<!--vista:${mode === 'static' ? 'html' : 'html-interactive'}-->
      <p id="count">Initial value</p><button id="advance">Advance</button>
      <img id="owned-image" src="/api${path}/resources/${hash}">
      <img id="blocked-image" src="${vista.origin}/vista-hosted-reply-unused-image">
      <script>document.querySelector('#advance').addEventListener('click', () => {
        document.querySelector('#count').textContent = 'Advanced value';
      });</script>`
    await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify([html]))
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    const reply = 'article.assistant:not(.main-output)'
    if (mode === 'static') {
      await expect(page.locator(`${reply} .message-html-text`)).toContainText('Initial value')
      await page.evaluate(() => {
        Object.assign(window, { _wails: { environment: { OS: 'linux' } } })
        window.dispatchEvent(new Event('wails:runtime-config-ready'))
      })
    }
    const iframe = await scrollToConversationEntry(page, `${reply} .message-html-frame`, Infinity)
    await expect(iframe).toHaveAttribute('src', `${vista.origin}/assets/html-reply/${mode}?resources=${encodeURIComponent('/api' + path + '/resources/')}`)
    await expect(iframe).not.toHaveAttribute('srcdoc', /./)
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
    expect(await iframe.evaluate((element: HTMLIFrameElement) => element.contentDocument)).toBeNull()
    const frame = iframe.contentFrame()
    await expect(frame.locator('#count')).toHaveText('Initial value')
    await expect(frame.locator('#owned-image')).toHaveJSProperty('naturalWidth', 1)
    await expect(frame.locator('#blocked-image')).toHaveJSProperty('complete', true)
    await expect(frame.locator('#blocked-image')).toHaveJSProperty('naturalWidth', 0)
    expect(unexpected).toEqual([])
    await frame.getByRole('button', { name: 'Advance' }).click()
    const value = mode === 'static' ? 'Initial value' : 'Advanced value'
    const text = frame.locator('#count')
    await expect(text).toHaveText(value)
    await text.click()
    await expect(iframe).toBeFocused()
    await text.evaluate(node => window.getSelection()?.selectAllChildren(node))
    await page.getByRole('button', { name: 'Quote selection', exact: true }).click()
    await expect(page.locator('.sender-quote p')).toHaveText(value)
  })
}

test('a reply stays readable if the hosted desktop viewer fails to load', async ({ page, vista }) => {
  await page.addInitScript(() => { Object.assign(window, { _wails: { environment: { OS: 'linux' } } }) })
  await page.route('**/assets/html-reply/**', route => route.fulfill({ status: 404, body: 'Preview is unavailable' }))
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(`${vista.origin}/sessions/${id}`)
  await page.locator('.sender-card textarea').fill('Fixture HTML reply:' + JSON.stringify([
    '<!--vista:html-interactive--><p>Readable without the frame.</p>',
    '<script>document.querySelector("p").textContent = "Not run"</script>',
  ]))
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const reply = page.locator('article.assistant:not(.main-output)')
  await expect(reply.locator('.message-html-text')).toHaveText('Readable without the frame.')
  await expect(reply.locator('iframe')).toHaveCount(0)
})
