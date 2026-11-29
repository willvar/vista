import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

test.use({ imageModel: true })

async function imageFiles(page: Page, count: number) {
  const images = await page.evaluate(count => Array.from({ length: count }, (_, index) => {
    const canvas = document.createElement('canvas')
    canvas.width = 480
    canvas.height = 320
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

test('reply images use the shared viewer and save the original bytes', async ({ page, vista, hasTouch }) => {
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
  const activate = (locator: typeof image) => hasTouch ? locator.tap() : locator.click()
  const dialog = page.getByRole('dialog', { name: 'Image preview' })
  const zoomed = page.locator('body > .medium-zoom-image--opened')
  await activate(image)
  await expect(dialog).toBeVisible()
  await expect(zoomed).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'Open original image' })).toHaveAttribute('href', vista.origin + url)
  if (!hasTouch) {
    const download = page.waitForEvent('download')
    await dialog.getByRole('link', { name: 'Download original image' }).click()
    expect(await readFile((await (await download).path())!)).toEqual(original)
  }
  await page.goBack()
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(conversationURL)
  await page.goForward()
  await expect(zoomed).toBeVisible()
  await page.reload()
  await expect(zoomed).toHaveAttribute('src', new RegExp(ref.hash + '$'))
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
  const other = await vista.api('/sessions', { method: 'POST', body: '{}' })
  expect((await page.request.get(`${vista.origin}/api/sessions/${other.id}/resources/${ref.hash}`)).status()).toBe(404)
})

test('multiple images send once with the shortcut and no text and render automatically with a zoom preview', async ({ page, vista, hasTouch }, testInfo) => {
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
  expect(messagePosts[0]).toMatchObject({ content: '', images: files.map(() => ({ mediaType: 'image/png' })) })
  await expect.poll(() => vista.modelRequests.length).toBe(1)
  const userInput = vista.modelRequests[0]!.messages!.find(message => message.role === 'user')!
  expect(Array.isArray(userInput.content)).toBe(true)
  const images = (userInput.content as { type: string; image_url?: { url: string } }[]).filter(part => part.type === 'image_url')
  expect(images).toHaveLength(4)
  expect(images.map(image => image.image_url!.url)).toEqual(files.map(file => `data:image/png;base64,${file.buffer.toString('base64')}`))

  const thumbnails = page.locator('article.user .message-images img')
  await expect(thumbnails).toHaveCount(4)
  await expect.poll(() => thumbnails.evaluateAll(items => items.every(item => (item as HTMLImageElement).complete && (item as HTMLImageElement).naturalWidth > 0))).toBe(true)
  const thumbnailWidths = await thumbnails.evaluateAll(items => items.map(image => ({
    image: image.getBoundingClientRect().width,
    button: image.closest('button')!.getBoundingClientRect().width,
  })))
  for (const widths of thumbnailWidths) expect(Math.abs(widths.button - widths.image)).toBeLessThanOrEqual(2)
  await expect(page.getByRole('button', { name: /^View image/ })).toHaveCount(0)
  const conversationURL = page.url()
  await thumbnails.first().click()
  await expect(page.locator('.medium-zoom-overlay')).toBeVisible()
  await expect(page.locator('body > .medium-zoom-image--opened')).toBeVisible()
  const preview = page.getByRole('dialog', { name: 'Image preview' })
  await expect(preview.getByRole('link', { name: 'Open original image' })).toBeVisible()
  await expect(preview.getByRole('link', { name: 'Download original image' })).toBeVisible()
  await expectNoPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('image-preview.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(page.locator('.medium-zoom-overlay')).toHaveCount(0)
  expect(cancellationRequests).toBe(0)
  await thumbnails.nth(1).click()
  await expect(page.locator('.medium-zoom-overlay')).toBeVisible()
  await page.locator('.medium-zoom-overlay').click({ position: { x: 8, y: 8 } })
  await expect(page.locator('.medium-zoom-overlay')).toHaveCount(0)
  await expect(page).toHaveURL(conversationURL)

  await thumbnails.nth(2).click()
  const zoomed = page.locator('body > .medium-zoom-image--opened')
  await expect(zoomed).toBeVisible()
  const source = await thumbnails.nth(2).getAttribute('src')
  await page.goBack()
  await expect(zoomed).toHaveCount(0)
  await expect(page).toHaveURL(conversationURL)
  await expect(thumbnails.nth(2).locator('..')).toBeFocused()
  await page.goForward()
  await expect(zoomed).toHaveAttribute('src', source!)
  expect(cancellationRequests).toBe(0)
  release()
  await expect(page.locator('article.assistant')).toContainText('Mock reply: Hi')

  // The selected message image can be restored before the virtualized row exists.
  await page.reload()
  await expect(zoomed).toHaveAttribute('src', source!)
  await page.getByRole('dialog', { name: 'Image preview', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(zoomed).toHaveCount(0)
  await expect(page).toHaveURL(conversationURL)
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
  await expect(thumbnails).toHaveCount(4)
  await expect(page.locator('article.assistant')).toHaveCount(2)
  await expect(page.locator('article.assistant').last()).toContainText('Mock reply: Hi')
})

test('a stale image preview link falls back to its own conversation without opening another image', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const conversation = `${vista.origin}/sessions/${session.id}`
  await page.goto(`${conversation}?layer=image-preview:missing-message/0`)
  await expect(page).toHaveURL(conversation)
  await expect(page.locator('.medium-zoom-overlay')).toHaveCount(0)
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
    const visualInput = vista.modelRequests.at(-1)!.messages!.flatMap(message => Array.isArray(message.content) ? message.content : [])
      .filter(part => part.type === 'image_url')
    expect(visualInput).toHaveLength(1)
    expect(visualInput[0].image_url.url).toBe(`data:image/png;base64,${files[1]!.buffer.toString('base64')}`)
  })
}
