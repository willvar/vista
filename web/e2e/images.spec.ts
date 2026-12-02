import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { scrollToConversationEntry, scrollToMessage } from './conversation-scroll'
import type { Message } from '@vista/client'

test.use({ imageModel: true })

async function imageFiles(page: Page, count: number) {
  const images = await page.evaluate(count => Array.from({ length: count }, (_, index) => {
    const canvas = document.createElement('canvas')
    canvas.width = index % 2 ? 320 : 480
    canvas.height = index % 2 ? 480 : 320
    const context = canvas.getContext('2d')!
    context.fillStyle = ['#567ace', '#31a98b', '#b978a8', '#cf9440'][index % 4]!
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = 'white'
    context.font = '48px sans-serif'
    context.fillText(`Image ${index + 1}`, 120, 175)
    return canvas.toDataURL('image/png').split(',')[1]!
  }), count)
  return images.map((data, index) => ({ name: `sample-${index + 1}.png`, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') }))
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

async function expectOriginalRatio(page: Page, width: number, height: number) {
  const viewer = page.getByRole('dialog', { name: 'Image preview' })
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

test('reply images open the shared viewer and save the original bytes', async ({ page, vista, hasTouch }) => {
  const original = (await imageFiles(page, 1))[0]!.buffer
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const ref = await vista.api(`/sessions/${session.id}/resources?name=original.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: original,
  })
  await vista.api(`/sessions/${session.id}/messages`, {
    method: 'POST', body: JSON.stringify({ content: `Display retained image ${ref.hash}` }),
  })
  await page.goto(`${vista.origin}/sessions/${session.id}`)
  const image = page.locator('article.assistant .markdown img[alt="Original image"]')
  const url = `/api/sessions/${session.id}/resources/${ref.hash}`
  await expect(image).toHaveAttribute('src', url)
  await expect.poll(() => image.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(480)
  const response = await page.request.get(vista.origin + url)
  expect(response.status()).toBe(200)
  expect(await response.body()).toEqual(original)
  const conversationURL = page.url()
  if (hasTouch) await image.tap()
  else await image.click()
  const viewer = await expectOriginalRatio(page, 480, 320)
  const save = viewer.getByRole('link', { name: 'Download original image' })
  await expect(save).toHaveAttribute('href', vista.origin + url)
  if (!hasTouch) {
    const download = page.waitForEvent('download')
    await save.click()
    expect(await readFile((await (await download).path())!)).toEqual(original)
  }
  await viewer.getByRole('button', { name: 'Close' }).click()
  await expect(viewer).toBeHidden()
  await expect(page).toHaveURL(conversationURL)
  const other = await vista.api('/sessions', { method: 'POST', body: '{}' })
  expect((await page.request.get(`${vista.origin}/api/sessions/${other.id}/resources/${ref.hash}`)).status()).toBe(404)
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

  const thumbnails = page.locator('article.user .message-images img')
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
    const viewer = await expectOriginalRatio(page, width, height)
    await expect(viewer.getByRole('link', { name: 'Download original image' })).toHaveCount(1)
    if (index === 0) {
      await page.goBack()
      await expect(viewer).toBeHidden()
      await page.goForward()
      await expectOriginalRatio(page, width, height)
    }
    if (hasTouch) await viewer.getByRole('button', { name: 'Close' }).tap()
    else await page.keyboard.press('Escape')
    await expect(viewer).toBeHidden()
    await expect(page).toHaveURL(conversationURL)
  }
  await expect(page.getByRole('link', { name: 'Download original image' })).toHaveCount(4)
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
  await expect(page.locator('.message-image-viewer[open]')).toHaveCount(0)
  await expect(page.locator('.sender-card textarea')).toBeVisible()
})

test('pending image-only input restores all attachments to the draft', async ({ page, vista }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The same queue API is shared across layouts; the image workflow above covers all viewports.')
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
