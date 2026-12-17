<script setup lang="ts">
import { ToastRoot, ToastTitle, Toaster } from '@ark-ui/vue/toast'
import { IconCircleCheck, IconExclamationCircle, IconInfoCircle } from '@tabler/icons-vue'
import { onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { resultToaster } from './resultToast'

const { t } = useI18n()
onBeforeUnmount(() => resultToaster.remove())
</script>

<template>
  <Teleport to="body">
    <Toaster :toaster="resultToaster" class="ui-result-toaster" :aria-label="t('resultNotifications')" v-slot="toast">
      <ToastRoot class="ui-result-toast" :tabindex="-1">
        <IconCircleCheck v-if="toast.type === 'success'" aria-hidden="true" />
        <IconExclamationCircle v-else-if="toast.type === 'error'" aria-hidden="true" />
        <IconInfoCircle v-else aria-hidden="true" />
        <ToastTitle>{{ toast.title }}</ToastTitle>
      </ToastRoot>
    </Toaster>
  </Teleport>
</template>

<style>
/* Neither the viewport-wide host nor its passive receipts capture pointer input. */
.ui-result-toaster, .ui-result-toaster * { pointer-events: none !important; }
.ui-result-toaster { z-index: 2000 !important; }
.ui-result-toast {
  display: flex;
  align-items: center;
  gap: 8px;
  max-inline-size: min(100%, 32rem);
  box-sizing: border-box;
  padding: .625rem .875rem;
  border: 1px solid var(--border);
  border-radius: var(--control-radius);
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 4px 16px var(--shadow-color);
  font-size: var(--font-size-small);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
@media (prefers-reduced-motion: no-preference) {
  .ui-result-toast[data-state='open'] {
    opacity: var(--opacity, 1);
    /* Keep the entry offset inside the top margin, below any native caption. */
    transform: translateY(clamp(-8px, var(--y, 0px), 0px));
    transition: opacity .18s ease-out, transform .18s ease-out;
  }
  @starting-style {
    .ui-result-toast[data-state='open'] {
      opacity: 0;
      transform: translateY(-8px);
    }
  }
}
.ui-result-toast[data-state='closed'] { visibility: hidden; }
.ui-result-toast > svg { flex: none; width: 18px; height: 18px; color: var(--accent); }
.ui-result-toast[data-type='success'] > svg { color: var(--success); }
.ui-result-toast[data-type='error'] > svg { color: var(--danger); }
</style>
