<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { Modal, ModalHeader, type ModalProps } from './ui'
import type { MobilePageExit } from './ui/mobilePageMotion'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  pageClass: string
  closeLabel?: string
  closeDisabled?: boolean
  backLabel: string
  keyboard?: boolean
  width: NonNullable<ModalProps['width']>
}>(), { keyboard: true })
const emit = defineEmits<{ cancel: []; back: [] }>()
const header = ref<InstanceType<typeof ModalHeader>>()
defineExpose({ focusTitle: () => header.value?.focusTitle() })
const visible = ref(props.open)
watch(() => props.open, open => { visible.value = open })
let closing: Promise<void> | undefined
let finishClose: (() => void) | undefined
function afterClose() {
  finishClose?.()
  finishClose = undefined
  closing = undefined
}
// A routed modal must stay mounted until the library finishes its leave motion.
// Switching settings tabs reuses the same overlay and keeps the modal open.
const router = useRouter()
const overlay = router.currentRoute.value.meta.workspaceOverlay
const mobilePageExit: MobilePageExit = (to, from) => !!overlay && from.meta.workspaceOverlay === overlay && to.meta.workspaceOverlay !== overlay
// A rejected editor guard must not start dismissing the workspace underneath it.
const stopMotionGuard = router.beforeResolve((to, from) => {
  if (!overlay || from.meta.workspaceOverlay !== overlay) return
  // The narrow page moves before the route removes it.
  if (window.matchMedia('(max-width: 830px)').matches) return
  // Lazy route functions become component objects after loading; their identity
  // is not a stable way to recognize another tab of the same overlay.
  if (from.meta.workspaceOverlay && to.meta.workspaceOverlay === from.meta.workspaceOverlay) {
    visible.value = props.open
    afterClose()
    return
  }
  if (!visible.value && !closing) return
  if (!closing) closing = new Promise<void>(resolve => { finishClose = resolve })
  visible.value = false
  return closing
})
onUnmounted(() => { stopMotionGuard(); afterClose() })
const styles = {
  container: { overflow: 'hidden' },
  body: { padding: 0, overflow: 'hidden' },
  mask: { backgroundColor: 'var(--scrim)', backdropFilter: 'blur(2px)' },
} satisfies ModalProps['styles']
</script>

<template>
  <Modal :open="visible" mobile-page :mobile-page-exit="mobilePageExit" centered :width="width" :footer="null" :keyboard="keyboard" :back-disabled="!!closeDisabled" :after-close="afterClose"
    :styles="styles" class="workspace-modal workspace-page-shell" wrap-class-name="workspace-modal-wrap" @cancel="emit('cancel')">
    <template #header />
    <section class="workspace modal-page" :class="pageClass">
      <ModalHeader ref="header" class="workspace-modal-header" :title="title" :close-label="closeLabel" :close-disabled="closeDisabled" :back-label="backLabel" @back="emit('back')">
        <template v-if="$slots['header-actions']" #actions><slot name="header-actions" /></template>
      </ModalHeader>
      <slot />
    </section>
  </Modal>
</template>

<style>
.workspace-modal .modal-page {
  width: 100%;
  height: min(calc(var(--viewport-height) * .82), 960px, calc(var(--viewport-height) - 2rem));
  min-height: 0;
  overflow: hidden;
  background: var(--surface);
}
.workspace-modal .modal-page.settings-page {
  height: min(720px, calc(var(--viewport-height) - 2rem));
  max-height: calc(var(--viewport-height) - 2rem);
}
.workspace-modal .settings-page .settings-content {
  /* Preserve the content width of the original 800px frame and 172px sidebar. */
  width: 626px;
  flex: 0 0 626px;
}
@media (max-width: 830px) {
  .workspace-modal .modal-page,
  .workspace-modal .modal-page.settings-page { height: 100%; max-height: none; }
  .workspace-modal .settings-content, .workspace-modal .session-manager-content { overscroll-behavior: contain; }
  .workspace-modal .settings-page .settings-content { width: auto; flex: 1 1 auto; }
}
</style>
