<script setup lang="ts">
import lightMark from './brand/mark-light.svg'
import darkMark from './brand/mark-dark.svg'
</script>

<template>
  <span class="vista-mark" aria-hidden="true">
    <img class="vista-mark-light" :src="lightMark" alt="" />
    <img class="vista-mark-dark" :src="darkMark" alt="" />
  </span>
</template>

<style>
.vista-mark { display: inline-block; }
.vista-mark img { display: block; width: 100%; height: 100%; }
.vista-mark .vista-mark-dark,
[data-theme="dark"] .vista-mark .vista-mark-light { display: none; }
[data-theme="dark"] .vista-mark .vista-mark-dark { display: block; }
</style>
