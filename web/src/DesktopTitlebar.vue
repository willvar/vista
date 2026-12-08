<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { IconCopy, IconMinus, IconSquare, IconX } from '@tabler/icons-vue'
import { useI18n } from 'vue-i18n'
import Button from './ui/Button.vue'
import VistaMark from './VistaMark.vue'
import { desktopChromeScrims } from './i18n'
import { animateVistaMark } from './state/vistaActivity'

type Caption = { origin: string; token: string; maximized: boolean; minimize?: string; maximize?: string; restore?: string }
function readCaption(): Caption | null {
  const host = (window as Window & { _vistaWindowsCaption?: Caption })._vistaWindowsCaption
  return host?.origin === window.location.origin && /^[A-Z2-7]{26}$/.test(host.token) ? { ...host } : null
}
const { t } = useI18n({ useScope: 'global' })
const caption = shallowRef(readCaption())
function readMacCaption() {
  const host = (window as Window & { _vistaMacCaption?: { origin: string; leading: number; center: number } })._vistaMacCaption
  return host?.origin === window.location.origin ? { ...host } : undefined
}
const macCaption = shallowRef(readMacCaption())
const platform = computed(() => macCaption.value ? 'macos' : caption.value ? 'windows' : undefined)
const header = ref<HTMLElement | null>(null)
const dragArea = ref<HTMLElement | null>(null)
const maximize = ref<{ $el: HTMLElement } | null>(null)
const maximizeLabel = computed(() => caption.value?.maximized ? caption.value.restore || 'Restore' : caption.value?.maximize || 'Maximize')
let previousLayout = ''
let resize: ResizeObserver | undefined

function send(action: string) {
  if (caption.value) window.location.assign(`/__vista_desktop_caption/${caption.value.token}/${action}`)
}
function reportLayout() {
  if (!header.value) return
  const height = header.value.getBoundingClientRect().height
  document.documentElement.style.setProperty('--vista-desktop-caption-height', `${height}px`)
  if (!dragArea.value || !maximize.value) return
  const dpr = window.devicePixelRatio
  const box = (node: HTMLElement) => {
    const r = node.getBoundingClientRect()
    return [r.left, r.top, r.right, r.bottom].map(n => Math.round(n * dpr))
  }
  const layout = [...box(dragArea.value), ...box(maximize.value.$el)].join(',')
  if (layout !== previousLayout) {
    previousLayout = layout
    send(`layout/${layout}`)
  }
}
function syncState() {
  caption.value = readCaption()
  macCaption.value = readMacCaption()
}
watch(header, element => {
  resize?.disconnect()
  previousLayout = ''
  if (!element || !platform.value) {
    clearHeader()
    return
  }
  document.documentElement.setAttribute('data-vista-quiet-titlebar', platform.value)
  resize = new ResizeObserver(reportLayout)
  resize.observe(element)
  reportLayout()
  window.dispatchEvent(new Event('vista:quiet-titlebar-ready'))
}, { flush: 'post' })
onMounted(() => {
  window.addEventListener('vista:desktop-caption-ready', syncState)
  window.addEventListener('vista:windows-caption', syncState)
  window.addEventListener('resize', reportLayout)
  syncState()
})
onBeforeUnmount(() => {
  resize?.disconnect()
  window.removeEventListener('vista:desktop-caption-ready', syncState)
  window.removeEventListener('vista:windows-caption', syncState)
  window.removeEventListener('resize', reportLayout)
  clearHeader()
})
function clearHeader() {
  const root = document.documentElement
  const captionType = root.getAttribute('data-vista-quiet-titlebar')
  if (captionType !== 'windows' && captionType !== 'macos') return
  root.removeAttribute('data-vista-quiet-titlebar')
  root.style.removeProperty('--vista-desktop-caption-height')
}
</script>

<template>
  <header v-if="platform" ref="header" class="vista-desktop-titlebar" :class="`vista-${platform}-titlebar`"
    :style="macCaption ? { '--vista-mac-caption-leading': `${macCaption.leading}px`, '--vista-mac-caption-center': `${macCaption.center}px` } : undefined">
    <div ref="dragArea" class="vista-windows-caption-drag">
      <VistaMark class="vista-windows-caption-mark" :animated="animateVistaMark" />
      <span>Vista</span>
    </div>
    <div v-if="caption && !macCaption" class="vista-windows-caption-controls">
      <Button variant="text" class="icon-button" :aria-label="caption.minimize || 'Minimize'" :title="caption.minimize || 'Minimize'" @click="send('minimize')"><IconMinus aria-hidden="true" /></Button>
      <Button ref="maximize" variant="text" class="icon-button" :aria-label="maximizeLabel" :title="maximizeLabel" @click="send('maximize')">
        <IconCopy v-if="caption.maximized" aria-hidden="true" /><IconSquare v-else aria-hidden="true" />
      </Button>
      <Button variant="text" class="icon-button" :aria-label="t('close')" :title="t('close')" @click="send('close')"><IconX aria-hidden="true" /></Button>
    </div>
    <TransitionGroup name="vista-caption-scrim">
      <span v-for="layer in desktopChromeScrims" :key="layer" class="vista-windows-caption-scrim" aria-hidden="true" />
    </TransitionGroup>
  </header>
</template>

<style>
:root:is([data-vista-quiet-titlebar='windows'], [data-vista-quiet-titlebar='macos']) { --viewport-height: calc(100vh - var(--vista-desktop-caption-height, 0px)); }
@supports (height: 100dvh) {
  :root:is([data-vista-quiet-titlebar='windows'], [data-vista-quiet-titlebar='macos']) { --viewport-height: calc(100dvh - var(--vista-desktop-caption-height, 0px)); }
}
:root:is([data-vista-quiet-titlebar='windows'], [data-vista-quiet-titlebar='macos']) .ui-modal-wrap { top: var(--vista-desktop-caption-height, 0px); }
.vista-desktop-titlebar {
  position: relative;
  z-index: 2147483000;
  display: flex;
  background: var(--surface);
  border-bottom: 1px solid var(--border-subtle);
  pointer-events: auto;
  user-select: none;
}
.vista-windows-caption-drag {
  flex: 1;
  min-width: 0;
  padding-left: var(--modal-header-padding-inline);
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text);
  font-size: var(--modal-title-size);
  font-weight: var(--modal-title-weight);
  line-height: 1.5;
}
.vista-macos-titlebar {
  height: calc(var(--button-icon-size) + 2 * var(--modal-header-padding-block) + 1px);
}
.vista-macos-titlebar .vista-windows-caption-drag {
  height: calc(2 * var(--vista-mac-caption-center));
  padding-left: var(--vista-mac-caption-leading);
}
.vista-windows-caption-mark.vista-mark { width: var(--modal-title-size); height: var(--modal-title-size); }
/* Fit the authored 110-unit static silhouette, not its 128-unit viewBox. */
.vista-windows-caption-mark .vista-mark-light, .vista-windows-caption-mark .vista-mark-dark { transform: scale(1.1636364); }
.vista-windows-caption-controls { display: flex; align-items: center; gap: 4px; padding: var(--modal-header-padding-block) var(--modal-header-padding-inline) var(--modal-header-padding-block) 0; }
.vista-windows-caption-controls .ui-btn:not(:disabled) { color: var(--muted); }
.vista-windows-caption-scrim { position: absolute; inset: 0; background: var(--scrim); pointer-events: none; }
.vista-caption-scrim-enter-active { transition: opacity .18s ease; }
.vista-caption-scrim-leave-active { transition: opacity .14s ease; }
.vista-caption-scrim-enter-from, .vista-caption-scrim-leave-to { opacity: 0; }
</style>
