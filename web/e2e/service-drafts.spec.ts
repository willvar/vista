import { test, expect } from './fixtures'
import { scrollToMessage } from './conversation-scroll'

const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQDmj8DwADogH8oe96jAAAAABJRU5ErkJggg==','base64')

test.use({ imageModel: true })

test('IME preedit stays in the editor until committed', { tag: '@desktop-only' }, async ({ page, context, vista }) => {
  const writes: string[] = []
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/drafts/home') writes.push(request.postDataJSON().text)
  })
  await page.goto(vista.origin)
  const input = page.locator('.sender-card textarea')
  await expect(input).toBeFocused()
  await page.clock.install()
  const ime = await context.newCDPSession(page)
  const compose = (text: string) => ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  try {
    for (const text of ['c', 'ce', 'ce shi']) {
      await compose(text)
      await expect(input).toHaveValue(text)
    }
    await page.clock.fastForward(1000) // Longer than the draft autosave debounce.
    expect(await page.evaluate(() => sessionStorage.getItem('vista-pending-draft:home'))).toBeNull()
    expect(await vista.api('/drafts/home')).toMatchObject({ revision: 0, text: '' })
    await compose('') // Cancel, rather than commit the phonetic spelling.
    await expect(input).toHaveValue('')
    await compose('ce shi wen ben')
    await ime.send('Input.insertText', { text: '测试文本' })
    await expect(input).toHaveValue('测试文本')
    await page.clock.fastForward(1000)
    await expect.poll(() => vista.api('/drafts/home')).toMatchObject({ revision: 1, text: '测试文本' })
    expect(writes).toEqual(['测试文本'])
    expect(await vista.api('/sessions')).toEqual([])
    await page.reload()
    await expect(input).toHaveValue('测试文本')
  } finally { await ime.detach() }
})

for (const commit of [false, true]) {
  test(`an incoming draft waits for IME ${commit ? 'commit and reports the conflict' : 'cancellation'}`, { tag: '@desktop-only' }, async ({ page, context, vista }) => {
    const path = '/drafts/home'
    const saved = await vista.api(path, { method: 'PUT', body: JSON.stringify({ revision: 0, text: 'Original', images: [] }) })
    await page.goto(vista.origin)
    const input = page.locator('.sender-card textarea')
    await expect(input).toHaveValue('Original')
    await input.focus()
    await input.press('End')
    let reading!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { reading = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/drafts/home', async route => {
      if (route.request().method() !== 'GET') return route.continue()
      const response = await route.fetch()
      if ((await response.json()).text === 'Other tab') { reading(); await held }
      await route.fulfill({ response })
    })
    const ime = await context.newCDPSession(page)
    try {
      await vista.api(path, { method: 'PUT', body: JSON.stringify({ revision: saved.revision, text: 'Other tab', images: [] }) })
      await started
      await ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
      const delivered = page.waitForResponse(r => r.url().endsWith('/api/drafts/home') && r.request().method() === 'GET')
      release()
      await (await delivered).finished()
      await expect(input).toHaveValue('Originalzhong')
      if (commit) {
        await ime.send('Input.insertText', { text: '中' })
        await expect(input).toHaveValue('Original中')
        await expect(page.locator('.draft-sync-notice')).toContainText('Another tab changed the saved draft')
      } else {
        await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
        await expect(input).toHaveValue('Other tab')
        await expect(page.locator('.draft-sync-notice')).toHaveCount(0)
      }
      expect(await vista.api(path)).toMatchObject({ text: 'Other tab', revision: saved.revision + 1 })
    } finally { release(); await ime.detach() }
  })
}

test('typing in the middle of a session draft keeps its caret', { tag: '@responsive' }, async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const key = `/drafts/${session.id}`
  await vista.api(key, { method: 'PUT', body: JSON.stringify({ revision: 0, text: '左右', images: [],
    quote: { items: [{ id: 1, role: 'user', text: 'Excerpt', hint: { side: 'before', text: 'Context' } }], nextId: 2 } }) })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const input = page.locator('.sender-card textarea')
  await expect(input).toHaveValue('左右')
  await expect(page.locator('.sender-quote')).toHaveCount(1)
  await input.focus()
  await input.press('End')
  await input.press('ArrowLeft')
  await page.keyboard.insertText('中')
  await expect.poll(() => input.evaluate((e: HTMLTextAreaElement) => [e.selectionStart, e.selectionEnd])).toEqual([2, 2])
  await expect.poll(() => vista.api(key)).toMatchObject({ text: '左中右' })
  await page.keyboard.insertText('文')
  await expect(input).toHaveValue('左中文右')
  await expect.poll(() => vista.api(key)).toMatchObject({ text: '左中文右' })
})

async function androidShare(page: import('@playwright/test').Page, id: string, text: string, files: number) {
  await page.evaluate(share => {
    const channel = new MessageChannel()
    const host = window as Window & { _vistaAndroidApp?: boolean }
    host._vistaAndroidApp = true
    channel.port1.onmessage = ({ data }) => {
      if (data === `share-done:${share.id}`) document.documentElement.dataset.testShareDone = share.id
    }
    window.postMessage('vista:android-host-state', location.origin, [channel.port2])
    channel.port1.postMessage(JSON.stringify({ type: 'share', ...share }))
  }, { id, text, files })
}

test('Android share waits for the saved draft and appends the original without sending', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const share = '11111111-1111-4111-8111-111111111111'
  await vista.api('/drafts/home', { method: 'PUT', body: JSON.stringify({ revision: 0, text: 'Keep this', images: [] }) })
  await page.route(`**/__vista_android_share/${share}/0`, route => route.fulfill({
    body: original, contentType: 'application/octet-stream',
    headers: { 'X-Vista-Filename': 'shared.png', 'X-Vista-Media-Type': 'image/png', 'X-Vista-File-Size': String(original.length) },
  }))
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/drafts/home', async route => {
    if (route.request().method() === 'GET') await held
    await route.continue()
  })
  try {
    await page.goto(vista.origin)
    await expect(page.locator('.app-shell')).toBeVisible()
    await androidShare(page, share, 'https://example.test/notes', 1)
  } finally { release() }
  await expect(page.locator('html')).toHaveAttribute('data-test-share-done', share)
  await expect.poll(() => vista.api('/drafts/home')).toMatchObject({
    text: 'Keep this\n\nhttps://example.test/notes', images: [{ name: 'shared.png', bytes: original.length }],
  })
  const draft = await vista.api('/drafts/home')
  const bytes = await page.request.get(`${vista.origin}/api/drafts/home/images/${draft.images[0].hash}`)
  expect(await bytes.body()).toEqual(original)
  expect(await vista.api('/sessions')).toEqual([])
})

test('Android share lets the user choose the current draft or home without overwriting either', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Open conversation' }) })
  const key = `/drafts/${session.id}`
  const saved = { revision: 0, text: 'Session notes', images: [] }
  await vista.api(key, { method: 'PUT', body: JSON.stringify(saved) })
  await vista.api('/drafts/home', { method: 'PUT', body: JSON.stringify({ ...saved, text: 'Home notes' }) })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  await expect(page.locator('.sender-card textarea')).toHaveValue('Session notes')
  await androidShare(page, '11111111-1111-4111-8111-111111111112', 'Shared text', 0)
  const choice = page.getByRole('dialog', { name: 'Add shared content' })
  await expect(choice).toBeVisible()
  expect((await vista.api(key)).text).toBe('Session notes')
  await choice.getByRole('button', { name: 'Add to current draft' }).tap()
  await expect(page.locator('.sender-card textarea')).toHaveValue('Session notes\n\nShared text')
  await androidShare(page, '11111111-1111-4111-8111-111111111113', 'Another share', 0)
  await choice.getByRole('button', { name: 'Start a new conversation' }).tap()
  await expect(page.locator('.sender-card textarea')).toHaveValue('Home notes\n\nAnother share')
  await expect.poll(() => vista.api(key)).toMatchObject({ text: 'Session notes\n\nShared text' })
  expect((await vista.api('/sessions'))).toHaveLength(1)
})

test('Android share preserves long escaped text and surrounding whitespace in the saved draft', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const id = crypto.randomUUID()
  const text = '\n  \t' + 'A "quoted" line 界\\\n'.repeat(4096) + '  \t\n'
  await page.goto(vista.origin)
  await expect(page.locator('.sender-card textarea')).toBeVisible()
  await androidShare(page, id, text, 0)
  await expect(page.locator('html')).toHaveAttribute('data-test-share-done', id)
  await expect(page.locator('.sender-card textarea')).toHaveValue(text)
  await expect.poll(async () => (await vista.api('/drafts/home')).text === text).toBe(true)
  expect(await vista.api('/sessions')).toEqual([])
})

test('Android share ignores foreign ports and invalid text before accepting the next message', { tag: '@mobile-only' }, async ({ page, vista }) => {
  await page.goto(vista.origin)
  await expect(page.locator('.sender-card textarea')).toBeVisible()
  await page.evaluate(() => {
    const host = window as Window & { _vistaAndroidApp?: boolean }
    host._vistaAndroidApp = true
    const data = 'vista:android-host-state', channel = new MessageChannel()
    window.dispatchEvent(new MessageEvent('message', { data, ports: [channel.port2] }))
    window.dispatchEvent(new MessageEvent('message', { data, source: window, origin: 'https://other.test', ports: [new MessageChannel().port2] }))
    for (const text of ['bad\0', 'a'.repeat(1048577), 'Valid']) {
      channel.port1.postMessage(JSON.stringify({ type: 'share', id: crypto.randomUUID(), text, files: 0 }))
    }
  })
  await expect.poll(async () => (await vista.api('/drafts/home')).text).toBe('Valid')
})

test('Android share rejects invalid and mismatched sizes without partially appending a draft', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const id = crypto.randomUUID(), sizes = ['invalid', String(original.length - 1), String(original.length + 1), '-1']
  await page.route(`**/__vista_android_share/${id}/0`, route => route.fulfill({
    body: original, headers: { 'X-Vista-Filename': 'notes.png', 'X-Vista-File-Size': sizes.shift()! },
  }))
  await vista.api('/drafts/home', { method: 'PUT', body: JSON.stringify({ revision: 0, text: 'Keep', images: [] }) })
  await page.goto(vista.origin)
  await expect(page.locator('.sender-card textarea')).toHaveValue('Keep')
  await androidShare(page, id, 'Append', 1)
  const choice = page.getByRole('dialog', { name: 'Add shared content' })
  for (let i = 0; i < 3; i++) {
    await expect(choice.getByRole('alert')).toContainText('Could not add')
    expect(await vista.api('/drafts/home')).toMatchObject({ revision: 1, text: 'Keep', images: [] })
    await choice.getByRole('button', { name: 'Start a new conversation' }).tap()
  }
  await expect(page.locator('html')).toHaveAttribute('data-test-share-done', id)
  await expect.poll(() => vista.api('/drafts/home')).toMatchObject({ text: 'Keep\n\nAppend', images: [{ bytes: original.length }] })
})

test('Android share bounds unknown streams but accepts a declared file above 50 MiB', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const id = crypto.randomUUID(), bytes = 50 * 1048576 + 1
  const uploads: number[] = []
  await page.route('**/api/drafts/home/uploads', route => {
    uploads.push(route.request().postDataJSON().bytes)
    return route.fulfill({ status: 507, body: 'storage full' })
  })
  await page.goto(vista.origin)
  await expect(page.locator('.sender-card textarea')).toBeVisible()
  await page.evaluate(({ id, bytes }) => {
    const fetch = window.fetch, chunk = new Uint8Array(1048576)
    let attempt = 0
    window.fetch = async (input, init) => {
      if (input !== `/__vista_android_share/${id}/0`) return fetch(input, init)
      const unknown = attempt++ === 0
      let left = bytes
      const body = new ReadableStream({
        pull(controller) {
          if (left <= 0) { if (!unknown) controller.close(); return }
          controller.enqueue(chunk.subarray(0, Math.min(left, chunk.length)))
          left -= chunk.length
        },
        cancel() { document.documentElement.dataset.streamCancelled = 'yes' },
      })
      return new Response(body, { headers: { 'X-Vista-Filename': 'large.bin', 'X-Vista-File-Size': unknown ? '-1' : String(bytes) } })
    }
  }, { id, bytes })
  await androidShare(page, id, '', 1)
  await expect(page.locator('html')).toHaveAttribute('data-stream-cancelled', 'yes')
  expect(uploads).toEqual([])
  await page.getByRole('dialog').getByRole('button', { name: 'Start a new conversation' }).tap()
  await expect(page.locator('html')).toHaveAttribute('data-test-share-done', id)
  await expect(page.locator('.upload-status')).toContainText('Not enough storage')
  expect(uploads).toEqual([bytes])
})

test('home draft and its original survive another tab and send without creating an early session', { tag:'@responsive' }, async ({ page, context, vista }) => {
  await page.goto(vista.origin)
  const sender=page.locator('.sender-card textarea')
  let started!: () => void
  let release!: () => void
  const writing = new Promise<void>(resolve => { started = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/drafts/home', async route => {
    if (route.request().method() === 'PUT') { started(); await held }
    await route.continue()
  })
  const feedback = page.getByText(/^(Loading draft…|Draft not saved|Saving draft…|Draft saved)$/)
  try {
    await sender.fill('Keep this before sending')
    await expect(feedback).toHaveCount(0)
    await writing
    await expect(feedback).toHaveCount(0)
  } finally { release() }
  await expect.poll(async () => (await vista.api('/drafts/home')).text).toBe('Keep this before sending')
  await expect(feedback).toHaveCount(0)
  await expect(page.locator('.draft-sync-notice')).toHaveCount(0)
  await page.locator('.sender-card input[type=file]').setInputFiles({name:'fixture.png', mimeType:'image/png', buffer:original})
  await expect.poll(async () => (await vista.api('/drafts/home')).images.length).toBe(1)
  expect(await vista.api('/sessions')).toEqual([])
  const tab=await context.newPage()
  await tab.goto(vista.origin)
  await expect(tab.locator('.sender-card textarea')).toHaveValue('Keep this before sending')
  await expect(tab.locator('.sender-attachment img')).toHaveCount(1)
  await expect.poll(() => tab.locator('.sender-attachment img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
  await tab.locator('.composer-send').click()
  await expect(tab.locator('article.user')).toContainText('Keep this before sending')
  await expect(tab.locator('article.assistant')).toContainText('Mock reply: Hi')
  const saved=await vista.api('/drafts/home')
  expect(saved.text).toBe('')
  expect(saved.images).toEqual([])
  const [session]=await vista.api('/sessions')
  const [message]=await vista.api(`/sessions/${session.id}/messages`)
  const image=await tab.request.get(`${vista.origin}/api/sessions/${session.id}/messages/${message.id}/images/0`)
  expect(image.status()).toBe(200)
  expect(await image.body()).toEqual(original)
  await expect(sender).toHaveValue('')
})


test('a browser draft migrates only into an empty server draft', async ({ page, context, vista }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('draft-fixture-seeded')) {
      localStorage.setItem('vista-home-draft','Legacy home draft')
      sessionStorage.setItem('draft-fixture-seeded','yes')
    }
  })
  await page.goto(vista.origin)
  await expect.poll(async () => (await vista.api('/drafts/home')).text).toBe('Legacy home draft')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('vista-home-draft'))).toBeNull()
  await page.evaluate(() => localStorage.setItem('vista-home-draft','Do not overwrite the server'))
  const tab=await context.newPage()
  await tab.goto(vista.origin)
  await expect(tab.locator('.sender-card textarea')).toHaveValue('Legacy home draft')
  expect((await vista.api('/drafts/home')).text).toBe('Legacy home draft')
})

for (const concurrent of [false, true]) {
  test(`reload preserves unacknowledged draft text ${concurrent ? 'without overwriting another tab' : 'and resumes saving it'}`, async ({ page, vista }) => {
    const patch = '**/api/drafts/home'
    await page.route(patch, route => route.request().method() === 'PUT' ? route.fulfill({ status: 503 }) : route.continue())
    await page.goto(vista.origin)
    const textarea = page.locator('.sender-card textarea')
    const input = 'Only this tab has my unacknowledged text'
    const rejected = page.waitForResponse(response => response.url().endsWith('/api/drafts/home') && response.status() === 503)
    await textarea.fill(input)
    await rejected
    await expect(page.getByText('Could not save the draft. Your changes are still in this tab.')).toBeVisible()
    expect((await vista.api('/drafts/home')).revision).toBe(0)
    await page.unroute(patch)
    if (concurrent) await vista.api('/drafts/home', { method: 'PUT', body: JSON.stringify({ revision: 0, text: 'Newer saved version', images: [] }) })
    await page.reload()
    await expect(textarea).toHaveValue(input)
    if (concurrent) {
      await expect(page.getByText('Another tab changed the saved draft. Your edits are still here.')).toBeVisible()
      expect(await vista.api('/drafts/home')).toMatchObject({ revision: 1, text: 'Newer saved version' })
    } else {
      await expect.poll(() => vista.api('/drafts/home')).toMatchObject({ revision: 1, text: input })
      await expect(page.locator('.draft-sync-notice')).toHaveCount(0)
    }
    expect(await vista.api('/sessions')).toEqual([])
  })
}

test('draft retry reads a saved draft after a load failure and saves only after an edit', async ({ page, vista }) => {
  const path = '/drafts/home'
  const route = '**/api' + path
  const initial = 'An existing server draft'
  await vista.api(path, { method: 'PUT', body: JSON.stringify({ revision: 0, text: initial, images: [] }) })
  await page.route(route, request => request.fulfill({ status: 503 }))
  await page.goto(vista.origin)
  const composer = page.locator('.sender-card')
  const retry = composer.getByRole('button', { name: 'Retry', exact: true })
  await expect(composer.getByText('Could not load the saved draft.')).toBeVisible()
  await page.unroute(route)
  await retry.click()
  await expect(composer.locator('textarea')).toHaveValue(initial)
  await expect(retry).toHaveCount(0)
  expect(await vista.api(path)).toMatchObject({ revision: 1, text: initial })

  await page.route(route, request => request.request().method() === 'PUT' ? request.fulfill({ status: 503 }) : request.continue())
  await composer.locator('textarea').fill('Still in this tab')
  await expect(composer.getByText('Could not save the draft. Your changes are still in this tab.')).toBeVisible()
  expect(await vista.api(path)).toMatchObject({ revision: 1, text: initial })
  await page.unroute(route)
  await retry.click()
  await expect.poll(() => vista.api(path)).toMatchObject({ revision: 2, text: 'Still in this tab' })
  await expect(retry).toHaveCount(0)
})

for (const reading of [true, false]) {
  test(reading ? 'sidebar return does not wait for an old draft read' : 'sidebar return keeps text while its save is pending', { tag: '@responsive' }, async ({ page, vista }) => {
    const a = await vista.api('/sessions', { method: 'POST', body: '{}' })
    const b = await vista.api('/sessions', { method: 'POST', body: '{}' })
    const path = `/drafts/${a.id}`
    const before = 'Previously loaded text'
    const after = 'The latest text draft'
    const put = (revision: number, text: string) => vista.api(path, { method: 'PUT', body: JSON.stringify({ revision, text, images: [] }) })
    await put(0, before)
    const subscribed = page.waitForResponse(response => response.ok() && response.url().endsWith('/api/events/subscriptions')
      && response.request().postDataJSON()?.topics?.includes('drafts'))
    await page.goto(`${vista.origin}/sessions/${a.id}`)
    const input = page.locator('.sender-card textarea')
    await expect(input).toHaveValue(before)
    await subscribed

    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const hold = new Promise<void>(resolve => { release = resolve })
    let held = false
    await page.route(`**/api${path}`, async route => {
      if (!held && route.request().method() === (reading ? 'GET' : 'PUT')) {
        held = true
        entered()
        await hold
      }
      await route.continue().catch(() => { /* The previous view may have canceled its read. */ })
    })
    async function switchTo(id: string) {
      const drawer = page.locator('.mobile-sessions-trigger')
      if (await drawer.isVisible()) await drawer.click()
      await page.locator(`.session-card[data-session-id="${id}"]`).click()
      await expect(page).toHaveURL(`${vista.origin}/sessions/${id}`)
    }
    try {
      if (reading) await put(1, after)
      else await input.fill(after)
      await started
      await switchTo(b.id)
      await expect(input).toHaveValue('')
      await switchTo(a.id)
      await expect(input).toHaveValue(after, { timeout: 5_000 })
    } finally { release() }
    await expect.poll(() => vista.api(path)).toMatchObject({ revision: 2, text: after })
  })
}

test('Enter sends to the original session even when switching during draft save', async ({ page, vista }) => {
  const a = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const b = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = (id: string) => `/sessions/${id}`
  const seed = (id: string, text: string) => vista.api(`/drafts/${id}`, {
    method: 'PUT', body: JSON.stringify({ revision: 0, text, images: [] }),
  })
  await seed(a.id, 'Previous draft')
  await seed(b.id, 'Keep this in B')
  await page.goto(vista.origin + path(a.id))
  const input = page.locator('.sender-card textarea')
  await expect(input).toHaveValue('Previous draft')
  const send = page.locator('.composer-send')
  await expect(send).toBeEnabled()

  let releaseSave!: () => void, releaseRead!: () => void
  const holdSave = new Promise<void>(resolve => { releaseSave = resolve })
  const holdRead = new Promise<void>(resolve => { releaseRead = resolve })
  let returning = false
  const draftPath = `/api/drafts/${a.id}`
  await page.route(`**${draftPath}`, async route => {
    if (route.request().method() === 'PUT') await holdSave
    if (returning && route.request().method() === 'GET') await holdRead
    await route.continue()
  })
  const posts: unknown[] = []
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname
    if (request.method() === 'POST' && /^\/api\/sessions\/[^/]+\/messages$/.test(pathname)) {
      posts.push({ pathname, body: request.postDataJSON() })
    }
  })
  const text = 'Send this only to A'
  try {
    const saving = page.waitForRequest(request => request.method() === 'PUT' && request.url().endsWith(draftPath))
    await input.fill(text)
    await input.press('Enter')
    await saving
    await expect(send).toBeDisabled()
    await page.locator(`.session-card[data-session-id="${b.id}"]`).click()
    await expect(page).toHaveURL(vista.origin + path(b.id))
    await expect(input).toHaveValue('Keep this in B')
    expect(posts).toEqual([])

    const accepted = page.waitForResponse(response => response.request().method() === 'POST'
      && response.url().endsWith(`/api${path(a.id)}/messages`), { timeout: 8_000 })
    releaseSave()
    const response = await accepted
    expect(response.ok()).toBe(true)
    expect(await response.finished()).toBeNull()
    await expect(page.locator('.messages article')).toHaveCount(0)
    await expect(input).toHaveValue('Keep this in B')

    // Returning must not refill the accepted draft even before its next read.
    returning = true
    await page.locator(`.session-card[data-session-id="${a.id}"]`).click()
    await expect(page).toHaveURL(vista.origin + path(a.id))
    await expect(page.locator('.messages article.user .markdown')).toHaveText(text)
    await expect(page.locator('.messages article.assistant .markdown')).toHaveText('Mock reply: Hi')
    await expect(input).toHaveValue('')
    expect(posts).toMatchObject([{ pathname: `/api${path(a.id)}/messages`, body: { content: text, draft: { key: a.id, revision: 2 } } }])
    expect(await vista.api(`/drafts/${a.id}`)).toMatchObject({ text: '', revision: 3 })
  } finally { releaseSave(); releaseRead() }
})

for (const branching of [false, true]) {
  test(`long message: edit, withdraw and resend preserve normal files ${branching ? 'on new branches' : 'in place'}`, { tag: '@responsive' }, async ({ page, vista }) => {
    await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ branching }) })
    const source = await vista.api('/sessions', { method: 'POST', body: '{}' })
    const root = `/sessions/${source.id}`
    const ordinary = 'This is an ordinary uploaded file.'
    const ref = await vista.api(root + '/resources?attachment=1&name=message.txt', {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: ordinary,
    })
    const text = '   original\n' + 'café 界🙂 '.repeat(5200) + '\noriginal tail  '
    const revised = text + '\nreplacement end  \n'
    const { message } = await vista.api(root + '/messages', { method: 'POST', body: JSON.stringify({ content: text, images: [{ ...ref, referenceOnly: true }] }) })
    const idle = (path: string) => expect.poll(async () => (await vista.api(path + '/checkpoint')).session.executing).toBe(false)
    await idle(root)
    const uploads: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && /\/(transfers|images|resources)(\?|$)/.test(request.url())) uploads.push(request.url())
    })
    await page.goto(vista.origin + root)
    const user = page.locator('article.user'), input = page.locator('.sender-card textarea')
    await scrollToMessage(page, message.sequence)
    await expect(user.locator('.message-file')).toHaveCount(2)
    await user.hover()
    await user.getByRole('button', { name: 'Edit message', exact: true }).click()
    await expect(input).toHaveValue(text)
    await expect(page.locator('.sender-attachment')).toHaveCount(1)
    await input.fill(revised)
    await page.locator('.composer-send').click()
    await expect(page.locator('.sender-editing')).toHaveCount(0)
    if (branching) await expect(page).not.toHaveURL(vista.origin + root)
    const edited = new URL(page.url()).pathname
    await idle(edited)
    const [replacement] = await vista.api(edited + '/messages')
    expect(replacement.id).not.toBe(message.id)
    const draft = await vista.api(`${edited}/messages/${replacement.id}/draft`)
    expect(draft.message.content).toBe(revised)
    expect(draft.images).toEqual([{ ...ref, referenceOnly: true }])
    const files = await vista.api(`${edited}/messages/${replacement.id}/attachments`)
    expect(files).toHaveLength(2)
    expect(files[1]).toMatchObject({ messageText: true, bytes: Buffer.byteLength(revised) })
    await page.reload()
    await scrollToMessage(page, replacement.sequence)
    await user.hover()
    await user.getByRole('button', { name: 'Withdraw message', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Withdraw message' }).click()
    await expect(input).toHaveValue(revised)
    const withdrawn = new URL(page.url()).pathname
    if (branching) {
      expect(withdrawn).not.toBe(edited)
      const previousText = await page.request.get(`${vista.origin}/api${withdrawn}/resources/${files[1].hash}`)
      expect(previousText.status()).toBe(404)
      expect((await vista.api(`${root}/messages/${message.id}/draft`)).message.content).toBe(text)
    } else expect(withdrawn).toBe(root)
    expect(await vista.api(withdrawn + '/messages')).toEqual([])
    const key = `/drafts/${withdrawn.split('/').at(-1)}`
    await expect.poll(async () => (await vista.api(key)).images).toEqual(draft.images)
    expect((await vista.api(key)).text).toBe(revised)
    await page.reload()
    await expect(input).toHaveValue(revised)
    await expect(page.locator('.sender-attachment')).toHaveCount(1)
    await page.locator('.composer-send').click()
    await expect(input).toHaveValue('')
    const [resent] = await vista.api(withdrawn + '/messages')
    await scrollToMessage(page, resent.sequence)
    await expect(user.locator('.message-file')).toHaveCount(2)
    const sent = await vista.api(`${withdrawn}/messages/${resent.id}/draft`)
    expect(sent.message.content).toBe(revised)
    expect(sent.images).toEqual(draft.images)
    const download = await page.request.get(`${vista.origin}/api${withdrawn}/resources/${ref.hash}`)
    expect(await download.text()).toBe(ordinary)
    expect(uploads).toEqual([])
  })
}
