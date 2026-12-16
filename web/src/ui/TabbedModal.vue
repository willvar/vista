<script setup lang="ts">
import { computed } from 'vue'
import Modal from './Modal.vue'
import Tabs from './Tabs.vue'
import type { ModalProps, TabItem } from './types'
defineOptions({ inheritAttrs: false })
const props = withDefaults(defineProps<ModalProps & { activeKey: string; items: TabItem[]; pageLayout?: 'directory' | 'panel' }>(), { width: 760, closable: true, keyboard: true, maskClosable: true, historyBack: undefined, backDisabled: undefined, zIndex: 1000 })
const emit = defineEmits<{ 'update:open': [open: boolean]; 'update:activeKey': [key: string]; cancel: []; ok: [] }>()
const modalProps = computed(() => {
  const { activeKey, items, pageLayout, ...modal } = props
  return modal
})
</script>

<template>
  <Modal v-bind="{ ...$attrs, ...modalProps }" class="ui-tabbed-modal" @update:open="emit('update:open', $event)" @cancel="emit('cancel')" @ok="emit('ok')">
    <template v-if="$slots['header-actions']" #header-actions><slot name="header-actions" /></template>
    <div class="ui-tabbed-modal-views" :class="{ 'ui-page-stack': pageLayout }">
      <div v-if="$slots.directory" v-show="pageLayout" class="ui-tabbed-modal-directory ui-page-underlay" :inert="pageLayout === 'panel'"><slot name="directory" /></div>
      <Transition name="ui-page-pane" :css="!!pageLayout">
        <Tabs v-show="pageLayout !== 'directory'" class="ui-page-pane" :class="{ 'ui-tabbed-modal-page': pageLayout }" :active-key="activeKey" :items="items" :label="title" orientation="vertical" preserve-content @update:active-key="emit('update:activeKey', $event)">
          <template v-for="item in items" :key="item.value" #[item.value]><slot :name="item.value" /></template>
        </Tabs>
      </Transition>
    </div>
    <template v-if="$slots.footer" #footer><slot name="footer" /></template>
  </Modal>
</template>

<style>
.ui-tabbed-modal .ui-modal-container { display: flex; flex-direction: column; height: min(600px, calc(var(--viewport-height) - 2rem)); overflow: hidden; }
.ui-tabbed-modal .ui-modal-body, .ui-tabbed-modal .ui-tabs { display: flex; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.ui-tabbed-modal-views { display: contents; }
.ui-tabbed-modal-views.ui-page-stack { display: grid; flex: 1; min-width: 0; min-height: 0; }
.ui-tabbed-modal-directory { flex: 1; min-width: 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.ui-tabbed-modal .ui-tabbed-modal-page .ui-tabs-nav { display: none; }
.ui-tabbed-modal .ui-tabs { gap: 20px; }
.ui-tabbed-modal .ui-tabs-nav { flex: 0 0 160px; margin: 0; border-bottom: 0; overflow-y: auto; overscroll-behavior: contain; }
.ui-tabbed-modal .ui-tabs-indicator { display: none; }
.ui-tabbed-modal .ui-tabs-panel:not([hidden]) { flex: 1; min-width: 0; min-height: 0; padding-top: 4px; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
.ui-tabbed-modal .ui-modal-footer { flex: none; padding-top: 16px; border-top: 1px solid var(--border-subtle); }
.ui-tabbed-modal .ui-tabs-error { margin-inline-start: 6px; color: var(--danger); }
@media (width > 830px) {
  /* Keep the editor inset after removing the frame padding from the sidebar. */
  .ui-tabbed-modal.workspace-page-shell .ui-tabs-panel:not([hidden]) { padding-block-start: 24px; padding-inline: 24px; }
  .ui-tabbed-modal.workspace-page-shell .ui-modal-footer { margin-top: 0; padding: 16px 24px 20px; }
}
</style>
