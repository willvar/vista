<script setup lang="ts">
import { LocaleProvider } from '@ark-ui/vue/locale'
import { useInteractionModality } from '@ark-ui/vue/interaction'
import { onBeforeUnmount, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import ResultToaster from './ui/ResultToaster.vue'
const { locale } = useI18n({ useScope: 'global' })
const modality = useInteractionModality()
watch(modality, value => {
  document.documentElement.dataset.interactionModality = value ?? ''
}, { immediate: true, flush: 'sync' })
const pressEvents = new AbortController()
const touchTargets = '.ui-btn, .ui-menu-item, .ui-select-item-option, .message-file, .settings-nav a, .session-card'
const unavailable = ':disabled, [aria-disabled=true], [data-disabled]'
let pressed: { control: Element; pointer: number } | undefined
function clearPress() {
  pressed?.control.removeAttribute('data-touch-pressed')
  pressed = undefined
}
const signal = pressEvents.signal
document.addEventListener('pointerdown', event => {
  if (event.pointerType !== 'touch' || !event.isPrimary) return
  clearPress()
  const control = event.target instanceof Element ? event.target.closest(touchTargets) : null
  if (!control || control.closest(unavailable)) return
  pressed = { control, pointer: event.pointerId }
  control.setAttribute('data-touch-pressed', '')
}, { capture: true, signal })
function releasePress(event: PointerEvent) {
  if (pressed?.pointer === event.pointerId) clearPress()
}
document.addEventListener('pointerup', releasePress, { capture: true, signal })
document.addEventListener('pointercancel', releasePress, { capture: true, signal })
window.addEventListener('blur', clearPress, { signal })
onBeforeUnmount(() => {
  pressEvents.abort()
  clearPress()
  document.documentElement.removeAttribute('data-interaction-modality')
})
</script>

<template>
  <LocaleProvider :locale="locale">
    <slot />
    <ResultToaster />
  </LocaleProvider>
</template>
