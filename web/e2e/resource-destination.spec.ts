import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test, expect } from './fixtures'
import { installMockStateStream, notifyState } from './state-stream-fixture'
import type { Locator, Page } from '@playwright/test'

test.use({ imageModel: true })
const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lN8AAAAASUVORK5CYII=', 'base64')

async function storageFixture() {
 const binary = process.env.VISTA_E2E_STORAGE_FIXTURE
 if (!binary) throw new Error('Storage fixture was not prepared by the shared E2E setup')
 const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] })
 const line = createInterface({ input: child.stdout })
 const value = await Promise.race([
  once(line, 'line').then(([text]) => JSON.parse(text) as { endpoint: string; control: string }),
  once(child, 'exit').then(() => { throw new Error('Storage fixture exited before readiness') }),
 ])
 line.close()
 return {
  ...value,
  async controlRequest(path: string) { const result = await fetch(value.control + path, { method: 'POST' }); if (!result.ok) throw new Error('Storage fixture control failed'); return path === '/status' ? result.json() : undefined },
  async stop() {
   if (child.exitCode !== null || child.signalCode) return
   const exited = once(child, 'exit')
   child.stdin.end()
   const timer = setTimeout(() => child.kill('SIGKILL'), 1500)
   try { await exited } finally { clearTimeout(timer) }
  },
 }
}
const addLabel = 'Add storage configuration'
const editLabel = 'Edit storage configuration'
const saved = 'Save configuration'
const storageLocation = 'Storage location'
const localStorage = 'Local storage'
const check = 'Test connection'
const checked = 'Storage read, write and deletion checks passed.'
const primary = 'Media archive'
const spare = 'Spare storage'
const credentials = { accessKey: 'fixture-access', secretKey: 'fixture-secret' }

async function fillPreset(page: Page, name: string, endpoint: string, prefix = '') {
 await page.getByRole('button', { name: addLabel, exact: true }).click()
 return fillPresetFields(page.getByRole('dialog', { name: addLabel }), name, endpoint, prefix)
}
async function fillPresetFields(dialog: Locator, name: string, endpoint: string, prefix = '') {
 await dialog.getByLabel('Profile name', { exact: true }).fill(name)
 await dialog.getByLabel('Service endpoint', { exact: true }).fill(endpoint)
 await dialog.getByLabel('Bucket', { exact: true }).fill('resources')
 await dialog.getByLabel('Region (optional)', { exact: true }).fill('us-east-1')
 await dialog.getByLabel('Storage prefix (optional)', { exact: true }).fill(prefix)
 await dialog.getByLabel('Access key', { exact: true }).fill(credentials.accessKey)
 await dialog.getByLabel('Secret key', { exact: true }).fill(credentials.secretKey)
 return dialog
}
async function savePreset(dialog: Awaited<ReturnType<typeof fillPreset>>) {
 await dialog.getByRole('button', { name: saved, exact: true }).click()
 await expect(dialog).toBeHidden()
}
function locations(page: Page) { return page.locator('.storage-destination').getByRole('combobox', { name: storageLocation, exact: true }) }
function locationLabel(name: string, inUse = false) {
 return (name === localStorage ? name : `${name} · DOFS`) + (inUse ? ' · In use' : '')
}
async function expectActiveStorage(page: Page, name: string) {
 await expect(locations(page)).toHaveValue(locationLabel(name, true))
 await expect(page.locator('.storage-location-select').getByText('In use', { exact: true })).toBeVisible()
}
async function chooseStorage(page: Page, name: string, byKeyboard = false) {
 const before = page.url(), combo = locations(page)
 await expect(combo).toBeEnabled()
 await combo.click()
 const option = page.getByRole('option', { name: locationLabel(name), exact: true })
 if (byKeyboard) {
  const current = page.getByRole('option', { selected: true })
  await expect(current).toBeVisible()
  await expect(combo).toHaveAttribute('aria-activedescendant', (await current.getAttribute('id'))!)
  await combo.press('ArrowUp')
  await expect(combo).toHaveAttribute('aria-activedescendant', (await option.getAttribute('id'))!)
  await combo.press('Enter')
 } else await option.click()
 await expect(combo).toHaveValue(locationLabel(name))
 // Choosing an option is an inline draft, not a dialog or navigation.
 await expect(page).toHaveURL(before)
 await expect(page.locator('.storage-selection')).toContainText('Conversations keep reading and writing')
}
async function switchStorage(page: Page, name: string, byKeyboard = false) {
 await chooseStorage(page, name, byKeyboard)
 const sent = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/resource-storage' && request.postDataJSON().action === 'migrate')
 await page.locator('.storage-selection').getByRole('button', { name: 'Save changes', exact: true }).click()
 if (name === 'Local storage') expect((await sent).postDataJSON().presetId).toBe('')
 else await sent
 await expect(page.locator('.storage-selection')).toHaveCount(0)
}

test('the storage type editor restores its route without changing the active location', { tag: '@responsive' }, async ({ page, vista }) => {
 const parent = vista.origin + '/settings/storage'
 await page.goto(parent + '?layer=storage-config%3A')
 const dialog = page.getByRole('dialog', { name: addLabel, exact: true })
 const type = dialog.getByRole('combobox', { name: 'Storage type', exact: true })
 async function checkEditor() {
  await expect(dialog).toBeVisible()
  await expect.poll(() => dialog.evaluate(el => el.contains(el.ownerDocument.activeElement))).toBe(true)
  await expect(type).toHaveValue('DOFS')
  await type.click()
  await expect(page.getByRole('option')).toHaveText(['DOFS'])
  await page.getByRole('option', { name: 'DOFS', exact: true }).click()
  await expect(dialog.getByLabel('Bucket', { exact: true })).toBeEditable()
 }
 await checkEditor()
 await page.reload()
 await checkEditor()
 // A direct link dismisses to Storage instead of navigating away.
 await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
 await expect(page).toHaveURL(parent)
 await expectActiveStorage(page, localStorage)
 const add = page.locator('.workspace-modal-header .ui-modal-header-actions').getByRole('button', { name: addLabel, exact: true })
 await expect(add).toBeVisible()
 await expect(page.locator('.resource-storage-settings').getByRole('button', { name: addLabel, exact: true })).toHaveCount(0)
 await add.click()
 await checkEditor()
 await page.goBack()
 await expect(dialog).toBeHidden()
 await expect(page).toHaveURL(parent)
 await page.goForward()
 await checkEditor()
 const status = await vista.api('/resource-storage')
 expect(status.config.activePresetId).toBe('')
 expect(status.config.presets).toEqual([])
 expect(status.config.migration).toBeUndefined()
})

test('selecting storage preserves a pending choice but never applies it on an updated revision', { tag: '@responsive' }, async ({ page, vista }) => {
 const service = await storageFixture()
 try {
  const location = '/resource-storage'
  const initial = await vista.api(location)
  await vista.api(location, { method: 'POST', body: JSON.stringify({ action: 'save', revision: initial.config.revision, config: { name: primary, endpoint: service.endpoint, bucket: 'resources', region: 'us-east-1', ...credentials } }) })
  await page.goto(vista.origin + '/settings/storage')
  const writes: string[] = []
  page.on('request', request => {
   if (request.method() === 'POST' && new URL(request.url()).pathname === '/api' + location) writes.push(request.postDataJSON().action)
  })
  await chooseStorage(page, primary)
  // The check mark follows the draft, but the in-use badge stays on the source.
  await expect(page.locator('.storage-location-select').getByText('In use', { exact: true })).toHaveCount(0)
  await locations(page).click()
  const source = page.getByRole('option', { name: locationLabel(localStorage, true), exact: true })
  await expect(source).toBeVisible()
  await expect(source.getByText('In use', { exact: true })).toBeVisible()
  await expect(source).toHaveAttribute('aria-selected', 'false')
  await expect(page.getByRole('option', { name: locationLabel(primary), exact: true })).toHaveAttribute('aria-selected', 'true')
  await locations(page).press('Escape')
  await expect(locations(page)).toHaveAttribute('aria-expanded', 'false')
  const before = await vista.api(location)
  expect(before.config.activePresetId).toBe('')
  expect(before.config.migration).toBeUndefined()
  await vista.api(location, { method: 'POST', body: JSON.stringify({ action: 'save', revision: before.config.revision, config: { name: spare, endpoint: service.endpoint, bucket: 'resources', prefix: 'other', region: 'us-east-1', ...credentials } }) })
  const inline = page.locator('.storage-selection')
  await expect(inline.getByRole('alert')).toBeVisible()
  await expect(locations(page)).toHaveValue(locationLabel(primary))
  await expect(locations(page)).toBeDisabled()
  await expect(inline.getByRole('button', { name: 'Save changes', exact: true })).toHaveCount(0)
  await inline.getByRole('button', { name: 'Reload current values', exact: true }).click()
  await expectActiveStorage(page, localStorage)
  await chooseStorage(page, spare)
  await inline.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expectActiveStorage(page, localStorage)
  expect(writes).toEqual([])
  expect((await vista.api(location)).config.migration).toBeUndefined()
 } finally { await service.stop() }
})

test('an intermediate connection check snapshot does not invalidate a DOFS draft', async ({ page, vista }) => {
 test.setTimeout(45_000)
 const service = await storageFixture()
 try {
  await installMockStateStream(page)
  await page.goto(vista.origin + '/settings/storage')
  const progress = page.locator('.storage-progress')
  await expect(progress).toHaveCount(0)
  const editor = await fillPreset(page, primary, service.endpoint)
  await service.controlRequest('/hold-check')
  await editor.getByRole('button', { name: check, exact: true }).click()
  await expect.poll(async () => (await service.controlRequest('/status')).blocked).toBeGreaterThan(0)
  const during = await vista.api('/resource-storage')
  // Deliver a background update with the actual configuration read during the probe.
  await notifyState(page, ['storage'], { storage: { ...during, action: 'scan', phase: 'running' } })
  await expect(progress).toBeVisible()
  await service.controlRequest('/release')
  await expect(editor.getByText(checked, { exact: true })).toBeVisible()
  await expect(editor.getByRole('button', { name: saved, exact: true })).toBeEnabled()
  await savePreset(editor)
  await expect(page.locator('.storage-preset')).toContainText(primary)
 } finally {
  await service.controlRequest('/release').catch(() => undefined)
  await service.stop()
 }
})

test('storage migration keeps conversations active, follows new originals and reclaims copies @responsive', async ({ page, vista }, info) => {
 test.setTimeout(60_000)
 const service = await storageFixture()
 try {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const upload = async (name: string, body: Buffer) => vista.api(`/sessions/${session.id}/resources?name=${name}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: new Uint8Array(body) })
  const first = await upload('first.png', original)
  let browserReads = 0
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/resource-storage' && request.method() === 'GET') browserReads++ })
  await page.goto(vista.origin + '/settings/storage')
  const empty = page.locator('.storage-presets .ui-empty')
  await expect(empty).toHaveText('No storage configurations yet. Use + in the upper right to add one.')
  await expect(empty.locator('.ui-empty-image')).toBeVisible()
  await expectActiveStorage(page, localStorage)
  await expect(page.getByText('Current storage: Local storage', { exact: true })).toHaveCount(0)
  await locations(page).click()
  await expect(page.getByRole('option')).toHaveCount(1)
  await page.getByRole('option', { name: locationLabel(localStorage, true), exact: true }).click()
  await expect(page.locator('.storage-selection')).toHaveCount(0)
  const editor = await fillPreset(page, primary, service.endpoint)
  await editor.getByRole('button', { name: check, exact: true }).click()
  await expect(editor.getByText(checked, { exact: true })).toBeVisible()
  expect((await vista.api('/resource-storage')).config.presets).toEqual([])
  await savePreset(editor)
  await expect(empty).toHaveCount(0)
  await savePreset(await fillPreset(page, spare, service.endpoint, 'spare'))
  const row = (name: string) => page.locator('.storage-preset').filter({ hasText: name })
  await expect(row(primary)).toContainText('DOFS')
  await expect(row(primary)).not.toContainText('resources')
  const preconfigured = await vista.api('/resource-storage')
  expect(preconfigured.config.presets.map((preset: { name: string }) => preset.name)).toEqual([primary, spare])
  expect(preconfigured.config.migration).toBeUndefined()
  expect(preconfigured.config.activePresetId).toBe('')
  await expectActiveStorage(page, localStorage)
  await row(primary).getByRole('button', { name: 'Edit', exact: true }).click()
  const savedEditor = page.getByRole('dialog', { name: editLabel })
  await expect(savedEditor.getByRole('combobox', { name: 'Storage type', exact: true })).toBeDisabled()
  await expect(savedEditor.getByLabel('Secret key', { exact: true })).toHaveValue('')
  await savedEditor.getByRole('button', { name: check, exact: true }).click()
  await expect(savedEditor.getByText(checked, { exact: true })).toBeVisible()
  const save = savedEditor.getByRole('button', { name: saved, exact: true })
  await expect(save).toBeDisabled()
  const region = savedEditor.getByLabel('Region (optional)', { exact: true })
  const originalRegion = await region.inputValue()
  await region.fill(originalRegion === 'us-west-2' ? 'us-east-1' : 'us-west-2')
  await expect(savedEditor.getByText(checked, { exact: true })).toHaveCount(0)
  await savedEditor.getByRole('button', { name: check, exact: true }).click()
  await expect(savedEditor.getByText(checked, { exact: true })).toBeVisible()
  await expect(save).toBeEnabled()
  await region.fill(originalRegion)
  await expect(save).toBeDisabled()
  await page.goBack()
  await expect(savedEditor).toBeHidden()
  await service.controlRequest('/hold')
  await switchStorage(page, primary)
  await expect.poll(async () => (await service.controlRequest('/status')).blocked).toBeGreaterThan(0)
  await expect(page.locator('.storage-migration')).toContainText('Synchronizing resources')
  await expect(locations(page)).toBeDisabled()
  await expect(page.locator('.workspace-modal-header .ui-modal-header-actions').getByRole('button', { name: addLabel, exact: true })).toBeDisabled()
  await expectActiveStorage(page, localStorage)
  const secondBytes = Buffer.concat([original, Buffer.from('additional immutable bytes')])
  const second = await upload('second.png', secondBytes)
  const sourceRead = await page.request.get(vista.origin + `/api/sessions/${session.id}/resources/${first.hash}`)
  expect(await sourceRead.body()).toEqual(original)
  await service.controlRequest('/release')
  await expectActiveStorage(page, primary)
  const capacity = page.locator('.storage-capacity')
  await expect(capacity.getByText('Resource capacity limit: No limit', { exact: true })).toBeVisible()
  await expect(capacity.getByText('Actual storage still depends on the storage service and local staging space.', { exact: true })).toBeVisible()
  await locations(page).click()
  await expect(page.getByRole('option', { name: locationLabel(primary, true), exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('option', { name: locationLabel(localStorage), exact: true })).toBeVisible()
  await locations(page).press('Escape')
  await expect(locations(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(row(primary).getByRole('button', { name: 'Delete', exact: true })).toBeDisabled()
  await expect(page.locator('.storage-migration')).toHaveCount(0)
  const status = await vista.api('/resource-storage')
  expect(status.config.migration.phase).toBe('complete')
  expect(JSON.stringify(status)).not.toContain('fixture-secret')
  expect(JSON.stringify(status)).not.toContain('masterKey')
  for (const [ref, bytes] of [[first, original], [second, secondBytes]] as const) {
   const response = await page.request.get(vista.origin + `/api/sessions/${session.id}/resources/${ref.hash}`)
   expect(response.status()).toBe(200)
   expect(await response.body()).toEqual(bytes)
  }
  const clean = page.getByRole('button', { name: 'Clean unreferenced resources', exact: true })
  await expect(page.locator('.storage-card').first()).toContainText('2 files')
  await expect(page.locator('.storage-card').nth(2)).toContainText('0 files')
  await expect(clean).toBeDisabled()
  await expect(page.locator('.resource-storage-settings')).toContainText('no longer referenced by any session or draft')
  // A new output after cutover uses object storage and must be included when
  // moving back to local; the retained original hashes/ownership never change.
  const produced = await upload('produced.png', Buffer.concat([original, Buffer.from('produced after cutover')]))
  await switchStorage(page, spare)
  await expectActiveStorage(page, spare)
  await row(primary).getByRole('button', { name: 'Delete', exact: true }).click()
  const removal = page.getByRole('dialog', { name: 'Delete', exact: true })
  await expect(removal).toContainText('This does not delete stored resources.')
  await removal.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row(primary)).toHaveCount(0)
  await switchStorage(page, localStorage, info.project.name === 'desktop')
  await expectActiveStorage(page, localStorage)
  expect((await vista.api('/resource-storage')).config.activePresetId).toBe('')
  const restored = await page.request.get(vista.origin + `/api/sessions/${session.id}/resources/${produced.hash}`)
  expect(restored.status()).toBe(200)
  expect(await restored.body()).toEqual(Buffer.concat([original, Buffer.from('produced after cutover')]))
  // The two remote locations must actually be empty, not just hidden from the cards.
  await expect.poll(async () => (await service.controlRequest('/status')).objects).toBe(0)
  await expect(page.locator('.storage-card').first()).toContainText('3 files')
  await expect(clean).toBeDisabled()
  expect(browserReads).toBeLessThanOrEqual(1)
  const layout = await page.locator('.resource-storage-settings').evaluate(element => ({ overflow: element.scrollWidth - element.clientWidth }))
  expect(layout.overflow).toBeLessThanOrEqual(2)
 } finally { await service.stop() }
})

test('storage migration failure can retry or cancel without changing the source @responsive', async ({ page, vista }) => {
 test.setTimeout(60_000)
 const service = await storageFixture()
 try {
  const session = await vista.api('/sessions', { method: 'POST', body: '{}' })
  const ref = await vista.api(`/sessions/${session.id}/resources?name=source.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: original })
  await page.goto(vista.origin + '/settings/storage')
  await savePreset(await fillPreset(page, primary, service.endpoint))
  await service.controlRequest('/deny')
  await switchStorage(page, primary)
  await expect(page.locator('.storage-migration')).toContainText('Synchronization stopped')
  await expectActiveStorage(page, localStorage)
  const response = await page.request.get(vista.origin + `/api/sessions/${session.id}/resources/${ref.hash}`)
  expect(await response.body()).toEqual(original)
  await service.controlRequest('/allow')
  await service.controlRequest('/hold')
  await page.locator('.storage-destination').getByRole('button', { name: 'Retry', exact: true }).click()
  await expect.poll(async () => (await service.controlRequest('/status')).blocked).toBeGreaterThan(0)
  await page.locator('.storage-destination').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('.storage-migration')).toHaveCount(0)
  await expectActiveStorage(page, localStorage)
  await service.controlRequest('/release')
  await expect.poll(async () => (await service.controlRequest('/status')).objects).toBe(0)
  await expect(page.locator('.storage-card').nth(2)).toContainText('0 files')
  await expect(page.getByRole('button', { name: 'Clean unreferenced resources', exact: true })).toBeDisabled()
  const retained = await page.request.get(vista.origin + `/api/sessions/${session.id}/resources/${ref.hash}`)
  expect(await retained.body()).toEqual(original)
  expect((await vista.api('/resource-storage')).config.migration.phase).toBe('cancelled')
 } finally { await service.stop() }
})

test('storage form refreshes pristine editors but keeps drafts after another client changes a configuration @responsive', async ({ page, vista }) => {
 const service = await storageFixture()
 try {
  await page.goto(vista.origin + '/settings/storage')
  await page.getByRole('button', { name: addLabel, exact: true }).click()
  const pristine = page.getByRole('dialog', { name: addLabel })
  const profileName = pristine.getByLabel('Profile name', { exact: true })
  await expect(profileName).toBeEditable()
  await profileName.focus()
  const initial = await vista.api('/resource-storage')
  await vista.api('/resource-storage', { method: 'POST', body: JSON.stringify({ action: 'save', revision: initial.config.revision, config: { name: spare, endpoint: service.endpoint, bucket: 'resources', region: 'us-east-1', ...credentials } }) })
  await expect(page.locator('.storage-preset').filter({ hasText: spare })).toHaveCount(1)
  await expect(profileName).toBeEditable()
  await expect(profileName).toBeFocused()
  const editor = await fillPresetFields(pristine, primary, service.endpoint)
  await editor.getByLabel('Bucket', { exact: true }).fill('unsaved-bucket')
  await expect(editor.getByRole('button', { name: saved, exact: true })).toBeEnabled()
  const status = await vista.api('/resource-storage')
  await vista.api('/resource-storage', { method: 'POST', body: JSON.stringify({ action: 'save', revision: status.config.revision, config: { name: 'Another configuration', endpoint: service.endpoint, bucket: 'resources', prefix: 'other', region: 'us-east-1', ...credentials } }) })
  await expect(editor.getByLabel('Bucket', { exact: true })).toHaveValue('unsaved-bucket')
  await expect(editor.getByRole('button', { name: saved, exact: true })).toBeDisabled()
  await editor.getByRole('button', { name: 'Reload current values', exact: true }).click()
  await page.getByRole('dialog', { name: 'Discard unsaved changes', exact: true }).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(editor.getByLabel('Bucket', { exact: true })).toHaveValue('unsaved-bucket')
 } finally { await service.stop() }
})
