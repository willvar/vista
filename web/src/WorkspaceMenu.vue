<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { IconExternalLink, IconSettings } from '@tabler/icons-vue'
import type { WorkspaceEntry } from '@vista/client'
import { Button as VButton, Popover as VPopover } from './ui'
import { workspaceIcon } from './ui/workspaceIcons'
import WorkspaceManager from './WorkspaceManager.vue'
import { workspaceHome, routeWorkspaceId } from './client/workspaceScope'
import { useRouteLayer } from './composables/routeLayers'
import { useWorkspace } from './composables/useWorkspace'

const { t } = useI18n({ useScope: 'global' })
const { client, stateSync, mobileSessionsOpen, drawerEntryOpen, workspaceId, scopeActive, leaveMissingWorkspace } = useWorkspace()
const manager = useRouteLayer('workspaces', to => routeWorkspaceId(to.params) === workspaceId)
const managerOpen = computed(() => manager.current.value !== undefined)
const pickerOpen = ref(false)
const openingManager = ref(false)
const workspaces = shallowRef<WorkspaceEntry[]>([])
const readError = ref(false)
const trigger = ref<InstanceType<typeof VButton>>()
const busy = ref(false)
manager.onLeave(() => !busy.value)
const visible = computed(() => pickerOpen.value || openingManager.value || managerOpen.value)
const label = (p: WorkspaceEntry) => p.name || t('defaultWorkspace')
const sidebarEntry = shallowRef<WorkspaceEntry>()
const listedCurrent = computed(() => workspaces.value.find(p => p.id === workspaceId))
const current = computed(() => listedCurrent.value ?? sidebarEntry.value)
const currentLabel = computed(() => current.value ? label(current.value) : t(workspaceId === 'default' ? 'defaultWorkspace' : 'workspaces'))
const entries = computed(() => listedCurrent.value ? [listedCurrent.value, ...workspaces.value.filter(p => p.id !== workspaceId)] : workspaces.value)

let revision = 0
let readVersion = 0
let reading: { signal: AbortSignal; request: Promise<void> } | undefined
const lifetime = new AbortController()
function accept(items: WorkspaceEntry[]) { revision++; workspaces.value = items; readError.value = false }
function load(signal = lifetime.signal, latest = false) {
  if (!latest && reading && !reading.signal.aborted) return reading.request
  const version = readVersion = ++revision
  const request = (async () => {
    try {
      const items = await client.request<WorkspaceEntry[]>('/workspaces', { signal })
      if (version === revision && !signal.aborted) accept(items)
    } catch {
      if (version === revision && !signal.aborted) readError.value = true
    } finally {
      if (reading?.signal === signal && version === readVersion) reading = undefined
    }
  })()
  reading = { signal, request }
  return request
}
watch(visible, (open, _, cleanup) => {
  if (!open) return
  const controller = new AbortController()
  let delivered = false
  const stop = stateSync.subscribe(['workspaces'], async (_, signal, point) => {
    if (point.workspaces) accept(point.workspaces)
    else await load(signal, delivered)
    delivered = true
  })
  if (!workspaces.value.length && !stateSync.snapshot()) void load(controller.signal)
  cleanup(() => { stop(); controller.abort() })
}, { immediate: true })
// Only the active identity is needed for the sidebar before either list opens.
if (!managerOpen.value) {
  void client.request<WorkspaceEntry>(`/workspaces/${encodeURIComponent(workspaceId)}`, { signal: lifetime.signal })
    .then(entry => { if (!lifetime.signal.aborted && !listedCurrent.value) sidebarEntry.value = entry }).catch(() => {})
}
onScopeDispose(() => lifetime.abort())
watch(mobileSessionsOpen, open => { if (!open) pickerOpen.value = false })

function openManager() {
  openingManager.value = true
  pickerOpen.value = false
}
async function finishSwitcherExit() {
  if (!openingManager.value) return
  try {
    // Exit first: the popover must finish returning focus before the modal traps it.
    if (scopeActive()) await manager.open()
  } finally { openingManager.value = false }
}
function save(p: WorkspaceEntry, created: boolean) {
  const exists = workspaces.value.some(item => item.id === p.id)
  if (exists || created) accept(exists ? workspaces.value.map(item => item.id === p.id ? p : item) : [...workspaces.value, p])
}
function remove(id: string) {
  if (id === workspaceId) leaveMissingWorkspace()
  else accept(workspaces.value.filter(p => p.id !== id))
}
</script>

<template>
  <v-popover v-model:open="pickerOpen" placement="topLeft" :positioning="{ overlap: false, flip: false }"
    root-class="workspace-popover" :aria-label="t('workspaces')" @exit-complete="finishSwitcherExit">
    <v-button ref="trigger" class="workspace-trigger" variant="text" :aria-label="t('workspaces')" :title="currentLabel">
      <span class="workspace-avatar" aria-hidden="true" :data-workspace-icon="workspaceIcon(current?.icon).id">
        <component :is="workspaceIcon(current?.icon).glyph" />
      </span>
      <span class="workspace-name">{{ currentLabel }}</span>
    </v-button>
    <template #content>
      <div class="workspace-picker">
        <header class="workspace-picker-header">
          <strong>{{ t('workspaces') }}</strong>
          <small>{{ t('workspacePickerHint') }}</small>
        </header>
        <ul class="workspace-choices" :aria-busy="!workspaces.length && !readError">
          <li v-if="readError && !workspaces.length" class="workspace-picker-message">
            <small role="alert">{{ t('workspaceLoadFailed') }}</small><v-button variant="text" @click="load()">{{ t('retry') }}</v-button>
          </li>
          <li v-else-if="!workspaces.length" class="workspace-picker-message" role="status">{{ t('uiLoading') }}</li>
          <li v-for="p in entries" :key="p.id" :data-workspace-id="p.id" :aria-current="p.id === workspaceId ? 'true' : undefined"
            class="workspace-choice" :class="{ 'workspace-current': p.id === workspaceId }">
            <component :is="p.id === workspaceId ? 'div' : RouterLink" class="workspace-switch-link" :to="p.id !== workspaceId ? workspaceHome(p.id) : undefined"
              :replace="p.id !== workspaceId && drawerEntryOpen ? true : undefined">
              <span class="workspace-avatar" aria-hidden="true" :data-workspace-icon="workspaceIcon(p.icon).id">
                <component :is="workspaceIcon(p.icon).glyph" />
              </span>
              <span class="workspace-choice-label">
                <span>{{ label(p) }}</span><small v-if="p.id === workspaceId">{{ t('currentWorkspace') }}</small>
              </span>
            </component>
            <a v-if="p.id !== workspaceId" class="workspace-tab-link" :href="workspaceHome(p.id)" target="_blank" rel="noopener"
              :aria-label="t('workspaceNewTab')" :aria-description="label(p)" :title="t('workspaceNewTab')"><IconExternalLink aria-hidden="true" /></a>
          </li>
        </ul>
        <footer class="workspace-picker-footer">
          <v-button class="workspace-manage" variant="text" @click="openManager">
            <IconSettings aria-hidden="true" />{{ t('manageWorkspaces') }}
          </v-button>
        </footer>
      </div>
    </template>
  </v-popover>
  <WorkspaceManager :open="managerOpen" :mobile-page-exit="manager.pageExit" :workspaces="workspaces" :current-id="workspaceId" :load-failed="readError"
    @cancel="manager.close()" @retry="load()" @save="save" @remove="remove" @busy="busy = $event"
    @closed="trigger?.$el.focus({ preventScroll: true })" />
</template>

<style scoped>
.workspace-trigger.ui-btn { min-height: 44px; gap: .5rem; padding: .35rem .5rem; }
.workspace-trigger[aria-expanded="true"] { background: var(--hover); }
.workspace-avatar {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 1.625rem;
  height: 1.625rem;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: .875rem;
  font-weight: 650;
  line-height: 1;
}
.workspace-avatar svg,.workspace-choice svg { width: 1rem; height: 1rem; }
.workspace-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
:global(.workspace-popover > .ui-popover-inner) { padding: 0; }
.workspace-picker {
  display: flex;
  flex-direction: column;
  width: min(20rem, calc(100vw - 28px));
  max-height: min(28rem, calc(var(--available-height, var(--viewport-height)) - 2px));
  overflow: hidden;
  border-radius: inherit;
}
.workspace-picker-header { flex: none; padding: .6rem .75rem; border-bottom: 1px solid var(--border-subtle); }
.workspace-picker-header small { display: block; color: var(--muted); font-size: .8em; overflow-wrap: anywhere; }
.workspace-choices {
  list-style: none;
  margin: 0;
  min-height: 0;
  padding: .25rem .375rem;
  overflow-y: auto;
  scrollbar-width: thin;
  overscroll-behavior: contain;
}
.workspace-choice { display: flex; gap: .125rem; border-radius: var(--control-radius); }
.workspace-choice + .workspace-choice { margin-block-start: .375rem; }
.workspace-choice .workspace-switch-link,.workspace-choice .workspace-tab-link {
  display: flex;
  align-items: center;
  min-height: 44px;
  padding: .3rem .5rem;
  border-radius: var(--control-radius);
  color: var(--text);
  text-decoration: none;
}
.workspace-choice a:hover,.workspace-choice a:focus-visible { background: var(--hover); }
.workspace-choice a:focus-visible { outline-offset: -2px; }
.workspace-switch-link { flex: 1; gap: .5rem; min-width: 0; overflow-wrap: anywhere; }
.workspace-choice-label { min-width: 0; }
.workspace-choice-label small { display: block; color: var(--muted); }
.workspace-current { background: var(--surface-subtle); }
.workspace-current .workspace-choice-label > span { font-weight: 650; }
.workspace-choice .workspace-tab-link { flex: none; justify-content: center; width: 44px; height: auto; min-height: 44px; padding: 0; color: var(--muted); }
.workspace-picker-footer { flex: none; padding: .25rem .375rem; border-top: 1px solid var(--border-subtle); }
.workspace-manage.ui-btn { width: 100%; min-height: 44px; height: auto; padding-inline: .5rem; justify-content: flex-start; gap: .5rem; }
.workspace-manage svg { width: 1rem; height: 1rem; }
.workspace-picker-message { padding: .5rem .4rem; }
.workspace-read-error { display: flex; align-items: center; flex-wrap: wrap; gap: .3rem; overflow-wrap: anywhere; }
.workspace-form-error { margin: .3rem 0 0; color: var(--danger); font-size: .875rem; }
@media (max-height: 385px) {
  .workspace-picker-header { padding-block: .35rem; }
}
</style>
