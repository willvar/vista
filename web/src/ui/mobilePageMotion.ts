import { nextTick } from 'vue'
import './mobilePageMotion.css'
import { START_LOCATION, type Router, type RouteLocationNormalized } from 'vue-router'

export type MobilePageExit = (to: RouteLocationNormalized, from: RouteLocationNormalized) => boolean

const viewport = '(max-width: 830px) and (prefers-reduced-motion: no-preference)'
const interactive = new WeakSet<Router>()
const exits = new WeakMap<HTMLElement, MobilePageExit>()

function animate(page: HTMLElement, direction: 'push' | 'pop') {
  page.dataset.pageMotion = direction
  const animation = page.getAnimations().find(animation =>
    'animationName' in animation && animation.animationName === `ui-page-${direction}`)
  if (!animation) delete page.dataset.pageMotion
  return animation
}

export function openMobilePage(page: HTMLElement, router?: Router) {
  if ((router && !interactive.has(router)) || !window.matchMedia(viewport).matches) return
  const animation = animate(page, 'push')
  if (animation) void animation.finished.catch(() => {}).then(() => {
    if (page.dataset.pageMotion === 'push') delete page.dataset.pageMotion
  })
}

export function registerMobilePage(page: HTMLElement, exitsRoute: MobilePageExit) {
  exits.set(page, exitsRoute)
  return () => exits.delete(page)
}

function topDialog() {
  let top: HTMLElement | undefined
  let z = -Infinity
  for (const wrap of document.querySelectorAll<HTMLElement>('.ui-modal-wrap')) {
    const content = wrap.querySelector<HTMLElement>(':scope > .ui-modal > .ui-modal-container[data-state=open]')
    const order = Number(wrap.style.zIndex)
    if (content?.getClientRects().length && order >= z) {
      top = content
      z = order
    }
  }
  return top
}

export function installMobilePageMotion(router: Router) {
  let leaving: { to: RouteLocationNormalized; page: HTMLElement } | undefined
  function clear() {
    if (!leaving) return
    delete leaving.page.dataset.pageMotion
    leaving.page.style.removeProperty('--ui-page-pop-from')
    leaving = undefined
  }
  // A second traversal supersedes the first. Restore the live surface while
  // the new navigation runs its guards.
  router.beforeEach(() => { clear() })
  router.beforeResolve(async (to, from) => {
    if (from === START_LOCATION || document.hidden || !window.matchMedia(viewport).matches) return
    const page = topDialog()
    if (!page || !exits.get(page)?.(to, from)) return
    page.style.setProperty('--ui-page-pop-from', getComputedStyle(page).transform)
    leaving = { to, page }
    // Keep real editor contents mounted during exit, after guards approve
    // the navigation. A canceled discard prompt never reaches this callback.
    await animate(page, 'pop')?.finished.catch(() => {})
  })
  router.afterEach((to, from, failure) => {
    if (!failure && from !== START_LOCATION) interactive.add(router)
    const motion = leaving
    if (motion?.to === to) void nextTick(() => { if (leaving === motion) clear() })
  })
  router.onError((_error, to) => { if (leaving?.to === to) clear() })
}
