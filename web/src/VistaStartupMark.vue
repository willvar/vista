<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import VistaMark from './VistaMark.vue'
import loading from './brand/loading.svg?no-inline'

// Don't fetch the animated image at all when static presentation is requested.
const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
const reduced = ref(preference.matches)
const update = () => { reduced.value = preference.matches }
onMounted(() => preference.addEventListener('change', update))
onUnmounted(() => preference.removeEventListener('change', update))
</script>

<template>
  <span class="vista-startup-mark" aria-hidden="true">
    <VistaMark v-if="reduced" />
    <img v-else :src="loading" alt="" />
  </span>
</template>

<style scoped>
.vista-startup-mark > * { display: block; width: 100%; height: 100%; }
</style>
