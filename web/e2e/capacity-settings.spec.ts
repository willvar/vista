import { openAboutAdvanced } from './settings-navigation'
import { test, expect } from './fixtures'

test('selecting custom without changing limits survives background metrics and configuration updates', async ({ page, vista }) => {
  await page.goto(vista.origin + '/settings')
  const metrics = page.waitForResponse(response => new URL(response.url()).pathname === '/api/events' && new URL(response.url()).searchParams.get('metrics') === '1')
  await page.locator('.settings-nav').getByRole('link', { name: 'About Vista', exact: true }).click()
  await metrics
  await openAboutAdvanced(page, 'Memory and capacity')
  const region = page.getByRole('region', { name: 'Memory and capacity', exact: true })
  const save = page.locator('.about-advanced-modal .ui-modal-footer').getByRole('button', { name: 'Save changes', exact: true })
  await expect(region.getByRole('status')).toContainText('/ 2048 MiB')
  await region.getByRole('combobox', { name: 'Capacity preset', exact: true }).click()
  await page.locator('.ui-select-dropdown:visible .ui-select-item-option').filter({ hasText: /^Custom$/ }).click()
  const budget = region.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })
  await expect(budget).toHaveValue('2048')
  // Leave the editor untouched through the next five-second metrics push.
  await page.waitForTimeout(6_000)
  await expect(budget).toHaveValue('2048')
  await expect(save).toBeDisabled()
  expect(await vista.api('/memory-config')).toEqual({ budgetMiB: 2048, workerMiB: 1024, concurrentRuns: 4, backgroundJobsPerSession: 4 })
  await vista.api('/memory-config', { method: 'PUT', body: JSON.stringify({ budgetMiB: 4096, workerMiB: 2048, concurrentRuns: 8 }) })
  await expect(region.getByRole('status')).toContainText('/ 4096 MiB')
  await expect(budget).toHaveValue('2048')
  await expect(region.getByRole('spinbutton', { name: 'Per-conversation limit (MiB)', exact: true })).toHaveValue('1024')
  await expect(region.getByRole('spinbutton', { name: 'Active conversation limit', exact: true })).toHaveValue('4')
  await expect(save).toBeEnabled()
  await save.click()
  await expect(save).not.toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  await expect(region.getByRole('spinbutton', { name: 'Per-conversation limit (MiB)', exact: true })).toHaveValue('1024')
  expect(await vista.api('/memory-config')).toEqual({ budgetMiB: 2048, workerMiB: 1024, concurrentRuns: 4, backgroundJobsPerSession: 4 })
})

test('capacity presets and custom limits save, synchronize and preserve an unsaved editor @responsive', async ({ page, vista }, testInfo) => {
  await page.goto(vista.origin + '/settings/about')
  await openAboutAdvanced(page, 'Memory and capacity')
  const region = page.getByRole('region', { name: 'Memory and capacity', exact: true })
  const save = page.locator('.about-advanced-modal .ui-modal-footer').getByRole('button', { name: 'Save changes', exact: true })
  const choose = async (label: string) => {
    await region.getByRole('combobox', { name: 'Capacity preset', exact: true }).click()
    await page.locator('.ui-select-dropdown:visible .ui-select-item-option').filter({ hasText: new RegExp('^' + label + '$') }).click()
  }
  await expect(region.getByRole('status')).toContainText('/ 2048 MiB')
  await expect(save).toBeDisabled()
  await choose('1 GiB')
  await expect(region.getByRole('spinbutton', { name: 'Per-conversation limit (MiB)', exact: true })).toHaveValue('768')
  await save.click()
  await expect(save).not.toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  expect(await vista.api('/memory-config')).toEqual({ budgetMiB: 1024, workerMiB: 768, concurrentRuns: 2, backgroundJobsPerSession: 4 })
  await choose('Custom')
  const budget = region.getByRole('spinbutton', { name: 'Memory budget (MiB)', exact: true })
  const worker = region.getByRole('spinbutton', { name: 'Per-conversation limit (MiB)', exact: true })
  const concurrent = region.getByRole('spinbutton', { name: 'Active conversation limit', exact: true })
  await budget.fill('3072')
  await worker.fill('1536')
  await concurrent.fill('3')
  const jobs=region.getByRole('spinbutton',{name:'Background processes per conversation',exact:true})
  await expect(jobs).toHaveValue('4')
  await jobs.fill('0')
  await expect(jobs).toHaveAttribute('aria-invalid','true')
  await save.click()
  expect(await vista.api('/memory-config')).toEqual({budgetMiB:1024,workerMiB:768,concurrentRuns:2,backgroundJobsPerSession:4})
  await expect(jobs).toHaveValue('0')
  await jobs.fill('7')
  // Another client commits a different budget. Usage must update over the shared
  // stream while the editor keeps all three of this client's pending values.
  await vista.api('/memory-config', { method: 'PUT', body: JSON.stringify({ budgetMiB: 4096, workerMiB: 2048, concurrentRuns: 8 }) })
  await expect(region.getByRole('status')).toContainText('/ 4096 MiB')
  await expect(budget).toHaveValue('3072')
  await expect(worker).toHaveValue('1536')
  await expect(concurrent).toHaveValue('3')
  await expect(jobs).toHaveValue('7')
  await save.click()
  await expect(save).not.toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  expect(await vista.api('/memory-config')).toEqual({ budgetMiB: 3072, workerMiB: 1536, concurrentRuns: 3, backgroundJobsPerSession: 7 })
  await page.reload()
  await openAboutAdvanced(page, 'Memory and capacity')
  await expect(budget).toHaveValue('3072')
  await expect(concurrent).toHaveValue('3')
  await expect(jobs).toHaveValue('7')
  await region.scrollIntoViewIfNeeded()
  const bounds = await region.evaluate(element => {
    const rect = element.getBoundingClientRect()
    return { left: rect.left, right: rect.right, width: innerWidth, overflow: element.scrollWidth - element.clientWidth }
  })
  expect(bounds.left).toBeGreaterThanOrEqual(0)
  expect(bounds.right).toBeLessThanOrEqual(bounds.width)
  expect(bounds.overflow).toBeLessThanOrEqual(2)
  await page.screenshot({ path: testInfo.outputPath('capacity-settings.png'), animations: 'disabled' })
  // A pristine custom configuration still follows another client's changes.
  await vista.api('/memory-config', { method: 'PUT', body: JSON.stringify({ budgetMiB: 1024, workerMiB: 768, concurrentRuns: 2 }) })
  await expect(region.getByRole('status')).toContainText('/ 1024 MiB')
  await expect(worker).toHaveValue('768')
  await expect(budget).toHaveValue('1024')
  await expect(save).toBeDisabled()
  await openAboutAdvanced(page, 'Service configuration')
  const service = page.getByRole('region', { name: 'Service configuration', exact: true })
  const port = service.getByRole('spinbutton', { name: 'Listening port', exact: true })
  const nextPort = String(Number(await port.inputValue()) === 65535 ? 65534 : Number(await port.inputValue()) + 1)
  await port.fill(nextPort)
  await save.click()
  const confirmation = page.getByRole('dialog', { name: 'Save and restart', exact: true })
  await expect(confirmation).toBeVisible()
  await expect(page.locator('.about-advanced-modal .ui-modal-close:visible, .about-advanced-modal .ui-modal-back:visible')).toBeDisabled()
  await page.locator('.ui-modal-wrap:visible').last().click({ position: { x: 5, y: 5 } })
  await expect(confirmation).toBeHidden()
  await expect(page.locator('.about-advanced-modal')).toBeVisible()
  await expect(port).toHaveValue(nextPort)
})

test('active conversation limit explains background work without limiting open conversations @responsive', async ({ page, vista }, testInfo) => {
  const cases = [
    {
      language: 'en', settings: 'Advanced settings', capacity: 'Memory and capacity', label: 'Active conversation limit',
      hint: 'Counts conversations with running tasks or background activity. Idle conversations do not count; each conversation counts once. This does not limit how many conversations you can open.',
    },
    {
      language: 'zh-CN', settings: '高级设置', capacity: '内存与容量', label: '同时工作会话上限',
      hint: '只统计有执行任务或后台活动的会话；空闲会话不计入，同一会话只计一次。不限制打开的会话总数。',
    },
  ]
  await page.goto(vista.origin + '/settings/about')
  for (const labels of cases) {
    await page.evaluate(language => localStorage.setItem('vista-language', language), labels.language)
    await page.goto(vista.origin + '/settings/about')
    await page.locator('.settings-page').getByRole('button', { name: labels.settings, exact: true }).click()
    const narrow = page.viewportSize()!.width <= 830
    const settings = page.getByRole('dialog', { name: labels.settings, exact: true })
    await settings.getByRole(narrow ? 'button' : 'tab', { name: labels.capacity, exact: true }).click()
    const dialog = page.getByRole('dialog', { name: narrow ? labels.capacity : labels.settings, exact: true })
    const region = dialog.getByRole('region', { name: labels.capacity, exact: true })
    const limit = region.getByRole('spinbutton', { name: labels.label, exact: true })
    await expect(limit).toHaveValue('4')
    await expect(limit).toHaveAccessibleDescription(labels.hint)
    await expect(region.getByText(labels.hint, { exact: true })).toBeVisible()
    await region.getByText(labels.hint, { exact: true }).scrollIntoViewIfNeeded()
    expect(await vista.api('/memory-config')).toMatchObject({ concurrentRuns: 4 })
    const bounds = await region.evaluate(element => {
      const rect = element.getBoundingClientRect()
      return { left: rect.left, right: rect.right, width: innerWidth, overflow: element.scrollWidth - element.clientWidth }
    })
    expect(bounds.left).toBeGreaterThanOrEqual(0)
    expect(bounds.right).toBeLessThanOrEqual(bounds.width)
    expect(bounds.overflow).toBeLessThanOrEqual(2)
    await page.screenshot({ path: testInfo.outputPath(`capacity-limit-${labels.language}.png`), animations: 'disabled' })
  }
})
