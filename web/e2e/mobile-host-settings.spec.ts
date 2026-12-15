import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

async function serveAs(page: Page, origin: string, host: 'ios-app' | 'android-app') {
  // Only substitute the boot document. The Go tests cover the actual host-specific API contracts.
  await page.route(`${origin}/settings/**`, async route => {
    const response = await route.fetch()
    const html = (await response.text()).replace('data-vista-host="service"', `data-vista-host="${host}"`)
    await route.fulfill({ response, body: html })
  })
}

test('iOS restores old MCP links as an explanation without mounting the editor @responsive', async ({ page, vista }) => {
  await serveAs(page, vista.origin, 'ios-app')
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/mcp-')) requests.push(path)
  })
  await page.goto(`${vista.origin}/settings/general`)
  await expect(page.locator('.settings-page')).toBeVisible()
  await page.goto(`${vista.origin}/settings/mcp?layer=mcp-editor:`)
  const unsupported = page.getByText('The iOS app does not support MCP extensions, including remote HTTP servers.', { exact: true })
  await expect(unsupported).toBeVisible()
  await expect(page).toHaveURL(`${vista.origin}/settings/mcp`)
  await expect(page.locator('.settings-nav a[href="/settings/mcp"]')).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: /add MCP/i })).toHaveCount(0)
  await page.reload()
  await expect(unsupported).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(`${vista.origin}/settings/general`)
  await page.goForward()
  await expect(unsupported).toBeVisible()
  expect(requests).toEqual([])
})

test('iOS edits only app-wide capacity and saves a budget below the old Worker limit @responsive', async ({ page, vista }) => {
  await serveAs(page, vista.origin, 'ios-app')
  let sent: unknown
  await page.route(`${vista.origin}/api/memory-config`, async route => {
    if (route.request().method() !== 'PUT') return route.fallback()
    sent = route.request().postDataJSON()
    // Let the ordinary service persist the same effective configuration as the iOS handler.
    const response = await route.fetch({ postData: { ...(sent as object), workerMiB: 512, backgroundJobsPerSession: 4 } })
    await route.fulfill({ response })
  })
  await page.goto(`${vista.origin}/settings/about?layer=advanced:&layer=advanced-section:capacity`)
  const capacity = page.locator('.about-advanced-modal .memory-settings')
  const budget = capacity.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })
  await expect(budget).toHaveValue('2048')
  await expect(capacity.getByRole('spinbutton', { name: /per-conversation limit|background processes per conversation/i })).toHaveCount(0)
  await budget.fill('512')
  await budget.press('Tab')
  const response = page.waitForResponse(value => value.url().endsWith('/api/memory-config') && value.request().method() === 'PUT')
  await page.locator('.about-advanced-modal').getByRole('button', { name: 'Save changes', exact: true }).click()
  expect((await response).ok()).toBe(true)
  expect(sent).toEqual({ budgetMiB: 512, concurrentRuns: 4 })
  await page.reload()
  await expect(budget).toHaveValue('512')
})

for (const [host, copy] of [
  ['ios-app', /Tasks may miss their scheduled time when you lock the device or leave Vista/],
  ['android-app', /If you or Android stop the Vista service, tasks do not run while it is stopped/],
] as const) {
  test(`${host} explains when local schedules can run in the list and editor @responsive`, async ({ page, vista }) => {
    await serveAs(page, vista.origin, host)
    await page.goto(`${vista.origin}/settings/schedules`)
    await expect(page.locator('.schedules-content').getByText(copy)).toBeVisible()
    await page.getByRole('button', { name: 'New scheduled task', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'New scheduled task', exact: true })
    await expect(editor.getByText(copy)).toBeVisible()
    await editor.getByLabel('Task name').click()
    await expect(editor.getByLabel('Task name')).toBeFocused()
    await page.reload()
    await expect(editor.getByText(copy)).toBeVisible()
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page).toHaveURL(`${vista.origin}/settings/schedules`)
  })
}

test('iOS offers local-network guidance without issuing a connection check @responsive', async ({ page, vista }) => {
  await serveAs(page, vista.origin, 'ios-app')
  let checks = 0
  page.on('request', request => { if (request.url().endsWith('/api/network-check')) checks++ })
  await page.goto(`${vista.origin}/settings/network`)
  await page.getByRole('button', { name: 'Add proxy profile', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Add proxy profile', exact: true }).locator('.network-check')
  await expect(panel.getByText(/If the service or proxy is on your local network/)).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Check connection', exact: true })).toBeVisible()
  expect(checks).toBe(0)
})
