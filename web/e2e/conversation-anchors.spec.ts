import type { Page } from '@playwright/test'
import { test, expect, type VistaFixture } from './fixtures'

test.use({ replyWithPrompt: true })

async function seedTurns(vista: VistaFixture, count: number) {
  const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: `Anchors ${count}` }) })
  const base = `/sessions/${session.id}`
  for (let i = 1; i <= count; i++) {
    const content = `Anchor turn ${i}: ${'Detailed engineering context for scrolling. '.repeat(8)}`
    await vista.api(`${base}/messages`, { method: 'POST', body: JSON.stringify({ content }) })
    await expect.poll(async () => (await vista.api(`${base}/checkpoint`)).session.executing).toBe(false)
  }
  return session.id as string
}

const systemBack = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('vista:android-back', { cancelable: true })))

test('left anchor dot rail stays hidden on single-turn conversations', { tag: '@desktop-only' }, async ({ page, vista }) => {
  const id = await seedTurns(vista, 1)
  await page.goto(`${vista.origin}/sessions/${id}`)
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown')).toContainText('Anchor turn 1')
  await expect(page.locator('.conversation-anchor-rail')).toHaveCount(0)
})

test('left anchor dot rail jumps across distant history in one bounded window request and tracks live turns', { tag: '@desktop-only' }, async ({ page, vista }) => {
  test.setTimeout(90_000)
  const id = await seedTurns(vista, 16)
  const base = `/sessions/${id}`
  const requests: string[] = []
  page.on('request', req => {
    const url = new URL(req.url())
    if (url.pathname.startsWith(`/api${base}/message`)) requests.push(`${url.pathname}${url.search}`)
  })

  await page.goto(`${vista.origin}${base}`)
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown').last()).toContainText('Anchor turn 16')

  // All 16 user anchors are indexed even though the initial snapshot loaded only 10 messages.
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '10')
  const rail = page.locator('.conversation-anchor-rail')
  await expect(rail).toBeVisible()
  const dots = rail.locator('.anchor-dot-btn')
  await expect(dots).toHaveCount(16)
  await expect(dots.nth(15)).toHaveAttribute('aria-current', 'location')

  // Hovering an earlier dot previews its turn number and prompt text.
  await dots.nth(1).hover()
  const popover = page.locator('.anchor-preview-popover')
  await expect(popover).toBeVisible()
  await expect(popover).toContainText('#2')
  await expect(popover).toContainText('Anchor turn 2:')

  // Clicking dot #2 jumps directly in 1 /message-window request without paging /messages?before=.
  requests.length = 0
  await dots.nth(1).click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  const targetUser = page.locator('.messages article.user .markdown').filter({ hasText: 'Anchor turn 2:' })
  await expect(targetUser).toBeInViewport()
  await expect(page.locator('.quote-source-target')).toHaveCount(0)
  await expect(page.locator('.conversation-recent-message')).toHaveCount(0)
  await expect(dots.nth(1)).toHaveAttribute('aria-current', 'location')
  expect(requests.filter(path => path.includes('/message-window?around='))).toHaveLength(1)
  expect(requests.find(path => path.includes('/message-window?around='))).toContain('&limit=10')
  expect(requests.filter(path => path.includes('/messages?before='))).toHaveLength(0)

  // Window remains bounded around Turn #2; Turn #16 is evicted until returning to latest.
  expect(Number(await page.locator('.message-space').getAttribute('data-count'))).toBeLessThanOrEqual(10)
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Anchor turn 16' })).toHaveCount(0)
  const jumpLatest = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(jumpLatest).toBeVisible()

  // Returning to latest restores the live tail cleanly, fills the viewport, and hides Jump to latest.
  await jumpLatest.click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Anchor turn 16' })).toBeInViewport()
  expect(requests.filter(path => path.includes('/message-window?latest=1&limit=10')).length).toBeGreaterThanOrEqual(1)
  expect(Number(await page.locator('.message-space').getAttribute('data-count'))).toBeLessThanOrEqual(10)
  await expect(jumpLatest).toBeHidden()
  await expect(dots.nth(15)).toHaveAttribute('aria-current', 'location')
  await expect.poll(() => list.evaluate(element => {
    const space = element.querySelector('.message-space')!
    const last = space.querySelector<HTMLElement>('.message-row:last-of-type')
    if (!last) return Infinity
    return Math.abs(element.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom
      - parseFloat(getComputedStyle(space).paddingBottom))
  })).toBeLessThanOrEqual(4)

  // Sending a new message appends dot #17 live and highlights it.
  await page.locator('.sender-card textarea').fill('Anchor turn 17 live follow-up')
  await page.locator('.sender-card .composer-send').click()
  await expect(dots).toHaveCount(17)
  await expect(page.locator('.messages article.assistant .markdown').last()).toContainText('Anchor turn 17 live follow-up')
  await expect(dots.nth(16)).toHaveAttribute('aria-current', 'location')
})

test('bounded bidirectional data window uses small neighbour batches, evicts opposite ends, and keeps active dot in rail view', { tag: '@desktop-only' }, async ({ page, vista }) => {
  test.setTimeout(120_000)
  // 28 turns exceeds the desktop rail track height (~520px) and forces multi-screen scrolling.
  const id = await seedTurns(vista, 28)
  const base = `/sessions/${id}`
  const windowReads: { dir: string; limit: string | null; count: number; hasOlder: boolean; hasNewer: boolean }[] = []
  const legacyMessageReads: string[] = []
  let snapshotLimit: string | null = null
  let snapshotCount = 0
  page.on('response', async res => {
    const url = new URL(res.url())
    if (url.pathname === `/api${base}/snapshot` && res.ok()) {
      snapshotLimit = url.searchParams.get('limit')
      snapshotCount = ((await res.json()).messages || []).length
    } else if (url.pathname === `/api${base}/message-window` && res.ok()) {
      const dir = ['before', 'after', 'around', 'latest'].find(key => url.searchParams.has(key)) || ''
      const body = await res.json()
      windowReads.push({ dir, limit: url.searchParams.get('limit'), count: (body.messages || []).length, hasOlder: !!body.hasOlder, hasNewer: !!body.hasNewer })
    } else if (url.pathname === `/api${base}/messages` && (url.searchParams.has('before') || url.searchParams.has('after'))) {
      legacyMessageReads.push(url.search)
    }
  })
  await page.goto(`${vista.origin}${base}`)
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown').last()).toContainText('Anchor turn 28')
  expect(snapshotLimit).toBe('10')
  expect(snapshotCount).toBe(10)
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '10')
  const readBounds = () => list.evaluate(el => ({
    start: Number(el.dataset.historyStart || 0),
    end: Number(el.dataset.historyEnd || 0),
    count: Number(el.querySelector('.message-space')?.getAttribute('data-count') || 0),
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }))
  const initialBounds = await readBounds()

  // Initial mount must scroll the rail track so active dot #28 is visible inside the track.
  const activeInTrack = await page.evaluate(() => {
    const track = document.querySelector<HTMLElement>('.anchor-rail-track')
    const active = track?.querySelector<HTMLElement>('.anchor-dot-btn[aria-current="location"]')
    if (!track || !active) return false
    const tb = track.getBoundingClientRect(), ab = active.getBoundingClientRect()
    return ab.top >= tb.top - 1 && ab.bottom <= tb.bottom + 1
  })
  expect(activeInTrack).toBe(true)

  // Scroll upward through history: neighbour reads must use limit=3 and evict far-bottom turns from data & DOM.
  let peakScrollHeight = 0
  let peakDataCount = initialBounds.count
  let clientHeight = 0
  for (let step = 0; step < 12; step++) {
    await list.evaluate(el => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    await page.waitForTimeout(260)
    await expect(list).toHaveAttribute('aria-busy', 'false')
    const metrics = await readBounds()
    clientHeight = metrics.clientHeight
    peakScrollHeight = Math.max(peakScrollHeight, metrics.scrollHeight)
    peakDataCount = Math.max(peakDataCount, metrics.count)
    if (windowReads.filter(r => r.dir === 'before').length >= 3) break
  }

  const olderReads = windowReads.filter(r => r.dir === 'before')
  expect(olderReads.length).toBeGreaterThanOrEqual(3)
  expect(olderReads.every(r => r.limit === '3' && r.count <= 3)).toBe(true)
  expect(peakDataCount).toBeLessThanOrEqual(10)
  const afterUp = await readBounds()
  expect(afterUp.end).toBeLessThan(initialBounds.end)
  expect(afterUp.start).toBeLessThan(initialBounds.start)
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Anchor turn 28' })).toHaveCount(0)
  expect(peakScrollHeight).toBeLessThan(clientHeight * 6)
  // Active anchor dot must have moved off #28 to match the visible earlier turn.
  const activeIndex = await page.locator('.anchor-dot-btn[aria-current="location"]').getAttribute('data-anchor-index')
  expect(Number(activeIndex)).toBeLessThan(28)

  // Scroll downward back toward newer history: neighbour reads must use after=...&limit=3 and evict oldest prefix.
  for (let step = 0; step < 12; step++) {
    await list.evaluate(el => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: 400, bubbles: true, cancelable: true }))
      el.scrollTop = el.scrollHeight - el.clientHeight
      el.dispatchEvent(new Event('scroll'))
    })
    await page.waitForTimeout(260)
    await expect(list).toHaveAttribute('aria-busy', 'false')
    const metrics = await readBounds()
    peakDataCount = Math.max(peakDataCount, metrics.count)
    if (windowReads.filter(r => r.dir === 'after').length >= 2) break
  }
  const newerReads = windowReads.filter(r => r.dir === 'after')
  expect(newerReads.length).toBeGreaterThanOrEqual(2)
  expect(newerReads.every(r => r.limit === '3' && r.count <= 3)).toBe(true)
  expect(peakDataCount).toBeLessThanOrEqual(10)
  const afterDown = await readBounds()
  expect(afterDown.start).toBeGreaterThan(afterUp.start)
  expect(afterDown.end).toBeGreaterThan(afterUp.end)

  // Jumping back to latest restores Turn #28 with compact non-virtualized tail.
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Anchor turn 28' })).toBeInViewport()
  expect(windowReads.some(r => r.dir === 'latest' && r.limit === '10' && r.count === 10 && !r.hasNewer)).toBe(true)
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '10')
  await expect(page.locator('.message-space-windowed')).toHaveCount(0)
  await expect(page.locator('.anchor-dot-btn[aria-current="location"]')).toHaveAttribute('data-anchor-index', '28')
  expect(legacyMessageReads).toEqual([])
})

test('in-flight older read yields to anchor jump and live turns update anchors without displacing browsed window', { tag: '@desktop-only' }, async ({ page, vista }) => {
  test.setTimeout(90_000)
  const id = await seedTurns(vista, 14)
  const base = `/sessions/${id}`
  let olderInFlight!: () => void
  const olderStarted = new Promise<void>(resolve => { olderInFlight = resolve })
  let releaseOlder!: () => void
  const olderGate = new Promise<void>(resolve => { releaseOlder = resolve })
  let held = false
  await page.route(`**/api${base}/message-window*`, async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.has('before') && !held) {
      held = true
      olderInFlight()
      await olderGate
      try { await route.continue() } catch { /* Aborted when superseded by anchor jump. */ }
      return
    }
    await route.continue()
  })

  await page.goto(`${vista.origin}${base}`)
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '10')
  const dots = page.locator('.conversation-anchor-rail .anchor-dot-btn')
  await expect(dots).toHaveCount(14)

  // Scroll upward until the data edge triggers an older neighbour read, then hold it in flight.
  for (let step = 0; step < 8 && !held; step++) {
    await list.evaluate(el => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    await Promise.race([olderStarted, page.waitForTimeout(260)])
  }
  await olderStarted

  // While before= is held, jump to Turn #2 via the anchor rail; the stale older read must be superseded.
  await dots.nth(1).click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  const turn2 = page.locator('.messages article.user .markdown').filter({ hasText: 'Anchor turn 2:' })
  await expect(turn2).toBeInViewport()
  releaseOlder()
  await list.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  await expect(turn2).toBeInViewport()
  await expect(page.locator('.error')).toHaveCount(0)
  expect(Number(await page.locator('.message-space').getAttribute('data-count'))).toBeLessThanOrEqual(10)

  // A live turn arriving via SSE while browsing Turn #2 updates the anchor rail without displacing Turn #2.
  await vista.api(`${base}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Anchor turn 15 live while browsing' }) })
  await expect.poll(async () => (await vista.api(`${base}/checkpoint`)).session.executing).toBe(false)
  await expect(dots).toHaveCount(15)
  await expect(turn2).toBeInViewport()
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Anchor turn 15 live while browsing' })).toHaveCount(0)
  expect(Number(await page.locator('.message-space').getAttribute('data-count'))).toBeLessThanOrEqual(10)
  const jumpLatest = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(jumpLatest).toBeVisible()

  // Jump to latest restores the bounded 10-message tail including Turn #15.
  await jumpLatest.click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Anchor turn 15 live while browsing' })).toBeInViewport()
  await expect(page.locator('.message-space')).toHaveAttribute('data-count', '10')
  await expect(jumpLatest).toBeHidden()
  await expect(dots.nth(14)).toHaveAttribute('aria-current', 'location')
})

test('mobile turn-jump modal navigates to distant turns and dismisses via mobile Back', { tag: '@mobile-only' }, async ({ page, vista }) => {
  test.setTimeout(90_000)
  const id = await seedTurns(vista, 16)
  const base = `/sessions/${id}`
  const requests: string[] = []
  page.on('request', req => {
    const url = new URL(req.url())
    if (url.pathname.startsWith(`/api${base}/message`)) requests.push(`${url.pathname}${url.search}`)
  })

  await page.goto(`${vista.origin}${base}`)
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.conversation-anchor-rail')).toBeHidden()

  const trigger = page.locator('.mobile-anchors-trigger')
  await expect(trigger).toBeVisible()
  await expect(trigger).toContainText('16')

  // Open turn-jump modal and verify touch target height >= 44px and mobile Back dismissal.
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Message navigation', exact: true })
  await expect(dialog).toBeVisible()
  const items = dialog.locator('.mobile-anchor-item')
  await expect(items).toHaveCount(16)
  const height = await items.first().evaluate(el => el.getBoundingClientRect().height)
  expect(height).toBeGreaterThanOrEqual(44)
  expect(await systemBack(page)).toBe(true)
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL(`${vista.origin}${base}`)

  // Re-open modal and jump to Turn #2 in one bounded window request.
  requests.length = 0
  await trigger.click()
  await expect(dialog).toBeVisible()
  await items.nth(1).click()
  await expect(dialog).toBeHidden()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.user .markdown').filter({ hasText: 'Anchor turn 2:' })).toBeInViewport()
  expect(requests.filter(path => path.includes('/message-window?around='))).toHaveLength(1)
  expect(requests.filter(path => path.includes('/messages?before='))).toHaveLength(0)

  const jumpLatest = page.getByRole('button', { name: 'Jump to latest', exact: true })
  await expect(jumpLatest).toBeVisible()
  await jumpLatest.click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Anchor turn 16' })).toBeInViewport()
  await expect(jumpLatest).toBeHidden()
})

test('viewport expansion clamp while following does not break follow mode or freeze incoming replies', { tag: '@responsive' }, async ({ page, vista }) => {
  test.setTimeout(60_000)
  const id = await seedTurns(vista, 6)
  const base = `/sessions/${id}`
  await page.goto(`${vista.origin}${base}`)
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.messages article.assistant .markdown').last()).toContainText('Anchor turn 6')

  // Simulate a transient notice banner appearing above .workspace-body and then
  // disappearing right before a new reply arrives (the exact layout-clamp sequence
  // where clientHeight grows and browser clamps scrollTop downward).
  await page.evaluate(() => {
    const header = document.querySelector('.conversation-header')
    const banner = document.createElement('div')
    banner.id = 'test-layout-clamp-banner'
    banner.style.height = '56px'
    banner.style.flexShrink = '0'
    header?.insertAdjacentElement('afterend', banner)
  })
  await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    document.getElementById('test-layout-clamp-banner')?.remove()
  })

  // Send a new message immediately; follow mode must remain active and render the new reply at the bottom.
  await vista.api(`${base}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Post-clamp live turn 7' }) })
  await expect(page.locator('.messages article.assistant .markdown').filter({ hasText: 'Post-clamp live turn 7' })).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Jump to latest', exact: true })).toBeHidden()
})

test('tall desktop viewport fills multiple messages on open and keeps latest flush at bottom after Jump to latest', { tag: '@desktop-only' }, async ({ page, vista }) => {
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 1920, height: 1280 })
  const session = await vista.api('/sessions', { method: 'POST', body: JSON.stringify({ title: 'Tall viewport short replies' }) })
  const base = `/sessions/${session.id}`
  for (let i = 1; i <= 14; i++) {
    // Include an oversized (> 1.5x viewport) turn right before the short tail so
    // fitViewport must include it instead of stopping early and leaving a bottom gap.
    const content = i === 13
      ? Array.from({ length: 85 }, (_, line) => `Tall predecessor paragraph ${line + 1}.`).join('\n\n')
      : `Short turn ${i}`
    await vista.api(`${base}/messages`, { method: 'POST', body: JSON.stringify({ content }) })
    await expect.poll(async () => (await vista.api(`${base}/checkpoint`)).session.executing).toBe(false)
  }

  await page.goto(`${vista.origin}${base}`)
  const list = page.locator('.messages')
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.conversation-recent-message')).toHaveCount(0)

  const bottomInsetGap = () => list.evaluate(element => {
    const space = element.querySelector('.message-space')!
    const rows = space.querySelectorAll<HTMLElement>('.message-row')
    const last = rows.item(rows.length - 1)
    if (!last) return Infinity
    return Math.abs(element.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom
      - parseFloat(getComputedStyle(space).paddingBottom))
  })
  await expect.poll(() => page.locator('.messages article').count()).toBeGreaterThanOrEqual(3)
  await expect.poll(bottomInsetGap).toBeLessThanOrEqual(4)

  // Jump to Turn #2 via anchor rail (no blue quote-source highlight), then return via Jump to latest.
  await page.locator('.conversation-anchor-rail .anchor-dot-btn').nth(1).click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.quote-source-target')).toHaveCount(0)
  await page.getByRole('button', { name: 'Jump to latest', exact: true }).click()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByRole('button', { name: 'Jump to latest', exact: true })).toBeHidden()
  await expect.poll(() => page.locator('.messages article').count()).toBeGreaterThanOrEqual(3)
  await expect.poll(bottomInsetGap).toBeLessThanOrEqual(4)
})
