import { computed, ref, watch } from 'vue'

export type Appearance = 'system' | 'light' | 'dark'
const storageKey = 'vista-appearance'
const system = window.matchMedia('(prefers-color-scheme: dark)')
const systemDark = ref(system.matches)
function preference(value: string | null): Appearance {
  return value === 'light' || value === 'dark' ? value : 'system'
}
function savedAppearance(): Appearance {
  try { return preference(localStorage.getItem(storageKey)) }
  catch { return 'system' }
}

const appearance = ref<Appearance>(savedAppearance())
export const resolvedAppearance = computed(() => appearance.value === 'system' ? systemDark.value ? 'dark' : 'light' : appearance.value)
system.addEventListener('change', event => { systemDark.value = event.matches })
window.addEventListener('storage', event => {
  if (event.key === storageKey || event.key === null) appearance.value = preference(event.newValue)
})
watch(resolvedAppearance, value => {
  document.documentElement.dataset.theme = value
  document.documentElement.style.colorScheme = value
  if ((window as Window & { _vistaIOSApp?: unknown })._vistaIOSApp === true) {
    const theme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]') ?? document.createElement('meta')
    theme.name = 'theme-color'
    theme.content = value === 'dark' ? '#151517' : '#ffffff'
    if (!theme.isConnected) document.head.append(theme)
  }
}, { immediate: true, flush: 'sync' })

export function useAppearance() {
  function setAppearance(value: Appearance) {
    const same = appearance.value === value
    appearance.value = value
    try {
      // A previous attempt may have changed the displayed theme without saving it.
      if (same && preference(localStorage.getItem(storageKey)) === value) return
      localStorage.setItem(storageKey, value)
      return true
    } catch { return false } // The selection still applies for this visit.
  }
  return { appearance, resolvedAppearance, setAppearance }
}
