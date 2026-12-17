<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Alert as VAlert, Button as VButton, Input as VInput, Spin as VSpin } from './ui'
import { IconTrash } from '@tabler/icons-vue'
import { useWorkspace } from './composables/useWorkspace'
import { formatDateTime } from './ui/datetime.ts'
import { notifyResult } from './ui/resultToast'
import BatchOperationModal from './BatchOperationModal.vue'
import ResourceStorageDestination from './ResourceStorageDestination.vue'
import { VistaAPIError, type ResourceStorageRequest, type ResourceStorageStatus as Status } from '@vista/client'

const emit = defineEmits<{ 'modal-open': [open: boolean] }>()
const { t, locale } = useI18n({ useScope: 'global' })
const { client, stateSync } = useWorkspace()
const status = ref<Status>({ phase: 'idle', deletedCount: 0, deletedBytes: 0 })
const error = ref('')
const cleanOpen = ref(false)
const destinationOpen = ref(false), snapshotEpoch = ref(0)
const destinationSettings = ref<InstanceType<typeof ResourceStorageDestination>>()
defineExpose({ headerAction: computed(() => destinationSettings.value?.headerAction) })
const cleanPhase = ref<'confirm' | 'running' | 'complete'>('confirm')
const cleanFailure = ref('')
const cleanResult = ref('')
let cleanAccepted = false
const cleanMessage = computed(() => t('resourceStorageCleanConfirm', {
  files: t('resourceStorageCount', { count: status.value.stats?.cleanableCount || 0 }),
  size: size(status.value.stats?.cleanableBytes || 0),
}))
const submitting = ref(false)
const busy = computed(() => submitting.value || status.value.phase === 'running')
const cleanProgress = computed(() => status.value.deletedCount
  ? t('resourceStorageFreed', { count: status.value.deletedCount, size: size(status.value.deletedBytes) })
  : t('resourceStorageCleaning'))
const controller = new AbortController()
let revision = 0
let disposed = false
function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024, index = 0
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++ }
  return `${value.toLocaleString(locale.value, { maximumFractionDigits: 1 })} ${units[index]}`
}
function accept(result: Status) {
  if (disposed) return
  status.value = result
  error.value = result.error || ''
  settleClean()
}
function settleClean() {
  if (!cleanOpen.value || cleanPhase.value !== 'running' || !cleanAccepted || busy.value) return
  cleanFailure.value = error.value
  cleanResult.value = t('resourceStorageFreed', { count: status.value.deletedCount, size: size(status.value.deletedBytes) })
  if (error.value) cleanPhase.value = 'complete'
  else cleanOpen.value = false
}
function showClean() {
  if (busy.value || !status.value.stats?.cleanableCount) return
  error.value = ''
  cleanFailure.value = ''
  cleanPhase.value = 'confirm'
  cleanOpen.value = true
}
function cancelClean() {
  if (cleanPhase.value !== 'running') cleanOpen.value = false
}
async function readStorage(signal = controller.signal, propagate = false) {
  const request = ++revision
  try {
    const result = await client.request<Status>('/resource-storage', { signal })
    if (!signal.aborted && request === revision) accept(result)
  } catch (failure) {
    if (!disposed && !signal.aborted && request === revision) error.value = String(failure)
    if (propagate) throw failure
  }
}
function acceptDestination(result: Status, epoch: number) {
  if (snapshotEpoch.value !== epoch) return
  revision++; accept(result)
}
const unsubscribe = stateSync.subscribe(['storage'], async (_, signal, snapshots) => {
  snapshotEpoch.value++
  if (snapshots.storage) { revision++; accept(snapshots.storage) }
  else await readStorage(signal, true)
})

const capacity = computed(() => status.value.capacity)
const remote = computed(() => status.value.config?.current.kind === 's3')
const unlimited = computed(() => capacity.value?.limitBytes === 0)
const editing = ref<string>(), amount = ref(''), resizing = ref(false), feedback = ref('')
const minimum = computed(() => Math.max(1, Math.ceil(((capacity.value?.usedBytes || 0) + (capacity.value?.reservedBytes || 0)) / 1048576)))
const stale = computed(() => editing.value !== status.value.config?.revision)
const bytes = computed(() => Number(amount.value) * 1048576)
const valid = computed(() => /^\d+$/.test(amount.value) && Number.isSafeInteger(bytes.value) &&
  (Number(amount.value) >= minimum.value || remote.value && bytes.value === 0))
const blocked = computed(() => busy.value || resizing.value || ['syncing', 'failed', 'cancelling'].includes(status.value.config?.migration?.phase || ''))
function editCapacity() {
  editing.value = status.value.config?.revision
  amount.value = capacity.value?.limitBytes ? String(Math.ceil(capacity.value.limitBytes / 1048576)) : remote.value ? '0' : ''
  feedback.value = ''
}
async function resize() {
  if (blocked.value || stale.value || !valid.value || editing.value === undefined || bytes.value === capacity.value?.limitBytes) return
  const input: ResourceStorageRequest = { action: 'capacity', revision: editing.value, capacityBytes: bytes.value }
  const epoch = snapshotEpoch.value
  resizing.value = true
  feedback.value = ''
  try {
    const result = await client.request<Status>('/resource-storage', { method: 'POST', body: JSON.stringify(input), signal: controller.signal })
    if (controller.signal.aborted) return
    acceptDestination(result, epoch)
    editing.value = undefined
    notifyResult(t('storageResized'))
  } catch (failure) {
    const code = failure instanceof VistaAPIError && failure.status
    feedback.value = code === 507 ? 'storageFull' : code === 409 ? 'storageChanged' : 'storageResizeFailed'
    if (code === 409 && epoch === snapshotEpoch.value) await readStorage()
  } finally { resizing.value = false }
}

async function start(action: 'scan' | 'clean') {
  if (busy.value) return
  if (action === 'scan') cleanOpen.value = false
  const request = ++revision
  submitting.value = true
  error.value = ''
  if (action === 'clean') { cleanAccepted = false; cleanPhase.value = 'running' }
  try {
    const result = await client.request<Status>('/resource-storage', { method: 'POST', body: JSON.stringify({ action }), signal: controller.signal })
    if (disposed) return
    if (request === revision) accept(result)
    if (action === 'clean') {
      cleanAccepted = result.action === 'clean'
      if (!cleanAccepted) {
        error.value = t('resourceStorageScanning')
        cleanPhase.value = 'confirm'
      }
    }
  }
  catch (failure) {
    if (!disposed) { error.value = String(failure); if (action === 'clean') cleanPhase.value = 'confirm' }
  }
  finally { submitting.value = false; if (!disposed) settleClean() }
}
watch([cleanOpen, destinationOpen], ([clean, destination]) => emit('modal-open', clean || destination), { flush: 'sync' })
onBeforeUnmount(() => { disposed = true; controller.abort(); unsubscribe(); emit('modal-open', false) })
const cards = computed(() => [
  { label: 'resourceStorageTotal', bytes: status.value.stats?.totalBytes, count: status.value.stats?.totalCount },
  { label: 'resourceStorageReferenced', bytes: status.value.stats?.referencedBytes, count: status.value.stats?.referencedCount },
  { label: 'resourceStorageCleanable', bytes: status.value.stats?.cleanableBytes, count: status.value.stats?.cleanableCount },
])
</script>

<template>
  <div class="settings-content resource-storage-settings">
    <ResourceStorageDestination ref="destinationSettings" :configuration="status.config" :snapshot-epoch="snapshotEpoch" @changed="acceptDestination" @modal-open="destinationOpen = $event" />
    <div><h3>{{ t('resourceStorageTitle') }}</h3><p class="storage-description">{{ t('resourceStorageHint') }}</p></div>
    <section v-if="capacity" class="storage-capacity">
      <div class="storage-actions">
        <strong>{{ t('storageCapacitySummary', { label: t('storageCapacity'), limit: unlimited ? t('storageUnlimited') : size(capacity.limitBytes) }) }}</strong>
        <v-button v-if="editing === undefined && status.config" size="small" :disabled="blocked" @click="editCapacity">{{ t('storageResize') }}</v-button>
      </div>
      <small v-if="unlimited" class="storage-description">{{ t(remote ? 'storageUnlimitedRemoteHint' : 'storageUnlimitedLocalHint') }}</small>
      <dl>
        <div v-if="!unlimited"><dt>{{ t('storageAvailable') }}</dt><dd>{{ size(capacity.availableBytes) }}</dd></div>
        <div><dt>{{ t('storageUsed') }}</dt><dd>{{ size(capacity.usedBytes) }}</dd></div>
        <div><dt>{{ t('storageReserved') }}</dt><dd>{{ size(capacity.reservedBytes) }}</dd></div>
      </dl>
      <small v-if="capacity.emergencyTargetBytes && (!remote || capacity.emergencyBytes)" class="storage-description">{{ t('storageOverhead', { size: size(capacity.emergencyBytes), target: size(capacity.emergencyTargetBytes) }) }}</small>
      <template v-if="editing !== undefined">
        <v-alert v-if="!remote && !capacity.configured" type="warning" show-icon :message="t('storageFirstLocalLimit')" />
        <div class="storage-actions">
          <label>{{ t('storageCapacity') }} (MiB) <v-input v-model:value="amount" inputmode="numeric" :disabled="resizing" :aria-invalid="!valid" @update:value="feedback = ''" @keydown.enter="resize" /></label>
          <v-button variant="primary" :disabled="blocked || stale || !valid || bytes === capacity.limitBytes" :loading="resizing" @click="resize">{{ t('saveChanges') }}</v-button>
          <v-button :disabled="resizing" @click="editing = undefined; feedback = ''">{{ t('cancel') }}</v-button>
        </div>
        <small class="storage-description">{{ t('storageMinimum', { size: minimum }) }} {{ remote ? t('storageZero') : '' }}</small>
      </template>
      <small v-if="editing !== undefined && stale && !resizing" role="alert">{{ t('storageChanged') }}</small>
      <small v-else-if="feedback" :role="editing === undefined ? 'status' : 'alert'">{{ t(feedback) }}</small>
    </section>
    <div class="storage-cards">
      <div v-for="card in cards" :key="card.label" class="storage-card">
        <span>{{ t(card.label) }}</span><strong>{{ card.bytes === undefined ? '—' : size(card.bytes) }}</strong>
        <small>{{ card.count === undefined ? '—' : t('resourceStorageCount', { count: card.count }) }}</small>
      </div>
    </div>
    <p class="storage-description">{{ t('resourceStorageRetention') }}</p>
    <div class="storage-actions">
      <v-button :disabled="busy || !status.stats?.cleanableCount" @click="showClean"><template #icon><IconTrash aria-hidden="true" /></template>{{ t('resourceStorageClean') }}</v-button>
    </div>
    <div v-if="!cleanOpen && (busy || cleanResult && !error)" class="storage-progress" role="status" aria-live="polite">
      <template v-if="busy"><v-spin /><span>{{ t(status.action === 'clean' ? 'resourceStorageCleaning' : 'resourceStorageScanning') }}<template v-if="status.action === 'clean' && status.deletedCount"> {{ t('resourceStorageFreed', { count: status.deletedCount, size: size(status.deletedBytes) }) }}</template></span></template>
      <span v-else>{{ cleanResult }}</span>
    </div>
    <small v-if="status.stats" class="storage-description">{{ t('resourceStorageScannedAt', { time: formatDateTime(status.stats.scannedAt, locale) }) }}</small>
    <v-alert v-if="error && !cleanOpen" type="error" show-icon :message="error" />
    <v-button v-if="error && !cleanOpen" :disabled="busy" @click="start('scan')">{{ t('retry') }}</v-button>
  </div>
  <BatchOperationModal :open="cleanOpen" :title="t('resourceStorageClean')" :phase="cleanPhase"
    :total="status.stats?.cleanableCount ?? 0" :progress-label="cleanPhase === 'complete' ? cleanResult : cleanProgress" :confirm-text="t('delete')" danger
    :confirm-disabled="busy" :error="cleanFailure" @confirm="start('clean')" @cancel="cancelClean">
    <template #confirmation><p class="clean-confirmation">{{ cleanMessage }}</p><v-alert v-if="error" type="error" show-icon :message="error" /></template>
  </BatchOperationModal>
</template>

<style scoped>
.resource-storage-settings{display:flex;flex-direction:column;gap:20px}
.resource-storage-settings h3{margin:0 0 8px;font-size:18px}
.storage-description{margin:0;color:var(--text-secondary);line-height:1.65}
.storage-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.storage-card{display:flex;flex-direction:column;gap:10px;min-width:0;padding:18px;border:1px solid var(--border);border-radius:12px;background:var(--surface)}
.storage-card>span,.storage-card>small{color:var(--text-secondary)}
.storage-card>small,small.storage-description{font-size:var(--font-size-small)}
.storage-card>strong{font-size:24px;font-weight:bold;overflow-wrap:anywhere}
.storage-actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.storage-capacity{display:grid;min-width:0;gap:12px;overflow-wrap:anywhere}
.storage-capacity dl{display:flex;flex-wrap:wrap;gap:10px 24px;margin:0}
.storage-capacity dl>div{display:flex;gap:.4rem;flex-wrap:wrap}
.storage-capacity dt{color:var(--text-secondary)}
.storage-capacity dd{margin:0;font-weight:600}
.storage-capacity label{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.storage-capacity .ui-input{width:min(10rem,100%)}
.storage-capacity [role=alert]{color:var(--danger)}
.storage-actions>.ui-btn{max-width:100%;height:auto;min-height:var(--control-height);white-space:normal}
.storage-progress{display:flex;align-items:center;gap:10px;min-height:24px;color:var(--text-secondary)}
.clean-confirmation{margin:0 0 1rem;overflow-wrap:anywhere}
@media(max-width:600px){.storage-cards{grid-template-columns:1fr}.storage-card{display:grid;grid-template-columns:1fr auto;align-items:center;padding:14px}.storage-card>strong{grid-column:2;grid-row:1/3}.storage-card>small{grid-column:1}}
</style>
