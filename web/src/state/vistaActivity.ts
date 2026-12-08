import { computed, ref } from 'vue'

// The server reports this bit for all workspaces in the existing state stream.
export const vistaActivity = ref(false)
const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
const reducedMotion = ref(preference.matches)
preference.addEventListener('change', event => { reducedMotion.value = event.matches })
export const animateVistaMark = computed(() => vistaActivity.value && !reducedMotion.value)
