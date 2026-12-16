<script setup lang="ts">
import { ref } from 'vue'
import { useBackSurface } from './mobileBack'
import { MenuPositioner, MenuTrigger, MenuContent, MenuRoot, MenuItem } from '@ark-ui/vue/menu'
defineProps<{ trigger?: string[]; menu: { items: { key: string; label: string; disabled?: boolean; danger?: boolean }[]; onClick?: (item: { key: string }) => void } }>()
const open = ref(false)
const content = ref<{ $el: HTMLElement }>()
useBackSurface(() => open.value ? content.value?.$el : undefined, () => { open.value = false; return true })
</script>

<template>
  <MenuRoot :open="open" @open-change="open = $event.open" :positioning="{ placement: 'bottom-start', gutter: 6 }" lazy-mount unmount-on-exit @select="menu.onClick?.({ key: $event.value })">
    <MenuTrigger as-child><slot /></MenuTrigger>
    <Teleport to="body"><MenuPositioner style="z-index: 1500"><MenuContent ref="content" class="ui-menu"><MenuItem v-for="item in menu.items" :key="item.key" :value="item.key" :disabled="item.disabled" class="ui-menu-item" :class="{ 'ui-menu-item-danger': item.danger }">{{ item.label }}</MenuItem></MenuContent></MenuPositioner></Teleport>
  </MenuRoot>
</template>
