import { createHash } from 'node:crypto'
import { test, expect } from './fixtures'

const path = '/api/drafts/home/uploads'
const original = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('original') }
const digest = createHash('sha256').update(original.buffer).digest('hex')
const status = { id: 'test-upload', bytes: 8, chunkBytes: 3, offset: 0 }

test('reload and reselect resume only the original file at the confirmed offset', { tag: '@responsive' }, async ({ page, vista }) => {
  const writes: string[] = []
  let resumes = 0, starts = 0, completions = 0
  await page.route(`**${path}**`, route => {
    const request = route.request(), url = new URL(request.url())
    if (url.pathname === path) {
      starts++
      expect(request.postDataJSON()).toEqual({ name: original.name, bytes: 8, revision: 0, sha256: digest })
      return route.fulfill({ json: status })
    }
    if (request.method() === 'GET') {
      resumes++
      return route.fulfill({ json: { ...status, offset: 6 } })
    }
    if (request.method() === 'PATCH') {
      const offset = Number(url.searchParams.get('offset')), part = request.postDataBuffer()!
      writes.push(`${offset}:${part}`)
      // Chunk two committed, but its acknowledgement was lost.
      if (offset === 3) return route.abort()
      return route.fulfill({ json: { ...status, offset: offset + part.length } })
    }
    expect(url.pathname).toBe(`${path}/${status.id}/complete`)
    completions++
    return route.fulfill({ json: { text: '', images: [{ hash: digest, name: original.name, bytes: 8, mediaType: 'text/plain', referenceOnly: true }], revision: 1 } })
  })
  await page.goto(vista.origin)
  const input = page.locator('.sender-card input[type=file]'), notice = page.locator('.upload-status')
  await input.setInputFiles(original)
  await expect(notice).toContainText('Upload interrupted')
  const checkpoint = await page.evaluate(() => JSON.parse(sessionStorage.getItem('vista-upload:home')!))
  expect(checkpoint).toEqual({ name: original.name, sha256: digest, bytes: 8, revision: 0, id: status.id })
  await page.reload()
  await expect(notice).toContainText('Select the original file')
  await input.setInputFiles({ ...original, buffer: Buffer.from('intruder') })
  await expect(notice).toContainText('File contents differ')
  expect(resumes).toBe(0)
  await input.setInputFiles(original)
  await expect(notice).toHaveCount(0)
  await expect(page.locator('.sender-attachment')).toHaveCount(1)
  expect({ starts, resumes, writes, completions }).toEqual({ starts: 1, resumes: 1, writes: ['0:ori', '3:gin', '6:al'], completions: 1 })
  expect(await page.evaluate(() => sessionStorage.getItem('vista-upload:home'))).toBeNull()
})

test('cancel releases the upload and does not send or complete it', async ({ page, vista }) => {
  const methods: string[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(`**${path}**`, async route => {
    const request = route.request()
    methods.push(request.method())
    if (request.method() === 'PATCH') {
      await held
      return route.abort().catch(() => {})
    }
    if (request.method() === 'DELETE') return route.fulfill({ status: 204 })
    return route.fulfill({ json: status })
  })
  await page.goto(vista.origin)
  const notice = page.locator('.upload-status')
  try {
    const patch = page.waitForRequest(request => request.method() === 'PATCH' && request.url().includes(path))
    await page.locator('.sender-card input[type=file]').setInputFiles(original)
    await patch
    await expect(notice).toContainText('Uploading 0%')
    await notice.getByRole('button', { name: 'Cancel' }).click()
    await expect(notice).toHaveCount(0)
    await expect(page.locator('.sender-attachment')).toHaveCount(0)
    expect(methods).toEqual(['POST', 'PATCH', 'DELETE'])
    expect(await page.evaluate(() => sessionStorage.getItem('vista-upload:home'))).toBeNull()
  } finally { release() }
})

test('large images preflight before transferring bytes, without a local preview', async ({ page, vista }) => {
  const requests: number[] = []
  await page.route(`**${path}**`, route => {
    requests.push(route.request().postDataJSON().bytes)
    return route.fulfill({ status: 507, body: 'storage full' })
  })
  await page.goto(vista.origin)
  await page.locator('.sender-card input[type=file]').evaluate(input => {
    const files = new DataTransfer()
    files.items.add(new File([new Uint8Array(50 * 1048576 + 1)], 'large.png', { type: 'image/png' }))
    ;(input as HTMLInputElement).files = files.files
    input.dispatchEvent(new Event('change'))
  })
  await expect(page.locator('.upload-status')).toContainText('Not enough storage')
  await expect(page.locator('.sender-attachment img')).toHaveCount(0)
  expect(requests).toEqual([50 * 1048576 + 1])
})

test('the composer warns only beyond 64 KiB of UTF-8 and preserves the complete draft', { tag: '@responsive' }, async ({ page, vista }) => {
  await page.goto(vista.origin)
  const text = '界'.repeat(21845) + 'x', input = page.locator('.sender-card textarea')
  await input.fill(text)
  const hint = page.locator('.message-size-hint')
  await expect(hint).toHaveCount(0)
  await input.fill(text + ' ')
  await expect(hint).toContainText('message.txt')
  await expect(input).toHaveValue(text + ' ')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await input.fill('Short again')
  await expect(hint).toHaveCount(0)
})

test('edit and withdrawal restore the full message, not the automatic attachment or its history excerpt', async ({ page, vista }) => {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const root = `/sessions/${session.id}`
  const name = 'message.txt'
  const ref = await vista.api(`${root}/resources?attachment=1&name=${name}`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'excerpt',
  })
  const { message } = await vista.api(`${root}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Short excerpt', images: [{ ...ref, referenceOnly: true }] }) })
  await expect.poll(async () => (await vista.api('/sessions')).find((s: { id: string }) => s.id === session.id).executing).toBe(false)
  const full = 'Original message. '.repeat(8000)
  const attachment = { ...ref, messageText: true, bytes: Buffer.byteLength(full) }
  const base = `${vista.origin}/api${root}/messages/${message.id}`
  await page.route(`${base}/attachments`, route => route.fulfill({ json: [attachment] }))
  for (const action of ['draft', 'revert']) await page.route(`${base}/${action}`, async route => {
    const response = await route.fetch()
    const value = await response.json()
    await route.fulfill({ response, json: { ...value, message: { ...value.message, content: full }, images: [attachment] } })
  })
  const downloads: string[] = []
  page.on('request', r => { if (r.url().endsWith(ref.hash)) downloads.push(r.url()) })
  await page.goto(vista.origin + root)
  const user = page.locator('article.user'), input = page.locator('.sender-card textarea')
  await expect(user.locator('.message-file')).toContainText('Full message')
  await user.hover()
  await user.getByRole('button', { name: 'Edit message', exact: true }).click()
  await expect(input).toHaveValue(full)
  await expect(page.locator('.sender-attachment')).toHaveCount(0)
  await page.getByRole('button', { name: 'Cancel editing' }).click()
  await user.hover()
  await user.getByRole('button', { name: 'Withdraw message' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Withdraw message' }).click()
  await expect(input).toHaveValue(full)
  await expect(page.locator('.sender-attachment')).toHaveCount(0)
  expect(downloads).toEqual([])
})
