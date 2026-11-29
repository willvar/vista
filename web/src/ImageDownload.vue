<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { downloadImage } from './ui/imageDownload'
defineProps<{ src: string }>()
const { t } = useI18n()
</script>

<template>
  <a :href="src" download data-vista-image-download="" @click.stop="downloadImage">{{ t('imageDownloadOriginal') }}</a>
</template>
