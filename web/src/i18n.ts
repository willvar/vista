import { ref, watch } from 'vue'
import { createI18n } from 'vue-i18n'
import { useAppearance } from './ui/appearance'
import { animateVistaMark } from './state/vistaActivity'
import { loadLocaleMessages } from './i18n/loaders.ts'
import { pluralRules } from './i18n/plurals.ts'
import { browserLanguage, isLanguagePreference, languageInfo, type LanguagePreference } from './i18n/languages.ts'

export { browserLanguage, type LanguagePreference } from './i18n/languages.ts'
const storageKey = 'vista-language'

export function readLanguagePreference(): LanguagePreference {
  const cookie = document.cookie.split('; ').find(item => item.startsWith(storageKey + '='))?.slice(storageKey.length + 1)
  if (isLanguagePreference(cookie)) return cookie
  try {
    const saved = localStorage.getItem(storageKey)
    if (isLanguagePreference(saved)) return saved
  } catch { /* Use the client preference when storage is unavailable. */ }
  return 'auto'
}

function effectiveLanguage(preference: LanguagePreference) {
  return preference === 'auto' ? browserLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]) : preference
}

export const i18n = createI18n({ legacy: false, locale: 'en', fallbackLocale: 'en', messages: {}, pluralRules })
const { appearance: appearanceMode, resolvedAppearance } = useAppearance()
let languageRevision = 0
let desktopPresentationURL = ''
let currentCatalog = ''
let scrimObserver: MutationObserver | undefined
export const desktopChromeScrims = ref(0)

// Modal renders its backdrops directly in body. Observe those nodes only, not
// the chat subtree, and count the open layers while their fade runs natively.
function desktopScrimDepth() {
  const masks = Array.from(document.body.children).filter(node => node.classList.contains('ui-modal-mask'))
  scrimObserver ??= new MutationObserver(syncDesktopPresentation)
  scrimObserver.disconnect()
  scrimObserver.observe(document.body, { childList: true })
  for (const mask of masks) scrimObserver.observe(mask, { attributes: true, attributeFilter: ['data-state'] })
  return Math.min(16, masks.filter(mask => mask.getAttribute('data-state') === 'open').length)
}

function syncDesktopPresentation() {
  const flags = (window as Window & { _wails?: { flags?: { vistaDesktopLocaleOrigin?: unknown; vistaDesktopTrayAppearance?: unknown } } })._wails?.flags
  if (window !== window.top || flags?.vistaDesktopLocaleOrigin !== window.location.origin || !currentCatalog) return
  const chrome = document.documentElement.getAttribute('data-vista-quiet-titlebar')
  const webCaption = chrome === 'windows' || chrome === 'macos'
  if (webCaption) desktopChromeScrims.value = desktopScrimDepth()
  // A newer WebUI can be opened in a shell that only understands locale and caption state.
  const tray = flags.vistaDesktopTrayAppearance === true
  const appearance = tray || (chrome !== null && !webCaption) ? `?appearance=${resolvedAppearance.value}` : ''
  const scrims = chrome === 'scrim' || chrome === 'activity' ? `&scrims=${desktopScrimDepth()}` : ''
  const working = chrome === 'activity' ? `&working=${animateVistaMark.value ? 1 : 0}` : ''
  const mode = tray ? `&mode=${appearanceMode.value}` : ''
  const url = `${window.location.origin}/__vista_desktop_locale/${currentCatalog}${appearance}${scrims}${working}${mode}`
  if (url === desktopPresentationURL) return
  desktopPresentationURL = url
  // The desktop's existing navigation policy consumes this; there is no native bridge.
  window.location.assign(url)
}
window.addEventListener('wails:runtime-config-ready', syncDesktopPresentation)
window.addEventListener('vista:quiet-titlebar-ready', syncDesktopPresentation)
watch([appearanceMode, resolvedAppearance, animateVistaMark], syncDesktopPresentation)

async function applyLanguage(preference: LanguagePreference, persist: boolean) {
  const revision = ++languageRevision
  // Save the choice before loading its catalog so a reload can retry that choice
  // even while the download is pending or has failed.
  if (persist) {
    try { localStorage.setItem(storageKey, preference) } catch { /* The selection still works for this page. */ }
    document.cookie = `${storageKey}=${encodeURIComponent(preference)}; Path=/; Max-Age=31536000; SameSite=Lax`
  }
  const saved = persist && readLanguagePreference() === preference
  const language = effectiveLanguage(preference)
  const [fallback, messages] = await Promise.all([loadLocaleMessages('en'), loadLocaleMessages(language)])
  if (revision !== languageRevision) return
  i18n.global.setLocaleMessage('en', fallback)
  i18n.global.setLocaleMessage(language, messages)
  i18n.global.locale.value = language
  currentCatalog = languageInfo(language).catalog
  document.documentElement.lang = language
  syncDesktopPresentation()
  return saved
}

export function initializeLanguage() { return applyLanguage(readLanguagePreference(), false) }
export function setLanguagePreference(preference: LanguagePreference) { return applyLanguage(preference, true) }

window.addEventListener('languagechange', () => {
  if (readLanguagePreference() === 'auto') void initializeLanguage().catch(error => window.dispatchEvent(new CustomEvent('vista:asset-error', { detail: error })))
})
