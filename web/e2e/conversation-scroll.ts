import { expect, type Page } from '@playwright/test'

export async function scrollConversationTo(page: Page, fraction: number) {
  const scroller = page.locator('.messages')
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  await scroller.evaluate((element, value) => {
    // Input and its movement belong to the same gesture. Separate round trips
    // can let the input-idle timer expire before the scroll reaches the page.
    const destination = (element.scrollHeight - element.clientHeight) * value
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: destination > element.scrollTop || value === 1 ? 1 : -1, bubbles: true, cancelable: true }))
    element.scrollTop = destination
    element.dispatchEvent(new Event('scroll'))
  }, fraction)
}

// Seek through the same native scroll range a reader uses. Wait for earlier pages when the target has not been loaded.
export async function scrollToConversationEntry(page: Page, selector: string, sequence = -Infinity, from: 'start' | 'end' = 'start') {
  const scroller = page.locator('.messages'), target = scroller.locator(selector)
  await expect(scroller).toHaveAttribute('aria-busy', 'false')
  // Read one consistent DOM snapshot instead of crossing the browser boundary
  // separately for presence, history bounds and the visible sequence range.
  const inspect = () => scroller.evaluate((element, selector) => {
    const box = element.querySelector(selector)?.getBoundingClientRect(), bounds = element.getBoundingClientRect()
    const span = Math.max(1, element.scrollHeight - element.clientHeight)
    const visible = !!box && box.bottom > bounds.top && box.top < bounds.bottom
    return { visible, position: box && !visible ? Math.min(1, Math.max(0,
      (element.scrollTop + box.top - bounds.top - element.clientHeight / 4) / span)) : undefined,
      fraction: element.scrollTop / span,
      start: Number((element as HTMLElement).dataset.renderStart ?? (element as HTMLElement).dataset.historyStart),
      count: Number(element.querySelector('.message-space')?.getAttribute('data-row-count')),
      // Only intersecting rows describe the viewport, not the overscan window.
      sequences: [...element.querySelectorAll<HTMLElement>('[data-timeline-sequence]')].flatMap(row => {
        const rect = row.getBoundingClientRect()
        return rect.bottom > bounds.top && rect.top < bounds.bottom ? [Number(row.dataset.timelineSequence)] : []
      }) }
  }, selector)
  const afterLayout = () => scroller.evaluate(() => new Promise<void>(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  let state = await inspect()
  let low = 0, high = 1, fraction = from === 'end' || sequence === Infinity ? 1 : 0, previousStart = -1
  // Hundreds of compact trace steps span more pages in the shortest viewport.
  for (let attempt = 0; attempt < 180; attempt++) {
    if (state.visible) {
      // A visible virtual row can be recycled by the next layout correction.
      // Keep seeking by sequence if it moved; never scroll a captured DOM node.
      await afterLayout()
      state = await inspect()
      if (state.visible) break
      low = 0; high = 1
    }
    const { start, count } = state
    if (start !== previousStart) { low = 0; high = 1; previousStart = start }
    const older = state.position === undefined && sequence < start
    if (state.position !== undefined) fraction = state.position
    else if (older) fraction = 0
    await scrollConversationTo(page, fraction)
    if (older) {
      // Loading older history already includes the input-idle and preparation
      // work; wait for that result rather than adding a fixed delay first.
      await expect.poll(async () => {
        state = await inspect()
        return state.visible || state.position !== undefined || state.start < start
      }, { timeout: 20_000, intervals: [70, 150, 240], message: `Entry ${selector} appears or older history advances` }).toBe(true)
      // An earlier row can appear before ResizeObserver corrects the reading
      // anchor. Recheck its position after the browser applies that correction.
      await afterLayout()
      state = await inspect()
      continue
    }
    // Native wheel ownership lasts 180 ms, including gestures at an edge.
    await page.waitForTimeout(180)
    await expect(scroller).toHaveAttribute('aria-busy', 'false')
    state = await inspect()
    if (state.visible) continue
    if (count !== state.count) { low = 0; high = 1 }
    const { sequences } = state
    if (!sequences.length) continue
    if (Math.max(...sequences) < sequence) low = Math.max(low, state.fraction)
    else high = Math.min(high, state.fraction)
    if (high - low < .0001) {
      // Late measurement can move a key past an earlier fractional bound.
      low = 0; high = 1
    }
    fraction = (low + high) / 2
  }
  await expect(target, `Conversation entry ${selector} remains reachable`).toBeInViewport()
  return target
}

export function scrollToMessage(page: Page, sequence: number) {
  return scrollToConversationEntry(page, `.message-row[data-timeline-sequence="${sequence}"]`, sequence)
}
