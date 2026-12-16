<script setup lang="ts">
import { DialogPositioner, DialogBackdrop, DialogContent, DialogRoot, type DialogInteractOutsideEvent } from '@ark-ui/vue/dialog'
import { computed, inject, onMounted, provide, ref, shallowRef, watch, watchEffect, type CSSProperties, type Ref } from 'vue'
import { routerKey } from 'vue-router'
import { useI18n } from 'vue-i18n'
import Button from './Button.vue'
import ModalHeader from './ModalHeader.vue'
import { openMobilePage, registerMobilePage } from './mobilePageMotion'
import { useBackSurface } from './mobileBack'
import type { ModalProps } from './types'
defineOptions({ inheritAttrs: false })
const props = withDefaults(defineProps<ModalProps>(), { closable: true, keyboard: true, maskClosable: true, historyBack: undefined, backDisabled: undefined, width: 520, zIndex: 1000 })
const emit = defineEmits<{ 'update:open': [open: boolean]; cancel: []; ok: [] }>()
const { t } = useI18n()
// Vue mounts descendants first. If a URL restores both dialogs, let the parent
// start Ark's dialog effects before a descendant joins its focus/dismissal stack.
const modalMountedKey = 'vista:modal-mounted'
const parentMounted = inject<Ref<boolean> | undefined>(modalMountedKey, undefined)
const mounted = ref(false)
provide(modalMountedKey, mounted)
onMounted(() => { mounted.value = true })
const dialogOpen = computed(() => !!props.open && (parentMounted?.value ?? true))
const pageViewport = shallowRef<CSSProperties>()
watchEffect(onCleanup => {
  if (!props.mobilePage || !props.open) return
  const viewport = window.visualViewport
  if (!viewport) return
  // A browser keyboard can resize or pan only the visual viewport. Do not
  // chase pinch zoom; zoomed users must still be able to pan the page.
  const update = () => {
    pageViewport.value = viewport.scale === 1 && viewport.height > 0 ? {
      '--ui-modal-page-height': `${viewport.height}px`,
      '--ui-modal-page-top': `${viewport.offsetTop}px`,
    } : undefined
  }
  update()
  const listeners = new AbortController()
  viewport.addEventListener('resize', update, { signal: listeners.signal })
  viewport.addEventListener('scroll', update, { signal: listeners.signal })
  onCleanup(() => listeners.abort())
})
const content = ref<{ $el: HTMLElement }>()
const router = inject(routerKey, undefined)
watch([dialogOpen, content], ([open, view]) => {
  const page = view?.$el
  if (open && props.mobilePage && page instanceof HTMLElement) openMobilePage(page, router)
}, { flush: 'post' })
watchEffect(onCleanup => {
  const page = content.value?.$el
  if (dialogOpen.value && props.mobilePage && props.mobilePageExit && page instanceof HTMLElement) {
    onCleanup(registerMobilePage(page, props.mobilePageExit))
  }
}, { flush: 'post' })
// Outside detection is deferred. An interaction that started while locked
// must not inherit a later unlock before Ark delivers its outside callback.
const blockedInteractions = new WeakSet<Event>()
watchEffect(onCleanup => {
  const doc = content.value?.$el.ownerDocument
  if (!props.open || !doc) return
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  let touch: PointerEvent | undefined
  const remember = (event: Event, blocked = !props.maskClosable) => {
    if (blocked) blockedInteractions.add(event)
  }
  doc.addEventListener('pointerdown', event => {
    remember(event)
    touch = event.pointerType === 'touch' ? event : undefined
  }, options)
  doc.addEventListener('click', (event: MouseEvent) => {
    // For touch Ark reports the click generated after finger release.
    remember(event)
    if (touch && ('pointerId' in event ? event.pointerId === touch.pointerId : event.detail > 0)) {
      if (blockedInteractions.has(touch)) blockedInteractions.add(event)
      touch = undefined
    }
  }, options)
  doc.addEventListener('pointercancel', event => { if (touch?.pointerId === event.pointerId) touch = undefined }, options)
  doc.addEventListener('focusin', event => remember(event), options)
  onCleanup(() => controller.abort())
})
function interactOutside(event: DialogInteractOutsideEvent) {
  const original = event.detail.originalEvent
  const target = original.target
  if (blockedInteractions.has(original) || (target instanceof Element && target.closest('.vista-desktop-titlebar'))) event.preventDefault()
}
function initialFocus() {
  if (props.initialFocusEl) return props.initialFocusEl()
  const element = content.value?.$el
  const active = element?.ownerDocument.activeElement
  // Opening focus can run after the user has already started editing.
  if (active instanceof HTMLElement && element?.contains(active)) return active
  return element || null
}
function close() { emit('update:open', false); emit('cancel') }
useBackSurface(() => dialogOpen.value ? content.value?.$el : undefined, () => {
  if (props.backDisabled ?? (!props.keyboard || props.closeDisabled)) return true
  if (props.historyBack ?? Boolean(props.mobilePageExit)) return false
  close()
  return true
})
function exitComplete() { props.afterClose?.() }
</script>

<template>
  <DialogRoot :open="dialogOpen" :close-on-escape="keyboard" :close-on-interact-outside="maskClosable" lazy-mount :unmount-on-exit="destroyOnHidden"
    :initial-focus-el="initialFocus" :final-focus-el="finalFocusEl" @interact-outside="interactOutside" @open-change="!$event.open && close()" @exit-complete="exitComplete">
    <Teleport to="body">
      <DialogBackdrop class="ui-modal-mask" :class="[rootClass, { 'ui-modal-page-mask': mobilePage }]" :style="[{ zIndex }, styles?.mask]" />
      <DialogPositioner class="ui-modal-wrap" :class="[wrapClassName, rootClass, { 'ui-modal-page': mobilePage, 'ui-modal-local-page': mobilePage && !mobilePageExit }]" :style="[{ zIndex }, pageViewport]">
        <div v-bind="$attrs" class="ui-modal" :style="[{ width: typeof width === 'number' ? `${width}px` : width }, $attrs.style]">
          <DialogContent ref="content" class="ui-modal-container" :style="styles?.container">
            <slot v-if="$slots.header" name="header" />
            <ModalHeader v-else :title="title" :closable="closable" :close-label="closeLabel" :close-disabled="closeDisabled"
              :back-label="mobilePage && closable ? closeLabel || t('close') : undefined" @back="close">
              <template v-if="$slots.title" #title><slot name="title" /></template>
              <template v-if="$slots['header-actions']" #actions><slot name="header-actions" /></template>
            </ModalHeader>
            <div class="ui-modal-body" :style="styles?.body"><slot /></div>
            <div v-if="footer !== null" class="ui-modal-footer"><slot name="footer">
              <Button :disabled="cancelButtonProps?.disabled" @click="close">{{ cancelText || t('cancel') }}</Button>
              <Button variant="primary" :danger="okButtonProps?.danger" :disabled="okButtonProps?.disabled" :loading="confirmLoading" @click="emit('ok')">{{ okText || 'OK' }}</Button>
            </slot></div>
          </DialogContent>
        </div>
      </DialogPositioner>
    </Teleport>
  </DialogRoot>
</template>
