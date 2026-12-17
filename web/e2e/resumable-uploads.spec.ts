import { createHash } from 'node:crypto'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { openSettingsSection } from './settings-navigation'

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

// Only the selected PATCH is stopped, before it reaches Vista. All status,
// reservation, receipt and content reads use the isolated service.
async function holdChunk(page: Page, offset: number) {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const match = (url: URL) => url.pathname.startsWith(path + '/') && url.searchParams.get('offset') === String(offset)
  await page.route(match, async route => {
    await held
    await route.abort().catch(() => {})
  }, { times: 1 })
  return { release, patch: page.waitForRequest(request => request.method() === 'PATCH' && match(new URL(request.url()))) }
}

const mib = 1048576
async function configureStorage(page: Page, origin: string) {
  // The default fixture already navigates to Home. End that document before
  // counting the single shared stream owned by the new settings document.
  if (page.url() !== 'about:blank') await page.goto('about:blank')
  const requests = { streams: 0, reads: 0 }
  page.on('request', request => {
    const route = new URL(request.url()).pathname
    if (route === '/api/events') requests.streams++
    if (route === '/api/resource-storage' && request.method() === 'GET') requests.reads++
  })
  await page.goto(origin + '/settings/general')
  const ready = page.waitForResponse(response => response.ok() && response.url().endsWith('/api/events/subscriptions') &&
    response.request().postDataJSON().topics.includes('storage'))
  await openSettingsSection(page, 'storage')
  await ready
  const panel = page.locator('.storage-capacity'), usage = panel.locator('dd')
  const firstLimit = panel.getByText(/The first local limit preallocates disk space/)
  await expect(panel.locator('strong')).toHaveText('Resource capacity limit: No limit')
  await expect(panel.getByText('Actual storage still depends on free disk space.', { exact: true })).toBeVisible()
  await expect(usage).toHaveText(['0 B', '0 B'])
  await expect(firstLimit).toHaveCount(0)
  await panel.getByRole('button', { name: 'Change limit' }).click()
  await expect(firstLimit).toBeVisible()
  await expect(firstLimit).toContainText('cannot remove it')
  await expect(panel.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  await panel.getByRole('textbox').fill('3')
  await panel.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.locator('.ui-result-toast:visible')).toHaveText('Capacity updated.')
  await expect(panel.getByText('Resource capacity limit: 3 MiB', { exact: true })).toBeVisible()
  await expect(firstLimit).toHaveCount(0)
  await expect(usage).toHaveText(['3 MiB', '0 B', '0 B'])
  await expect(page.locator('.storage-card').first()).toContainText('0 files')
  expect(requests.streams).toBe(1)
  const initial = { ...requests }
  return { usage, assertShared: () => expect(requests).toEqual(initial) }
}

test('cancel releases the upload and saves concurrent text without sending the attachment', { tag: '@responsive' }, async ({ page, vista }) => {
  await configureStorage(page, vista.origin)
  const methods: string[] = []
  page.on('request', request => { if (request.url().includes(path)) methods.push(request.method()) })
  await page.goto(vista.origin)
  const notice = page.locator('.upload-status'), text = 'Keep the newer draft'
  const { patch, release } = await holdChunk(page, 0)
  try {
    await page.locator('.sender-card input[type=file]').setInputFiles(original)
    await patch
    await expect(notice).toContainText('Uploading 0%')
    expect((await vista.api('/resource-storage')).capacity).toMatchObject({ reservedBytes: 8, availableBytes: 3 * mib - 8 })
    await page.locator('.sender-card textarea').fill(text)
    await notice.getByRole('button', { name: 'Cancel' }).click()
    await expect(notice).toHaveCount(0)
    await expect(page.locator('.sender-attachment')).toHaveCount(0)
    await expect.poll(() => vista.api('/drafts/home')).toMatchObject({ text, images: [] })
    expect((await vista.api('/resource-storage')).capacity).toMatchObject({ reservedBytes: 0, usedBytes: 0, availableBytes: 3 * mib })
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

test('a second tab tracks reserved and used capacity over shared SSE across reload and verified resume', { tag: '@responsive' }, async ({ page, context, vista }) => {
  const observer = await context.newPage()
  const { usage, assertShared } = await configureStorage(observer, vista.origin)
  const buffer = Buffer.concat([Buffer.alloc(mib, 65), Buffer.alloc(mib, 66)])
  const file = { name: 'split.bin', mimeType: 'application/octet-stream', buffer }
  const hash = createHash('sha256').update(buffer).digest('hex')
  const calls: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith(path)) calls.push(request.method() + url.search)
    if (url.pathname.includes('/drafts/home/images/')) calls.push('download')
  })
  await page.goto(vista.origin)
  const input = page.locator('.sender-card input[type=file]'), notice = page.locator('.upload-status')
  const { patch, release } = await holdChunk(page, mib)
  try {
    await input.setInputFiles(file)
    const held = await patch
    await expect(notice).toContainText('Uploading 50%')
    expect((await vista.api('/resource-storage')).capacity).toMatchObject({ usedBytes: 0, reservedBytes: 2 * mib, availableBytes: mib })
    // Continue to check recovery and integrity even on a missing reservation event.
    await expect.soft(usage).toHaveText(['1 MiB', '0 B', '2 MiB'])
    assertShared()
    const checkpoint = await page.evaluate(() => JSON.parse(sessionStorage.getItem('vista-upload:home')!))
    expect(checkpoint).toEqual({ id: new URL(held.url()).pathname.split('/').at(-1), name: file.name, bytes: buffer.length, revision: 0, sha256: hash })
    await page.reload()
  } finally { release() }
  await expect(notice).toContainText('Select the original file')
  await input.setInputFiles({ ...file, buffer: Buffer.alloc(buffer.length, 66) })
  await expect(notice).toContainText('File contents differ')
  expect(calls).toEqual(['POST', 'PATCH?offset=0', `PATCH?offset=${mib}`])
  const resumed = page.waitForResponse(response => response.url().includes(path) && response.request().method() === 'GET')
  await input.setInputFiles(file)
  expect(await (await resumed).json()).toMatchObject({ offset: mib, bytes: buffer.length })
  await expect(notice).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.getItem('vista-upload:home'))).toBeNull()
  expect(await vista.api('/drafts/home')).toMatchObject({ revision: 1, images: [{ name: file.name, hash, bytes: buffer.length, referenceOnly: true }] })
  const download = await page.request.get(`${vista.origin}/api/drafts/home/images/${hash}`)
  expect(download.ok()).toBe(true)
  expect(createHash('sha256').update(await download.body()).digest('hex')).toBe(hash)
  await page.reload()
  await expect(page.locator('.sender-attachment')).toContainText('2048 KiB')
  expect(calls).toEqual(['POST', 'PATCH?offset=0', `PATCH?offset=${mib}`, 'GET', `PATCH?offset=${mib}`, 'POST'])
  expect.soft((await vista.api('/resource-storage')).capacity).toMatchObject({ usedBytes: 2 * mib, reservedBytes: 0, availableBytes: mib })
  await expect(usage).toHaveText(['1 MiB', '2 MiB', '0 B'])
  assertShared()
})
