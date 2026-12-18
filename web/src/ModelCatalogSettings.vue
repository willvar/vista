<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Empty as VEmpty, Alert as VAlert, Button as VButton, Modal as VModal } from './ui'
import { IconHistory } from '@tabler/icons-vue'
import { useRouteLayer } from './composables/routeLayers'
import { useWorkspace } from './composables/useWorkspace'
import type { VistaClient, ModelCatalogInfo, CatalogCheckRecord } from '@vista/client'
import { formatDateTime } from './ui/datetime.ts'

const props = defineProps<{ client: VistaClient }>()
const { stateSync } = useWorkspace()
const { t, locale } = useI18n({ useScope: 'global' })
const catalog = ref<ModelCatalogInfo>()
const loading = ref(true)
const updating = ref(false)
const history = useRouteLayer('catalog-history', to => to.name === 'settings-about')
const historyOpen = computed(() => history.current.value !== undefined)
const requestError = ref('')
const checking = computed(() => updating.value || !!catalog.value?.updating)
const error = computed(() => requestError.value || (checking.value ? '' : catalog.value?.checkError))
const controller = new AbortController()
let generation = 0
onUnmounted(() => { controller.abort(); unsubscribe() })

function receive(info: ModelCatalogInfo) {
  catalog.value = info
  requestError.value = ''
}

async function readCatalog(signal = controller.signal, propagate = false) {
  if (controller.signal.aborted) return
  const requestGeneration = ++generation
  try {
    const info = await props.client.request<ModelCatalogInfo>('/model-catalog', { signal })
    if (!controller.signal.aborted && !signal.aborted && requestGeneration === generation) receive(info)
  } catch (cause) {
    if (!controller.signal.aborted && !signal.aborted && requestGeneration === generation) requestError.value = cause instanceof Error ? cause.message : String(cause)
    if (propagate) throw cause
  } finally { loading.value = false }
}

const unsubscribe = stateSync.subscribe(['catalog'], async (_, signal, snapshots) => {
  if (snapshots.catalog) { generation++; receive(snapshots.catalog); loading.value = false }
  else await readCatalog(signal, true)
})

async function update() {
  if (loading.value || checking.value) return
  const request = ++generation
  updating.value = true
  requestError.value = ''
  try {
    const info = await props.client.request<ModelCatalogInfo>('/model-catalog', { method: 'POST', signal: controller.signal })
    if (controller.signal.aborted) return
    if (request === generation) receive(info)
  } catch (cause) {
    if (!controller.signal.aborted) {
      requestError.value = cause instanceof Error ? cause.message : String(cause)
      // The persisted failure and next retry time arrive on the state stream.
    }
  }
  finally { updating.value = false }
}

function updatedAt(value: string) { return formatDateTime(value, locale.value) }
function recordRevision(record: CatalogCheckRecord) { return record.modelsDevRevision || record.revision }
function openHistory() { void history.open() }
defineExpose({ headerAction: computed(() => ({ label: checking.value ? 'modelCatalogUpdating' : 'modelCatalogCheck', run: update, disabled: loading.value || checking.value, loading: checking.value })) })
</script>

<template>
  <section class="model-catalog-setting" :aria-label="t('modelCatalog')" :aria-busy="loading || checking">
    <div class="model-catalog-heading">
      <div>
        <strong>{{ t('modelCatalog') }}</strong>
        <small v-if="catalog">{{ t('modelCatalogMetadataCount', { count: catalog.modelCount }) }}</small>
      </div>
      <div class="model-catalog-actions">
        <v-button variant="text" :disabled="loading" @click="openHistory"><IconHistory aria-hidden="true" />{{ t('modelCatalogHistory') }}</v-button>
      </div>
    </div>
    <small v-if="catalog?.modelCount === 0" class="model-catalog-updated">{{ t('modelCatalogEmpty') }}</small>
    <small v-else-if="catalog?.updatedAt" class="model-catalog-updated">{{ t('modelCatalogUpdatedAt', { time: updatedAt(catalog.updatedAt) }) }}</small>
    <v-alert v-if="error" type="error" role="alert" :message="error" />
  </section>
  <v-modal mobile-page :mobile-page-exit="history.pageExit" :open="historyOpen" @cancel="history.close" centered :z-index="1200" width="min(640px, calc(100vw - 2rem))" :title="t('modelCatalogHistory')" :footer="null" :styles="{ body: { maxHeight: 'calc(var(--viewport-height) * .7)', overflowY: 'auto' } }">
    <div class="model-catalog-history">
      <div class="model-catalog-history-summary">
        <p>{{ t('modelCatalogHint') }}</p>
        <small v-if="catalog?.revision" class="model-catalog-current-versions">models.dev <span :title="catalog.revision">{{ catalog.revision.slice(0, 7) }}</span></small>
        <small v-if="catalog?.checkedAt">{{ t('modelCatalogCheckedAt', { time: updatedAt(catalog.checkedAt) }) }}</small>
        <small v-if="catalog?.nextCheckAt">{{ t('modelCatalogNextCheckAt', { time: updatedAt(catalog.nextCheckAt) }) }}</small>
        <p>{{ t('modelCatalogSchedule') }}</p>
        <small>{{ t('modelCatalogHistoryHint') }}</small>
      </div>
      <ol v-if="catalog?.history?.length" class="model-catalog-history-list">
        <li v-for="record in catalog.history" :key="record.checkedAt" class="model-catalog-history-record">
          <div class="model-catalog-history-heading">
            <time :datetime="record.checkedAt">{{ updatedAt(record.checkedAt) }}</time>
            <span class="model-catalog-outcome" :class="{ 'is-failed': record.error, 'is-changed': record.changed && !record.error }">{{ t(record.error ? 'modelCatalogFailed' : record.changed ? 'modelCatalogChanged' : 'modelCatalogUnchanged') }}</span>
          </div>
          <small>{{ t(record.automatic ? 'modelCatalogAutomaticCheck' : 'modelCatalogManualCheck') }} · {{ t('modelCatalogCount', { count: record.modelCount.toLocaleString(locale) }) }}</small>
          <small v-if="recordRevision(record)" class="model-catalog-history-versions">models.dev <span :title="recordRevision(record)">{{ recordRevision(record).slice(0, 7) }}</span></small>
          <p v-if="record.error" class="model-catalog-history-error">{{ record.error }}</p>
        </li>
      </ol>
      <v-empty v-else class="vista-empty-state" :description="t('modelCatalogHistoryEmpty')" role="status" />
    </div>
  </v-modal>
</template>

<style scoped>
.model-catalog-setting { padding: 1rem 0; margin-bottom: .5rem; border-bottom: 1px solid var(--border); }
.model-catalog-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .75rem; }
.model-catalog-heading>div { display: flex; flex-direction: column; gap: .25rem; min-width: 0; }
.model-catalog-heading>div:first-child { flex: 1 1 12rem; }
.model-catalog-heading .model-catalog-actions { flex-direction: row; flex-shrink: 0; gap: .5rem; margin-left: auto; }
.model-catalog-heading .ui-btn { flex-shrink: 0; }
.model-catalog-setting p { margin: .5rem 0; color: var(--muted); font-size: var(--font-size-body); line-height: 1.5; }
.model-catalog-setting small { color: var(--muted); font-size: var(--font-size-small); }
.model-catalog-updated { display: block; margin-top: .5rem; }
.model-catalog-setting .ui-alert { margin-top: .75rem; }
.model-catalog-setting :deep(.ui-alert-title) { white-space: pre-wrap; overflow-wrap: anywhere; }
.model-catalog-history { color: var(--text); }
.model-catalog-history-summary { display: flex; flex-direction: column; gap: .35rem; padding-bottom: 1rem; }
.model-catalog-history-summary p { margin: 0 0 .35rem; color: var(--muted); font-size: var(--font-size-body); line-height: 1.6; }
.model-catalog-history small { color: var(--muted); font-size: var(--font-size-small); line-height: 1.5; }
.model-catalog-history-list { list-style: none; margin: 0; padding: 0; }
.model-catalog-history-record { display: flex; flex-direction: column; gap: .3rem; padding: 1rem 0; border-top: 1px solid var(--border); }
.model-catalog-history-heading { display: flex; align-items: baseline; justify-content: space-between; gap: .75rem; font-size: var(--font-size-body); }
.model-catalog-outcome { color: var(--muted); flex-shrink: 0; }
.model-catalog-outcome.is-changed { color: var(--accent); }
.model-catalog-outcome.is-failed, .model-catalog-history-error { color: var(--danger); }
.model-catalog-history-error { margin: .25rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--font-size-body); line-height: 1.6; }
@media (max-width: 420px) { .model-catalog-heading { align-items: flex-start; } }
</style>
