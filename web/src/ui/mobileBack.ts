import { onScopeDispose } from 'vue'

export const androidBackEvent = 'vista:android-back'

interface BackSurface {
  content: () => HTMLElement | undefined
  back: () => boolean
}
const surfaces = new Set<BackSurface>()

// Register mounted controls, not a second navigation stack. The teleported
// content provides the stacking order already used for pointer interaction.
export function useBackSurface(content: BackSurface['content'], back: BackSurface['back']) {
  const surface = { content, back }
  surfaces.add(surface)
  onScopeDispose(() => surfaces.delete(surface))
}

export function consumeMobileBack() {
  const root = document.documentElement
  if (!window.matchMedia('(max-width: 830px)').matches && !root.hasAttribute('data-vista-android-app') && !root.hasAttribute('data-vista-ios-app')) return false
  let top: BackSurface | undefined
  let topElement: HTMLElement | undefined
  let topOrder = -Infinity
  for (const surface of surfaces) {
    const element = surface.content()
    if (!(element instanceof HTMLElement) || element.hidden || !element.getClientRects().length || getComputedStyle(element).visibility === 'hidden') continue
    const order = Number(getComputedStyle(element.closest('[data-part="positioner"]') ?? element).zIndex) || 0
    if (order > topOrder || (order === topOrder && (topElement!.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING))) {
      top = surface
      topElement = element
      topOrder = order
    }
  }
  // An independently routed top surface passes Back; never close something
  // underneath it in response to the same request.
  return top?.back() ?? false
}
