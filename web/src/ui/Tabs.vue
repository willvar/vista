<script setup lang="ts">
import { TabIndicator, TabTrigger, TabContent, TabsRoot, TabList } from '@ark-ui/vue/tabs'
import type { TabItem } from './types'
withDefaults(defineProps<{ activeKey?: string; items: TabItem[]; preserveContent?: boolean; label?: string; orientation?: 'horizontal' | 'vertical' }>(), { orientation: 'horizontal' })
const emit = defineEmits<{ 'update:activeKey': [key: string] }>()
</script>

<template>
  <TabsRoot class="ui-tabs" :model-value="activeKey" :orientation="orientation" :lazy-mount="false" :unmount-on-exit="false" @update:model-value="emit('update:activeKey', $event)">
    <TabList class="ui-tabs-nav" :class="{ 'settings-nav': orientation === 'vertical' }" :aria-label="label"><TabTrigger v-for="item in items" :key="item.value" :value="item.value" :disabled="item.disabled" class="ui-tabs-tab" :class="{ 'settings-directory-row': orientation === 'vertical' }" :aria-invalid="item.invalid || undefined"><component :is="item.icon" v-if="item.icon" aria-hidden="true" /><span>{{ item.label }}<span v-if="item.invalid" class="ui-tabs-error" aria-hidden="true">•</span></span></TabTrigger><TabIndicator class="ui-tabs-indicator" /></TabList>
    <TabContent v-for="item in items" :key="item.value" :value="item.value" class="ui-tabs-panel"><slot v-if="preserveContent || activeKey === item.value" :name="$slots[item.value] ? item.value : 'default'" /></TabContent>
  </TabsRoot>
</template>
