import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { scrollToConversationEntry, scrollToMessage } from './conversation-scroll'
import type { Message } from '@vista/client'

test.use({ imageModel: true })

test('iOS hands the original application resource to its native download handler', { tag: '@mobile-only' }, async ({ page, vista }) => {
  const { id } = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${id}`
  const file = await vista.api(path + '/resources?attachment=1&name=original.txt', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('Keep the original bytes'),
  })
  await page.addInitScript(() => {
    Object.assign(window, { _vistaIOSApp: true, webkit: { messageHandlers: { vistaDownloadOriginal: {
      postMessage(path: string) { document.documentElement.dataset.originalRequest = path },
    } } } })
  })
  const url = vista.origin + path + '?' + new URLSearchParams({ layer: `file-preview:resource/${file.hash}` })
  await page.goto(url)
  const preview = page.getByRole('dialog', { name: 'original.txt' })
  await expect(preview.locator('pre')).toHaveText('Keep the original bytes')
  await preview.getByRole('link', { name: 'Download original file' }).tap()
  await expect(page.locator('html')).toHaveAttribute('data-original-request', `/api${path}/resources/${file.hash}?download=1`)
  await expect(preview).toBeVisible()
  await expect(page).toHaveURL(url)
  await preview.getByRole('button', { name: 'Close', exact: true }).tap()
  await expect(preview).toHaveCount(0)
})

async function imageFiles(page: Page, count: number, mimeType: 'image/png' | 'image/jpeg' = 'image/png') {
  const images = await page.evaluate(({ count, mimeType }) => Array.from({ length: count }, (_, index) => {
    const canvas = document.createElement('canvas')
    canvas.width = index % 2 ? 320 : 480
    canvas.height = index % 2 ? 480 : 320
    const context = canvas.getContext('2d')!
    context.fillStyle = ['#567ace', '#31a98b', '#b978a8', '#cf9440'][index % 4]!
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = 'white'
    context.font = '48px sans-serif'
    context.fillText(`Image ${index + 1}`, 120, 175)
    return canvas.toDataURL(mimeType).split(',')[1]!
  }), { count, mimeType })
  const extension = mimeType === 'image/jpeg' ? 'jpg' : 'png'
  return images.map((data, index) => ({ name: `sample-${index + 1}.${extension}`, mimeType, buffer: Buffer.from(data, 'base64') }))
}

async function expectNoPageOverflow(page: Page) {
  const geometry = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight,
    pageWidth: document.documentElement.scrollWidth,
    pageHeight: document.documentElement.scrollHeight,
  }))
  expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.width + 2)
  expect(geometry.pageHeight).toBeLessThanOrEqual(geometry.height + 2)
}

async function recordPreviewOpening(page: Page) {
  await page.evaluate(() => {
    document.documentElement.removeAttribute('data-preview-open-motion')
    document.addEventListener('animationstart', event => {
      if (event.animationName !== 'ui-dialog-in' || !(event.target instanceof Element) ||
        !event.target.matches('.message-file-preview .ui-modal-container')) return
      document.documentElement.setAttribute('data-preview-open-motion', event.animationName)
    })
  })
}

async function recordPreviewExit(page: Page, bodySelector: string) {
  await page.evaluate(selector => {
    const container = document.querySelector('.message-file-preview .ui-modal-container[data-state="open"]')!
    document.documentElement.removeAttribute('data-preview-exit-title')
    container.addEventListener('animationstart', event => {
      if (event.target !== container || (event as AnimationEvent).animationName !== 'ui-dialog-out' || !container.querySelector(selector)) return
      document.documentElement.setAttribute('data-preview-exit-title', container.querySelector('.ui-modal-title')?.textContent?.trim() || '')
    })
  }, bodySelector)
}

async function expectOriginalRatio(page: Page, width: number, height: number, name: string) {
  const viewer = page.getByRole('dialog', { name, exact: true })
  await expect(viewer).toBeVisible()
  await expect(viewer.locator('a[target="_blank"]')).toHaveCount(0)
  const img = viewer.getByRole('img')
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(width)
  const box = (await img.boundingBox())!
  expect(Math.abs(box.width - box.height * width / height)).toBeLessThan(1)
  expect(box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  expect(box.height).toBeLessThanOrEqual(page.viewportSize()!.height)
  return viewer
}

test('file drops reach the active composer from outside the input', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const sender = page.locator('.sender-card')
  await expect(sender.locator('input[type=file]')).toBeEnabled()
  const [image] = await imageFiles(page, 1)
  const data = await page.evaluateHandle(({ name, base64 }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], name, { type: 'image/png' }))
    return transfer
  }, { name: image!.name, base64: image!.buffer.toString('base64') })
  const sidebar = page.locator('#sessions-panel')
  const messages = page.locator('.messages')
  await sidebar.dispatchEvent('dragenter', { dataTransfer: data })
  await expect(sender.locator('.sender-drop-hint')).toContainText('Drop files to attach')
  await messages.dispatchEvent('dragenter', { dataTransfer: data })
  await sidebar.dispatchEvent('dragleave', { dataTransfer: data })
  await expect(sender.locator('.sender-drop-hint')).toBeVisible()
  await messages.dispatchEvent('dragleave', { dataTransfer: data })
  await expect(sender.locator('.sender-drop-hint')).toHaveCount(0)
  await sidebar.dispatchEvent('drop', { dataTransfer: data })
  await expect(sender.locator('.sender-attachment')).toContainText(image!.name)
  await expect(sender.locator('.sender-attachment')).toHaveCount(1)
  await expect(page.locator('article.user')).toHaveCount(0)
  const documentFile = await page.evaluateHandle(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['document'], 'note.txt', { type: 'text/plain' }))
    return transfer
  })
  await messages.dispatchEvent('drop', { dataTransfer: documentFile })
  await expect(sender.locator('.sender-attachment')).toHaveCount(2)
  await expect(sender.locator('.sender-attachment').last()).toContainText('note.txt')
  await page.goto(`${vista.origin}/settings/general?session=${session.id}`)
  const dialog = page.getByRole('dialog').first()
  await expect(dialog).toBeVisible()
  // A new document needs its own DataTransfer handle.
  const backgroundDrop = await dialog.evaluate(el => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['file'], 'hidden.png', { type: 'image/png' }))
    return el.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
  })
  expect(backgroundDrop).toBe(true)
  await expect(sender.locator('.sender-drop-hint')).toHaveCount(0)
})

test('native desktop drops add path references without uploading files', async ({ page, vista }) => {
  await page.goto(vista.origin)
  const input = page.locator('.sender-card textarea')
  await expect(input).toBeEditable()
  await input.fill('Read these:')
  const files = ['/home/example/a report.txt', '/home/example/photo.png']
  await page.evaluate(paths => window.dispatchEvent(new CustomEvent('vista:paths-dropped', { detail: paths })), files)
  await expect(input).toHaveValue('Read these:')
  await expect(page.locator('.sender-attachment')).toHaveCount(2)
  await expect(page.locator('article.user')).toHaveCount(0)
  await expect.poll(() => vista.api('/drafts/home')).toMatchObject({ text: 'Read these:', paths: files, images: [] })
  await page.reload()
  await expect(page.locator('.sender-attachment')).toHaveCount(2)
})

test.describe('text-only attachment delivery', () => {
  test.use({ imageModel: false })
  test('sends old image drafts as references too', async ({ page, vista }) => {
    const [png] = await imageFiles(page, 1)
    const draft = await vista.api('/drafts/home')
    const saved = await vista.api(`/drafts/home/images?name=older.png&revision=${draft.revision}`, {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png!.buffer,
    })
    expect(saved.images[0].referenceOnly).toBeUndefined()
    await page.reload()
    await expect(page.locator('.sender-attachment')).toHaveCount(1)
    await page.locator('.sender-card').getByRole('button', { name: 'Send', exact: true }).click()
    await expect.poll(() => vista.modelRequests[0]?.messages?.find(message => message.role === 'user')?.content).toEqual(expect.stringContaining('older.png'))
  })

  test('uploads PDF and PNG as references without inline media', async ({ page, vista }) => {
    const [png] = await imageFiles(page, 1)
    const sender = page.locator('.sender-card')
    await sender.locator('input[type=file]').setInputFiles([
      { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n') }, png!,
    ])
    await expect(sender.locator('.sender-attachment')).toHaveCount(2)
    await sender.getByRole('button', { name: 'Send', exact: true }).click()
    await expect.poll(() => vista.modelRequests.length).toBeGreaterThan(0)
    const input = vista.modelRequests[0]!.messages!.find(message => message.role === 'user')!
    expect(input.content).toEqual(expect.stringContaining('notes.pdf'))
    expect(input.content).toEqual(expect.stringContaining(png!.name))
    expect(JSON.stringify(input)).not.toContain('data:image/')
  })
})

test('uploaded files and published reply files share one card without changing external links', async ({ page, vista, hasTouch }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${session.id}`
  const supplied = await vista.api(path + '/resources?attachment=1&name=notes.pdf', {
    method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: Buffer.from('%PDF-1.7\n'),
  })
  const output = await vista.api(path + '/resources?attachment=1&name=source.txt', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('original'),
  })
  await vista.api(path + '/messages', { method: 'POST',
    body: JSON.stringify({ content: `Display retained file /api${path}/resources/${output.hash}`, images: [supplied] }) })
  await page.goto(vista.origin + path)
  const published = page.locator('article.assistant .message-file').filter({ hasText: 'report.txt' })
  await expect(published).toBeVisible()
  await expect(published).toHaveAttribute('data-file-kind', 'document')
  await expect(published.locator('.message-file-detail')).toHaveText('TXT')
  await expect(published).toHaveAttribute('download', '')
  const external = page.getByRole('link', { name: 'External documentation' })
  await expect(external).toHaveAttribute('href', 'https://example.test/reference.pdf')
  await expect(external).toHaveAttribute('target', '_blank')
  await expect(external).not.toHaveClass(/message-file/)
  expect(await published.evaluate(node => getComputedStyle(node).display)).toBe('inline-grid')
  expect(await published.locator('.message-file-icon').evaluate(node => getComputedStyle(node, '::before').maskImage)).toMatch(/^url\(/)
  const initialURL = page.url()
  const viewport = page.viewportSize()!
  const narrow = viewport.width <= 830
  const html = page.locator('html')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await recordPreviewOpening(page)
  await published.click()
  const preview = page.getByRole('dialog', { name: 'source.txt' })
  await expect(preview.locator('pre')).toHaveText('original')
  if (narrow) {
    expect(await preview.boundingBox()).toEqual({ x: 0, y: 0, width: viewport.width, height: viewport.height })
    await expect(preview).toHaveCSS('animation-name', 'none')
    await expect(page.locator('.ui-modal-page-mask')).toBeHidden()
    await expect(html).not.toHaveAttribute('data-preview-open-motion')
  } else await expect(html).toHaveAttribute('data-preview-open-motion', 'ui-dialog-in')
  if (!hasTouch) {
    const [download] = await Promise.all([page.waitForEvent('download'), preview.getByRole('link', { name: 'Download original file' }).click()])
    expect(download.suggestedFilename()).toBe('source.txt')
    expect(await readFile((await download.path())!, 'utf8')).toBe('original')
  }
  await page.reload()
  await expect(preview.locator('pre')).toHaveText('original')
  await recordPreviewExit(page, 'pre')
  await page.goBack()
  await expect(preview).toHaveCount(0)
  await expect(page).toHaveURL(initialURL)
  if (narrow) await expect(html).not.toHaveAttribute('data-preview-exit-title')
  else await expect(html).toHaveAttribute('data-preview-exit-title', 'source.txt')
  const messages: Message[] = await vista.api(path + '/messages')
  const sent = messages.find(message => message.role === 'user')!
  const enteredPath = `.message-row[data-timeline-sequence="${sent.sequence}"] .message-file`
  await scrollToConversationEntry(page, enteredPath, sent.sequence)
  const entered = page.locator(enteredPath)
  await expect(entered).toHaveAttribute('data-file-kind', 'pdf')
  await expect(entered.locator('.message-file-detail')).toHaveText('PDF · 9 B')
  // Inline grid computes to grid when the same card is a flex item.
  expect(await entered.evaluate(node => getComputedStyle(node).display)).toMatch(/^(?:inline-)?grid$/)
  expect(await entered.locator('.message-file-icon').evaluate(node => getComputedStyle(node, '::before').maskImage)).toMatch(/^url\(/)
  await page.reload()
  await expect(published).toBeVisible()
  await expectNoPageOverflow(page)
})

test('text attachments render Markdown and syntax, and fetch large files by page without editing', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${session.id}`
  const prefix = 'FIRST PAGE: '
  const first = prefix + 'a'.repeat(256 * 1024 - Buffer.byteLength(prefix) - 1)
  const last = '🪐 第二页\r\nSECOND PAGE: complete'
  const inputs = [
    ['readme.md', '# Reader preview\n\n**Formatted content**\n\n```js\nconst value = 42\n```\n\n![Network image](https://example.test/preview.png)\n\n[Network link](https://example.test/preview)\n\n<b>Literal tag</b>'],
    ['sample.json', '{"title":"只读", "ready":true, "count":3}'],
    ['long.txt', first + last],
  ] as const
  const refs = []
  for (const [name, value] of inputs) {
    refs.push(await vista.api(`${path}/resources?attachment=1&name=${name}`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: Buffer.from(value),
    }))
  }
  await vista.api(path + '/messages', { method: 'POST', body: JSON.stringify({ content: 'Text preview fixture', images: refs }) })
  const saved: Message[] = await vista.api(path + '/messages')
  const sent = saved.find(m => m.role === 'user')!
  const originals = `${path}/messages/${sent.id}/images/`
  const reads: string[] = []
  let external = 0
  await page.route('https://example.test/**', route => { external++; return route.abort() })
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith(`/api${originals}`) && !url.searchParams.has('metadata')) reads.push(request.headers()['range'] || '')
  })
  await page.goto(vista.origin + path)
  const open = async (name: string) => {
    const selector = `.message-row[data-timeline-sequence="${sent.sequence}"] .message-file[title="${name}"]`
    await scrollToConversationEntry(page, selector, sent.sequence)
    if (name === 'readme.md') expect(reads).toEqual([])
    await page.locator(selector).click()
    const panel = page.getByRole('dialog', { name, exact: true })
    await expect(panel).toBeVisible()
    return panel
  }
  const close = async (panel: ReturnType<Page['getByRole']>) => {
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(panel).toHaveCount(0)
  }
  const markdown = await open('readme.md')
  await expect(markdown.getByRole('heading', { name: 'Reader preview' })).toBeVisible()
  await expect(markdown.locator('strong')).toHaveText('Formatted content')
  await expect(markdown.locator('pre .hljs-keyword')).toHaveText('const')
  await expect(markdown.locator('.file-markdown')).toContainText('<b>Literal tag</b>')
  await expect(markdown.locator('.file-markdown img, .file-markdown a')).toHaveCount(0)
  expect(external).toBe(0)
  const toolbar = markdown.locator('.ui-modal-header-actions')
  const source = toolbar.getByRole('button', { name: 'Show Markdown source', exact: true })
  await expect(source).toHaveText('')
  await expect(source.locator('svg')).toBeVisible()
  await expect(source).toHaveAttribute('aria-pressed', 'false')
  await expect(toolbar.locator('button[title="Show Markdown source"] + a[download]')).toHaveCount(1)
  const readsBeforeToggle = reads.length
  await source.press('Space')
  await expect(source).toHaveAttribute('aria-pressed', 'true')
  await expect(markdown.locator('pre')).toContainText('**Formatted content**')
  await expect(markdown.locator('textarea, [contenteditable]')).toHaveCount(0)
  await source.press('Enter')
  await expect(source).toHaveAttribute('aria-pressed', 'false')
  await expect(markdown.getByRole('heading', { name: 'Reader preview' })).toBeVisible()
  expect(reads).toHaveLength(readsBeforeToggle)
  await close(markdown)

  const json = await open('sample.json')
  await expect(json.locator('pre')).toHaveText(inputs[1][1])
  await expect(json.locator('.hljs-attr')).toHaveCount(3)
  await expect(json.getByRole('button', { name: 'Show Markdown source' })).toHaveCount(0)
  await expect(json.getByRole('button', { name: 'Next page' })).toHaveCount(0)
  await close(json)

  const large = await open('long.txt')
  await expect(large.locator('pre')).toContainText(prefix.trim())
  expect(await large.locator('pre').evaluate(node => node.textContent!.length)).toBe(first.length)
  const toolbarPager = large.locator('.ui-modal-header-actions').getByRole('group', { name: 'Pagination', exact: true })
  await expect(toolbarPager.locator('[role="status"] > [aria-hidden="true"]')).toHaveText('1 / 2')
  await expect(large.locator('.ui-modal-body').getByRole('button', { name: 'Next page' })).toHaveCount(0)
  expect(reads.at(-1)).toEqual('bytes=0-262144')
  await expect(toolbarPager.getByRole('button', { name: 'Previous page' })).toBeDisabled()
  await toolbarPager.getByRole('button', { name: 'Next page' }).click()
  await expect(large.locator('pre')).toHaveText(last)
  expect(reads.at(-1)).toEqual(`bytes=258048-${Buffer.byteLength(first + last) - 1}`)
  await expect(toolbarPager.locator('[role="status"] > [aria-hidden="true"]')).toHaveText('2 / 2')
  await expect(toolbarPager.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await toolbarPager.getByRole('button', { name: 'Previous page' }).click()
  await expect(large.locator('pre')).toContainText(prefix.trim())
  await expect(large.getByRole('link', { name: 'Download original file' })).toHaveAttribute('download', 'long.txt')
  await expectNoPageOverflow(page)
})

test('a multipage PDF navigates from the preview toolbar without duplicating controls', async ({ page, vista }) => {
  // Two 128-point pages with different filled colors; self-contained, no external fonts.
  const stream = (rgb: string) => {
    const commands = `${rgb} rg\n0 0 128 128 re f\n`
    return `<< /Length ${commands.length} >>\nstream\n${commands}endstream`
  }
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...[5, 6].map(id => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 128 128] /Resources <<>> /Contents ${id} 0 R >>`),
    stream('1 0 0'), stream('0 0 1')]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; return at })
  const xref = pdf.length
  pdf += `xref\n0 7\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${session.id}`
  const supplied = await vista.api(path + '/resources?attachment=1&name=two-pages.pdf', {
    method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: Buffer.from(pdf),
  })
  await vista.api(path + '/messages', { method: 'POST', body: JSON.stringify({ content: 'PDF preview fixture', images: [supplied] }) })
  const saved: Message[] = await vista.api(path + '/messages')
  const sent = saved.find(m => m.role === 'user')!
  await page.goto(vista.origin + path)
  const card = `.message-row[data-timeline-sequence="${sent.sequence}"] .message-file[title="two-pages.pdf"]`
  await scrollToConversationEntry(page, card, sent.sequence)
  await page.locator(card).click()
  const viewer = page.getByRole('dialog', { name: 'two-pages.pdf', exact: true })
  const toolbar = viewer.locator('.ui-modal-header-actions')
  const pager = toolbar.getByRole('group', { name: 'Pagination', exact: true })
  const previous = pager.getByRole('button', { name: 'Previous page' })
  const next = pager.getByRole('button', { name: 'Next page' })
  const counts = pager.locator('[role="status"] > [aria-hidden="true"]')
  const pixel = (number: number) => viewer.locator(`canvas[aria-label="Page ${number}"]:visible`).evaluate(element => {
    const canvas = element as HTMLCanvasElement
    return [...canvas.getContext('2d')!.getImageData(48, 48, 1, 1).data]
  })
  await expect.poll(() => pixel(1)).toEqual([255, 0, 0, 255])
  await expect(counts).toHaveText('1 / 2')
  await expect(previous).toBeDisabled()
  await next.click()
  await expect.poll(() => pixel(2)).toEqual([0, 0, 255, 255])
  await expect(counts).toHaveText('2 / 2')
  await expect(next).toBeDisabled()
  await expect(viewer.locator('.ui-modal-body').getByRole('button', { name: 'Previous page' })).toHaveCount(0)
  await expect(toolbar.getByRole('link', { name: 'Download original file' })).toHaveAttribute('download', 'two-pages.pdf')
  await previous.click()
  await expect.poll(() => pixel(1)).toEqual([255, 0, 0, 255])
})

test('file cards play saved video and audio in the conversation preview', async ({ page, vista }) => {
  // One second of synthetic 24x16 VP8; no runtime encoder dependency.
  const videoBytes = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAKCEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE0TbuMU6uEHFO7a1OsggJs7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiECPQAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYg0RsdLw9ZvwZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAnvIargkLCBGLqBEJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjMuMTYuMTAwc3PWY8CLY8WINEbHS8PWb8FnyKFFo4dFTkNPREVSRIeUTGF2YzYzLjI0LjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QLHngQCjuYEAAIDwAgCdASoYABAAAEcIhYWIhYSIAgICdaoD+AP4AgoCHcD+8FMf/2Dpgy5/ivf+1oDg1X+jcKOVgQCnALEBAAEQEAAYABhYL/QACEAAo5WBAU0AsQEAARAQABgAGFgv9AAIQACjlYEB9ACxAQABEBAAGAAYWC/0AAhAAKOVgQKbALEBAAEQEAAYABhYL/QACEAAo5WBA0EAsQEAARAQABgAGFgv9AAIQAAcU7trkbuPs4EAt4r3gQHxggG18IED', 'base64')
  const wave = Buffer.alloc(44 + 8000 * 2)
  wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34)
  wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40)
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${session.id}`
  const refs = []
  for (const [name, buffer] of [['sample.webm', videoBytes], ['sample.wav', wave]] as const) {
    refs.push(await vista.api(`${path}/resources?attachment=1&name=${name}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buffer,
    }))
  }
  await vista.api(path + '/messages', { method: 'POST', body: JSON.stringify({ content: 'Media preview fixture', images: refs }) })
  await page.goto(vista.origin + path)
  const messages: Message[] = await vista.api(path + '/messages')
  const sent = messages.find(m => m.role === 'user')!
  const row = `.message-row[data-timeline-sequence="${sent.sequence}"] .message-file`
  const originalURL = page.url()
  for (const [name, tag] of [['sample.webm', 'video'], ['sample.wav', 'audio']]) {
    const card = `${row}[title="${name}"]`
    await scrollToConversationEntry(page, card, sent.sequence)
    await page.locator(card).click()
    const viewer = page.getByRole('dialog', { name })
    const player = viewer.locator(tag)
    await expect(player).toHaveAttribute('controls', '')
    if (tag === 'video') await expect(player).toHaveAttribute('playsinline', '')
    await expect.poll(() => player.evaluate(el => (el as HTMLMediaElement).readyState)).toBeGreaterThanOrEqual(2)
    await player.evaluate(async el => { const media = el as HTMLMediaElement; media.muted = true; await media.play() })
    await expect.poll(() => player.evaluate(el => (el as HTMLMediaElement).currentTime)).toBeGreaterThan(.1)
    await expect(viewer.getByRole('link', { name: 'Download original file' })).toBeVisible()
    expect(page.context().pages()).toHaveLength(1)
    await page.goBack()
    await expect(viewer).toHaveCount(0)
    await expect(page).toHaveURL(originalURL)
  }
})

test('reply images open the shared viewer and save the original bytes', async ({ page, vista, hasTouch }) => {
  const original = (await imageFiles(page, 1))[0]!.buffer
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const ref = await vista.api(`/sessions/${session.id}/resources?name=original.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: original,
  })
  await vista.api(`/sessions/${session.id}/messages`, {
    method: 'POST', body: JSON.stringify({ content: `Display retained image ${ref.hash}` }),
  })
  const path = `/sessions/${session.id}`
  await expect.poll(async () => ((await vista.api(path + '/messages')) as Message[]).some(message =>
    message.role === 'assistant' && message.content.includes('![Original image]('))).toBe(true)
  const url = `/api${path}/resources/${ref.hash}`
  const metadataPath = `/api${path}/resources/metadata`
  const metadataReads: string[][] = []
  let thumbnailReads = 0
  page.on('request', request => {
    const requested = new URL(request.url())
    if (requested.pathname === metadataPath) metadataReads.push(requested.searchParams.getAll('hash'))
    if (requested.pathname === url && !requested.search) thumbnailReads++
  })
  let resolveMetadata!: () => void
  const metadataReady = new Promise<void>(resolve => { resolveMetadata = resolve })
  await page.route(requested => requested.pathname === metadataPath, async route => {
    await metadataReady
    await route.continue()
  })
  await page.goto(vista.origin + path)
  const imageCard = page.locator('article.assistant .markdown button.message-file[data-file-kind="image"]')
  const image = imageCard.locator('img.message-file-thumbnail[alt="Original image"]')
  await expect(image).toHaveAttribute('src', url)
  try { await expect.poll(() => image.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(480) }
  finally { resolveMetadata() }
  await expect(imageCard.locator('.message-file-name')).toHaveText('original.png')
  await expect(imageCard).toHaveAttribute('title', 'original.png')
  await expect(page.locator('.messages a[download]')).toHaveCount(0)
  expect(metadataReads).toEqual([[ref.hash]])
  expect(thumbnailReads).toBe(1)
  const response = await page.request.get(vista.origin + url)
  expect(response.status()).toBe(200)
  expect(await response.body()).toEqual(original)
  const conversationURL = page.url()
  expect((await image.boundingBox())!.height).toBeLessThan(50)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await recordPreviewOpening(page)
  if (hasTouch) await imageCard.tap()
  else await imageCard.click()
  const viewer = await expectOriginalRatio(page, 480, 320, 'original.png')
  await expect(page.locator('html')).toHaveAttribute('data-preview-open-motion', 'ui-dialog-in')
  const heading = viewer.getByRole('heading', { name: 'original.png', exact: true })
  const description = viewer.getByText('Original image', { exact: true })
  await expect(heading).toBeVisible()
  await expect(description).toBeVisible()
  await expect(viewer).toHaveAccessibleDescription('Original image')
  expect((await description.boundingBox())!.y).toBeGreaterThan((await heading.boundingBox())!.y)
  await expectNoPageOverflow(page)
  const save = viewer.getByRole('link', { name: 'Download original image' })
  await expect(save).toHaveAttribute('href', url + '?download=1')
  await expect(save).toHaveAttribute('download', 'original.png')
  await expect(save).toHaveText('')
  await expect(save.locator('svg[aria-hidden="true"]')).toBeVisible()
  if (!hasTouch) {
    const download = page.waitForEvent('download')
    await save.click()
    const accepted = await download
    expect(accepted.suggestedFilename()).toBe('original.png')
    expect(await readFile((await accepted.path())!)).toEqual(original)
  }
  await page.reload()
  await expect(viewer).toHaveAccessibleDescription('Original image')
  await expectOriginalRatio(page, 480, 320, 'original.png')
  await recordPreviewExit(page, 'img.message-image-full')
  await viewer.getByRole('button', { name: 'Close' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-preview-exit-title', 'original.png')
  await expect(viewer).toBeHidden()
  await expect(page).toHaveURL(conversationURL)
  const other = await vista.api('/sessions', { method: 'POST', body: '{}' })
  expect((await page.request.get(`${vista.origin}/api/sessions/${other.id}/resources/${ref.hash}`)).status()).toBe(404)
})

test('a plain reply link opens a stored JPEG using its metadata', async ({ page, vista, hasTouch }) => {
  const original = (await imageFiles(page, 1, 'image/jpeg'))[0]!.buffer
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const path = `/sessions/${session.id}`
  const ref = await vista.api(path + '/resources?name=original.jpg', {
    method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: original,
  })
  const resource = `/api${path}/resources/${ref.hash}`
  await vista.api(path + '/messages', {
    method: 'POST', body: JSON.stringify({ content: `Display retained file ${resource}` }),
  })
  const reads: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin === vista.origin && url.pathname === resource && request.method() === 'GET') {
      reads.push(url.searchParams.has('metadata') ? 'metadata' : 'original')
    }
  })
  await page.goto(vista.origin + path)
  const link = page.locator('article.assistant a.message-file').filter({ hasText: 'report.txt' })
  await expect(link).toBeVisible()
  expect(reads).toEqual([])
  const conversationURL = page.url()
  if (hasTouch) await link.tap()
  else await link.click()
  const viewer = await expectOriginalRatio(page, 480, 320, 'original.jpg')
  expect(reads).toEqual(['metadata', 'original'])
  const save = viewer.getByRole('link', { name: 'Download original image' })
  await expect(save).toHaveAttribute('download', 'original.jpg')
  await expect(save).toHaveAttribute('data-vista-image-download', '')
  if (!hasTouch) {
    const [download] = await Promise.all([page.waitForEvent('download'), save.click()])
    expect(download.suggestedFilename()).toBe('original.jpg')
    expect(await readFile((await download.path())!)).toEqual(original)
  }
  expect(page.context().pages()).toHaveLength(1)
  await page.goBack()
  await expect(viewer).toBeHidden()
  await expect(page).toHaveURL(conversationURL)
  await page.goForward()
  await expectOriginalRatio(page, 480, 320, 'original.jpg')

  await page.route(vista.origin + resource, route => route.fulfill({ contentType: 'image/jpeg', body: 'unreadable' }))
  await page.reload()
  await expect(viewer.getByRole('status')).toContainText('This file cannot be previewed.')
  await expect(viewer.getByRole('link', { name: 'Download original file' })).toHaveJSProperty('href', vista.origin + resource + '?download=1')
})

test('multiple images send once with the shortcut and no text and open previews at their original proportions', async ({ page, vista, hasTouch }, testInfo) => {
  const sendShortcut = hasTouch ? 'Control+Enter' : 'Enter'
  await page.reload()
  const files = await imageFiles(page, 4)
  const sender = page.locator('.sender-card')
  const textarea = sender.locator('textarea')
  const messagePosts: unknown[] = []
  let cancellationRequests = 0
  const release = vista.pauseModelReplies()
  page.on('request', request => {
    if (request.method() === 'POST' && /\/api\/sessions\/[^/]+\/messages$/.test(new URL(request.url()).pathname)) messagePosts.push(request.postDataJSON())
    if (request.method() === 'POST' && /\/api\/sessions\/[^/]+\/cancel$/.test(new URL(request.url()).pathname)) cancellationRequests++
  })

  // Select three together, then paste another; neither path should cap the draft at two.
  await sender.locator('input[type=file]').setInputFiles(files.slice(0, 3))
  await expect(sender.locator('.sender-attachment')).toHaveCount(3)
  await textarea.evaluate((element, image) => {
    const transfer = new DataTransfer()
    const bytes = Uint8Array.from(atob(image.data), character => character.charCodeAt(0))
    transfer.items.add(new File([bytes], image.name, { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }))
  }, { name: files[3]!.name, data: files[3]!.buffer.toString('base64') })
  await expect(sender.locator('.sender-attachment')).toHaveCount(4)
  await expect(sender.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()

  await textarea.press('Shift+Enter')
  await expect(textarea).toHaveValue('\n')
  await textarea.fill('')
  await textarea.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: hasTouch, isComposing: true })
  await textarea.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: hasTouch, keyCode: 229 })
  await textarea.dispatchEvent('compositionstart')
  await textarea.press(sendShortcut)
  await textarea.dispatchEvent('compositionend')
  expect(messagePosts).toHaveLength(0)
  await textarea.fill('')
  // The send shortcut works immediately after composition ends, without a time window.
  await textarea.press(sendShortcut)

  await expect(sender.locator('.sender-attachment')).toHaveCount(0)
  expect(messagePosts).toHaveLength(1)
  expect(messagePosts[0]).toMatchObject({ content: '', images: files.map(() => ({ mediaType: 'image/png', referenceOnly: true })) })
  await expect.poll(() => vista.modelRequests.length).toBe(1)
  const userInput = vista.modelRequests[0]!.messages!.find(message => message.role === 'user')!
  expect(typeof userInput.content).toBe('string')
  for (const file of files) expect(userInput.content).toContain(file.name)
  expect(JSON.stringify(vista.modelRequests[0])).not.toContain('data:image/')

  const imageCards = page.locator('article.user .message-images button.message-file[data-file-kind="image"]')
  await expect(imageCards.locator('.message-file-name')).toHaveText(files.map(file => file.name))
  const thumbnails = imageCards.locator('img.message-file-thumbnail')
  await expect(thumbnails).toHaveCount(4)
  await expect.poll(() => thumbnails.evaluateAll(items => items.every(item => (item as HTMLImageElement).complete && (item as HTMLImageElement).naturalWidth > 0))).toBe(true)
  const conversationURL = page.url()
  const sessionPath = new URL(conversationURL).pathname
  const imageSequence = Number(await thumbnails.first().evaluate(img => img.closest('.message-row')?.getAttribute('data-timeline-sequence')))
  expect(imageSequence).toBeGreaterThan(0)
  const reachImages = () => scrollToConversationEntry(page, `.message-row[data-timeline-sequence="${imageSequence}"] .message-images`, imageSequence)
  for (const [index, width, height] of [[0, 480, 320], [1, 320, 480]]) {
    const thumb = thumbnails.nth(index)
    if (hasTouch) await thumb.tap()
    else await thumb.click()
    const viewer = await expectOriginalRatio(page, width, height, files[index]!.name)
    await expect(viewer.getByRole('link', { name: 'Download original image' })).toHaveCount(1)
    if (index === 0) {
      await page.goBack()
      await expect(viewer).toBeHidden()
      await page.goForward()
      await expectOriginalRatio(page, width, height, files[index]!.name)
      await page.reload()
      await expectOriginalRatio(page, width, height, files[index]!.name)
      await expect(page.locator('html')).toHaveAttribute('data-vista-image-preview', '')
    }
    if (hasTouch) await viewer.getByRole('button', { name: 'Close' }).tap()
    else await page.keyboard.press('Escape')
    await expect(viewer).toBeHidden()
    await expect(page).toHaveURL(conversationURL)
  }
  await expect(page.locator('.messages a[download]')).toHaveCount(0)
  expect(cancellationRequests).toBe(0)
  const seeLatestReply = async (count: number) => {
    let replies: Message[] = []
    await expect.poll(async () => {
      const messages: Message[] = await vista.api(`${sessionPath}/messages`)
      replies = messages.filter(message => message.role === 'assistant')
      return replies.length
    }).toBe(count)
    const reply = page.locator(`article.assistant[data-reply-sequence="${replies.at(-1)!.sequence}"]`)
    const jump = page.getByRole('button', { name: 'Jump to latest', exact: true })
    // Closing the image viewer keeps the reader's position in the image row.
    await expect.poll(async () => await reply.isVisible() || await jump.isVisible()).toBe(true)
    if (!await reply.isVisible()) await jump.click()
    await expect(reply).toContainText('Mock reply: Hi')
  }
  release()
  await seeLatestReply(1)
  await page.reload()
  await reachImages()
  await expect(thumbnails).toHaveCount(4)
  await expect.poll(() => thumbnails.evaluateAll(items => items.every(item => (item as HTMLImageElement).complete && (item as HTMLImageElement).naturalWidth > 0))).toBe(true)
  expect(vista.modelRequests).toHaveLength(1)
  await expectNoPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('image-conversation-refreshed.png'), animations: 'disabled' })

  await textarea.fill('Continue without rereading the images')
  await textarea.press(sendShortcut)
  await expect.poll(() => vista.modelRequests.length).toBe(2)
  const history = vista.modelRequests[1]!.messages!
  expect(history.every(message => typeof message.content === 'string')).toBe(true)
  expect(JSON.stringify(history)).toContain('use read_resource')
  await seeLatestReply(2)
  await reachImages()
  await expect(thumbnails).toHaveCount(4)
})

test('a stale image preview link falls back to its own conversation without opening another image', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const conversation = `${vista.origin}/sessions/${session.id}`
  await page.goto(`${conversation}?layer=image-preview:missing-message/0`)
  await expect(page).toHaveURL(conversation)
  await expect(page.locator('.message-image-viewer .ui-modal-container')).toHaveCount(0)
  await expect(page.locator('.sender-card textarea')).toBeVisible()
})

test('pending image-only input restores all attachments to the draft', { tag: '@desktop-only' }, async ({ page, vista }, testInfo) => {
  const release = vista.pauseModelReplies()
  try {
    const sender = page.locator('.sender-card')
    await sender.locator('textarea').fill('Keep this request running while I add images')
    await sender.locator('textarea').press('Enter')
    await expect.poll(() => vista.modelRequests.length).toBe(1)
    const files = await imageFiles(page, 3)
    await sender.locator('input[type=file]').setInputFiles(files)
    await expect(sender.locator('.sender-attachment')).toHaveCount(3)
    await sender.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.locator('.pending-input')).toHaveCount(1)
    await expect(page.locator('.pending-input')).toContainText('3 image(s)')
    await expect(sender.locator('.sender-attachment')).toHaveCount(0)
    // A fourth draft image must coexist with the three restored from the queue.
    await sender.locator('input[type=file]').setInputFiles(files.slice(0, 1))
    await page.getByRole('button', { name: 'Move back to draft', exact: true }).click()
    await expect(page.locator('.pending-input')).toHaveCount(0)
    await expect(sender.locator('.sender-attachment')).toHaveCount(4)
    release()
    await expect(page.locator('article.assistant')).toContainText('Mock reply: Hi')
    expect(vista.modelRequests).toHaveLength(1)
  } finally {
    release()
  }
})

for (const branching of [true, false]) {
  test(`editing and withdrawing sent images preserves original bytes through a resend (${branching ? 'branching enabled' : 'default off'})`, async ({ page, vista }) => {
    // Leave a fresh Profile unchanged when exercising the default-off path.
    if (branching) await vista.api('/preferences', { method: 'PATCH', body: JSON.stringify({ branching: true }) })
    expect((await vista.api('/preferences')).branching).toBe(branching)
    await page.reload()
    const files = await imageFiles(page, 2)
    const sender = page.locator('.sender-card')
    const textarea = sender.locator('textarea')
    await sender.locator('input[type=file]').setInputFiles([files[0]!])
    await textarea.fill('Inspect the original image')
    await textarea.press('Control+Enter')
    await expect(page.locator('article.assistant')).toContainText('Mock reply: Hi')
    const sessionID = new URL(page.url()).pathname.split('/').at(-1)!
    const idle = (id: string) => expect.poll(async () => (await vista.api(`/sessions/${id}/checkpoint`)).session.executing).toBe(false)
    await idle(sessionID)
    const sent = await vista.api(`/sessions/${sessionID}/messages`)
    const sentDraft = await vista.api(`/sessions/${sessionID}/messages/${sent[0].id}/draft`)
    expect(sentDraft.images).toHaveLength(1)
    const originalURL = `${vista.origin}/api/sessions/${sessionID}/resources/${sentDraft.images[0].hash}`

    await scrollToMessage(page, sent[0].sequence)
    const original = page.locator('article.user')
    await original.hover()
    await original.getByRole('button', { name: 'Edit message', exact: true }).click()
    await expect(sender.locator('.sender-attachment')).toHaveCount(1)
    await sender.getByRole('button', { name: 'Remove', exact: true }).click()
    await sender.locator('input[type=file]').setInputFiles([files[1]!])
    await textarea.fill('Inspect the replacement image')
    await textarea.press('Control+Enter')
    await expect.poll(() => vista.modelRequests.length).toBe(2)
    if (branching) await expect(page).not.toHaveURL(`${vista.origin}/sessions/${sessionID}`)
    else await expect(page).toHaveURL(`${vista.origin}/sessions/${sessionID}`)
    const revisedID = new URL(page.url()).pathname.split('/').at(-1)!
    if (branching) expect(revisedID).not.toBe(sessionID)
    else expect(revisedID).toBe(sessionID)
    await idle(revisedID)
    expect(Buffer.from(await (await fetch(originalURL)).arrayBuffer())).toEqual(files[0]!.buffer)
    const replaced = await vista.api(`/sessions/${revisedID}/messages`)
    expect(replaced).toHaveLength(2)
    expect(replaced[0].content).toBe('Inspect the replacement image')
    const draft = await vista.api(`/sessions/${revisedID}/messages/${replaced[0].id}/draft`)
    expect(draft.images).toHaveLength(1)
    const imageURL = `${vista.origin}/api/sessions/${revisedID}/resources/${draft.images[0].hash}`
    expect(Buffer.from(await (await fetch(imageURL)).arrayBuffer())).toEqual(files[1]!.buffer)

    await page.reload()
    await scrollToMessage(page, replaced[0].sequence)
    const revised = page.locator('article.user')
    await revised.hover()
    await revised.getByRole('button', { name: 'Withdraw message', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Withdraw message', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('article')).toHaveCount(0)
    await expect(textarea).toHaveValue('Inspect the replacement image')
    await expect(sender.locator('.sender-attachment')).toHaveCount(1)
    await expect(sender.locator('.sender-attachment')).toContainText(files[1]!.name)
    expect((await fetch(imageURL)).status).toBe(200)

    const withdrawnID = new URL(page.url()).pathname.split('/').at(-1)!
    if (branching) expect(withdrawnID).not.toBe(revisedID)
    else expect(withdrawnID).toBe(sessionID)
    expect(await vista.api(`/sessions/${sessionID}/branches`)).toHaveLength(branching ? 3 : 1)
    if (!branching) expect((await vista.api(`/sessions/${sessionID}/history-versions`)).items).toHaveLength(2)
    await textarea.press('Control+Enter')
    await expect.poll(() => vista.modelRequests.length).toBe(3)
    await idle(withdrawnID)
    await expect(page.locator('article.assistant')).toContainText('Mock reply: Hi')
    const request = JSON.stringify(vista.modelRequests.at(-1))
    expect(request).toContain(files[1]!.name)
    expect(request).not.toContain('data:image/')
  })
}
