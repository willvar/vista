<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { IconChevronLeft, IconChevronRight, IconPencilSearch, IconPlus } from '@tabler/icons-vue'
import { VistaAPIError, type WorkspaceEntry } from '@vista/client'
import { Button as VButton, Input as VInput, Modal as VModal } from './ui'
import { workspaceHome } from './client/workspaceScope'
import { workspaceIcon, workspaceIconPage, workspaceIconPages, type WorkspaceIcon } from './ui/workspaceIcons'
import { useWorkspace } from './composables/useWorkspace'
import { notifyResult } from './ui/resultToast'

const props = defineProps<{ open: boolean; mobilePageExit: import('./ui/mobilePageMotion').MobilePageExit; workspaces: WorkspaceEntry[]; currentId: string; loadFailed: boolean }>()
const emit = defineEmits<{
  cancel: []; closed: []; retry: []; save: [space: WorkspaceEntry, created: boolean]; remove: [id: string]; busy: [busy: boolean]
}>()
const { t } = useI18n({ useScope: 'global' })
const { client } = useWorkspace()
const lifetime = new AbortController()
onScopeDispose(() => lifetime.abort())
type WorkspaceAction = { kind: 'create' } | { kind: 'edit'; space: WorkspaceEntry; originalName: string }
const action = ref<WorkspaceAction>()
const confirmingDelete = ref(false)
const edit = computed(() => action.value?.kind === 'edit' ? action.value : undefined)
const target = computed(() => edit.value?.space)
const targetMissing = computed(() => !!target.value && !props.workspaces.some(p => p.id === target.value?.id))
const canDelete = computed(() => !!target.value && target.value.id !== 'default' && !targetMissing.value)
const title = computed(() => t(confirmingDelete.value ? 'workspaceDeleteTitle'
  : action.value?.kind === 'create' ? 'workspaceNew' : action.value?.kind === 'edit' ? 'workspaceEdit' : 'manageWorkspaces'))
const label = (p: WorkspaceEntry) => p.name || t('defaultWorkspace')
const nameId = useId()
const editorId = useId()
const name = ref('')
const iconDraft = ref<WorkspaceIcon>('')
const iconPageIndex = ref(0)
const iconPage = computed(() => workspaceIconPages[iconPageIndex.value]!)
const iconChoices = ref<HTMLFieldSetElement>()
const iconChanged = computed(() => iconDraft.value !== workspaceIcon(target.value?.icon).id)
const cleanName = computed(() => name.value.trim())
const tooLong = computed(() => new TextEncoder().encode(cleanName.value).length > 200)
const nameChanged = computed(() => !!edit.value && cleanName.value !== edit.value.originalName)
const editorOpen = computed(() => !!action.value && !confirmingDelete.value)
const editorReady = computed(() => !targetMissing.value && !!cleanName.value && !tooLong.value
  && (action.value?.kind === 'create' || nameChanged.value || iconChanged.value))
const error = ref('')
const validation = computed(() => !confirmingDelete.value && tooLong.value ? t('workspaceNameTooLong') : targetMissing.value && !error.value ? t('workspaceNotFound') : error.value)
const busy = ref(false)
const catalog = ref<HTMLUListElement>()
const addButton = ref<InstanceType<typeof VButton>>()
const cancelButton = ref<InstanceType<typeof VButton>>()
const deleteButton = ref<InstanceType<typeof VButton>>()
let previousWorkspace: string | undefined
const composing = ref(false)
const compositionEnded = ref(-Infinity)
let armed = false
watch([name, iconDraft], () => { if (!confirmingDelete.value) error.value = '' })
watch(() => props.open, open => { if (!open) reset() })

function reset() { action.value = undefined; confirmingDelete.value = false; name.value = ''; iconDraft.value = ''; iconPageIndex.value = 0; error.value = ''; composing.value = false; compositionEnded.value = -Infinity; armed = false }
function setBusy(value: boolean) { busy.value = value; emit('busy', value) }
function focusIconChoice() {
  const group = iconChoices.value
  const input = group?.querySelector<HTMLInputElement>('input:checked') ?? group?.querySelector<HTMLInputElement>('input')
  input?.focus()
}
async function moveIconPage(direction: -1 | 1) {
  const next = iconPageIndex.value + direction
  if (busy.value || targetMissing.value || next < 0 || next >= workspaceIconPages.length) return
  iconPageIndex.value = next
  await nextTick()
  // Bring the newly shown options into view on a short screen, without selecting one.
  focusIconChoice()
}
async function start(space?: WorkspaceEntry) {
  if (busy.value || action.value) return
  previousWorkspace = space?.id
  const originalName = space ? label(space) : ''
  action.value = space ? { kind: 'edit', space, originalName } : { kind: 'create' }
  name.value = originalName
  iconDraft.value = workspaceIcon(space?.icon).id
  iconPageIndex.value = workspaceIconPage(iconDraft.value)
  await nextTick()
  if (!props.open || !editorOpen.value) return
  const input = document.getElementById(nameId) as HTMLInputElement | null
  input?.focus()
  if (space) input?.select()
  armed = true
}
async function askDelete() {
  if (busy.value || !canDelete.value || confirmingDelete.value) return
  error.value = ''
  armed = false
  confirmingDelete.value = true
  await nextTick()
  if (!props.open || !confirmingDelete.value) return
  cancelButton.value?.$el.focus()
  armed = true
}
async function finishEditor() {
  reset()
  await nextTick()
  const row = previousWorkspace && catalog.value?.querySelector<HTMLElement>(`[data-space-edit="${CSS.escape(previousWorkspace)}"]`)
  const focusTarget = row || addButton.value?.$el
  focusTarget?.focus()
}
async function back() {
  if (busy.value) return
  if (!action.value) { emit('cancel'); return }
  if (confirmingDelete.value && !targetMissing.value) {
    confirmingDelete.value = false
    error.value = ''
    await nextTick()
    deleteButton.value?.$el.focus()
    return
  }
  await finishEditor()
}
async function submit(event?: SubmitEvent) {
  const step = action.value
  if (!step || busy.value || !armed || targetMissing.value) return
  const deleting = confirmingDelete.value
  const creating = step.kind === 'create'
  if (deleting ? !!event || !canDelete.value : !editorReady.value || composing.value || event && event.timeStamp - compositionEnded.value < 30) return
  const changes = deleting ? { confirm: 'delete-workspace' }
    : creating ? { name: cleanName.value, icon: iconDraft.value }
    : { ...(nameChanged.value ? { name: cleanName.value } : {}), ...(iconChanged.value ? { icon: iconDraft.value } : {}) }
  const id = 'space' in step ? step.space.id : ''
  setBusy(true)
  error.value = ''
  try {
    const path = creating ? '/workspaces' : `/workspaces/${encodeURIComponent(id)}`
    const result = await client.request<WorkspaceEntry | null>(path, {
      method: deleting ? 'DELETE' : creating ? 'POST' : 'PATCH', signal: lifetime.signal,
      body: JSON.stringify(changes),
    })
    if (deleting) {
      if (props.open && !lifetime.signal.aborted) notifyResult(t('resultWorkspaceDeleted'))
      emit('remove', id)
    }
    else if (result) { emit('save', result, creating); previousWorkspace = result.id }
  } catch (cause) {
    if (cause instanceof VistaAPIError && cause.code === 'workspace_cleanup_pending') {
      // The registry is committed; report the remaining local cleanup separately.
      error.value = t('workspaceCleanupPending')
      return
    }
    error.value = cause instanceof VistaAPIError && cause.status === 404 ? t('workspaceNotFound')
      : deleting ? t(cause instanceof VistaAPIError && cause.code === 'workspace_busy' ? 'workspaceDeleteBusy' : 'workspaceDeleteFailed')
      : t('workspaceSaveFailed')
    return
  } finally { setBusy(false) }
  await finishEditor()
}
</script>

<template>
  <v-modal :open="open" :history-back="!action" :mobile-page="!confirmingDelete" :mobile-page-exit="mobilePageExit" :title="title" centered :z-index="1200" destroy-on-hidden
    width="min(520px, calc(100vw - 32px))" class="workspace-manager" :close-label="t('close')"
    :close-disabled="busy" :keyboard="!busy" :mask-closable="!busy && !action" :footer="editorOpen ? undefined : null"
    :after-close="() => emit('closed')" @cancel="back">
    <template v-if="!action" #header-actions>
      <v-button ref="addButton" class="icon-button" variant="text" :disabled="!workspaces.length"
        :aria-label="t('workspaceNew')" :title="t('workspaceNew')" @click="start()">
        <template #icon><IconPlus aria-hidden="true" /></template>
      </v-button>
    </template>
    <template v-if="!action">
      <div v-if="loadFailed && !workspaces.length" class="workspace-load-error">
        <p class="space-error" role="alert">{{ t('workspaceLoadFailed') }}</p>
        <v-button @click="emit('retry')">{{ t('retry') }}</v-button>
      </div>
      <p v-else-if="!workspaces.length" class="workspace-loading" role="status">{{ t('uiLoading') }}</p>
      <ul v-else ref="catalog" class="workspace-catalog">
        <li v-for="space in workspaces" :key="space.id" class="workspace-entry" :data-space-id="space.id" :aria-current="space.id === currentId ? 'true' : undefined">
          <component :is="space.id === currentId ? 'div' : RouterLink" class="workspace-destination" :to="space.id !== currentId ? workspaceHome(space.id) : undefined"
            :replace="space.id !== currentId ? true : undefined">
            <span class="workspace-symbol" aria-hidden="true" :data-workspace-icon="workspaceIcon(space.icon).id">
              <component :is="workspaceIcon(space.icon).glyph" />
            </span>
            <span class="workspace-entry-name" :title="label(space)">{{ label(space) }}</span>
          </component>
          <small v-if="space.id === currentId" class="workspace-state is-current">{{ t('currentWorkspace') }}</small>
          <small v-else-if="space.id === 'default' && space.name" class="workspace-state">{{ t('defaultWorkspace') }}</small>
          <v-button variant="text" class="workspace-edit" :data-space-edit="space.id"
            :aria-label="t('workspaceEditAction', { name: label(space) })" :title="t('workspaceEdit')" @click="start(space)">
            <IconPencilSearch aria-hidden="true" />
          </v-button>
        </li>
      </ul>
    </template>
    <form v-else-if="editorOpen" :id="editorId" class="space-form" @submit.prevent="submit">
      <label :for="nameId">{{ t('workspaceName') }}</label>
      <v-input :id="nameId" v-model:value="name" :disabled="busy || targetMissing" maxlength="200"
        :aria-describedby="validation ? `${editorId}-error` : undefined"
        @compositionstart="composing = true" @compositionend="composing = false; compositionEnded = $event.timeStamp"
        @keydown.enter="($event.isComposing || composing || $event.keyCode === 229 || $event.timeStamp - compositionEnded < 30) && $event.preventDefault()" />
      <fieldset ref="iconChoices" class="workspace-icon-fieldset" :disabled="busy || targetMissing"
        :aria-describedby="validation ? `${editorId}-error` : undefined">
        <legend class="workspace-icon-label">{{ t('workspaceIconLabel') }}</legend>
        <span class="visually-hidden" role="status">{{ t('workspaceIconPageLabel', { group: t(iconPage.label), page: iconPageIndex + 1, total: workspaceIconPages.length }) }}</span>
        <div class="workspace-icon-choices">
          <label v-for="option in iconPage.options" :key="option.id" class="workspace-icon-option" :title="t(option.label)">
            <input v-model="iconDraft" type="radio" :name="`${editorId}-icon`" :value="option.id" :aria-label="t(option.label)" />
            <span aria-hidden="true"><component :is="option.glyph" /></span>
          </label>
          <v-button variant="text" shape="circle" class="workspace-icon-page-button" :disabled="busy || targetMissing || iconPageIndex === 0"
            :aria-label="t('uiPreviousPage')" :title="t('uiPreviousPage')" @click="moveIconPage(-1)">
            <IconChevronLeft aria-hidden="true" />
          </v-button>
          <v-button variant="text" shape="circle" class="workspace-icon-page-button" :disabled="busy || targetMissing || iconPageIndex === workspaceIconPages.length - 1"
            :aria-label="t('uiNextPage')" :title="t('uiNextPage')" @click="moveIconPage(1)">
            <IconChevronRight aria-hidden="true" />
          </v-button>
        </div>
      </fieldset>
    </form>
    <section v-else-if="target" class="space-delete">
      <p>{{ t('workspaceDeleteWarning', { name: label(target) }) }}</p>
      <p class="space-hint">{{ t('workspaceDeleteExternal') }}</p>
      <p v-if="validation" class="space-error" role="alert">{{ validation }}</p>
      <div class="space-actions">
        <v-button ref="cancelButton" :disabled="busy" @click="back">{{ t('cancel') }}</v-button>
        <v-button danger variant="primary" :loading="busy" :disabled="targetMissing" @click="submit()">{{ t('delete') }}</v-button>
      </div>
    </section>
    <template v-if="editorOpen" #footer>
      <div class="workspace-editor-footer">
        <p v-if="validation" :id="`${editorId}-error`" class="space-error" role="alert">{{ validation }}</p>
        <div class="workspace-editor-actions">
          <v-button v-if="canDelete" ref="deleteButton" variant="text" danger :disabled="busy" @click="askDelete">{{ t('workspaceDelete') }}</v-button>
          <div class="space-actions">
            <v-button :disabled="busy" @click="back">{{ t('cancel') }}</v-button>
            <v-button type="submit" :form="editorId" variant="primary" :loading="busy" :disabled="!editorReady">
              {{ t(action?.kind === 'create' ? 'create' : 'saveChanges') }}
            </v-button>
          </div>
        </div>
      </div>
    </template>
  </v-modal>
</template>

<style scoped>
/* Modal teleports the shell; scope these rules by its assigned class. */
:global(.workspace-manager .ui-modal-container) {
  display: flex; flex-direction: column;
  max-height: calc(var(--viewport-height) - 32px - var(--vista-safe-top, 0px) - var(--vista-safe-bottom, 0px));
}
:global(.workspace-manager .ui-modal-header) { gap: .625rem; margin-bottom: .875rem; }
:global(.workspace-manager .ui-modal-body) { min-height: 0; padding: 3px; margin: -3px; overflow-y: auto; overscroll-behavior: contain; }
:global(.workspace-manager .ui-modal-footer) { flex: none; margin-top: .75rem; }
.workspace-editor-footer { display: grid; gap: .5rem; width: 100%; min-width: 0; }
.workspace-editor-actions { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
.workspace-editor-actions .space-actions { margin-top: 0; margin-inline-start: auto; }
.workspace-catalog { padding: 0; margin: 0; list-style: none; border: 1px solid var(--border-subtle); border-radius: 11px; }
.workspace-entry { position: relative; display: flex; align-items: center; gap: .25rem; min-width: 0; padding-inline-end: .25rem; }
.workspace-entry:first-child { border-radius: 10px 10px 0 0; }
.workspace-entry:last-child { border-radius: 0 0 10px 10px; }
.workspace-entry:only-child { border-radius: 10px; }
.workspace-entry + .workspace-entry::before {
  content: ''; position: absolute; inset: 0 .75rem auto 3.5rem; border-top: 1px solid var(--border-subtle); pointer-events: none;
}
.workspace-destination {
  display: flex; flex: 1; align-items: center; min-width: 0; min-height: 54px; gap: .625rem; padding: .5rem .375rem .5rem .75rem;
  border-radius: inherit; color: var(--text); text-decoration: none;
}
.workspace-entry:has(a.workspace-destination:hover) { background: var(--surface-subtle); }
.workspace-symbol { display: grid; place-items: center; flex: none; width: 2rem; height: 2rem; border-radius: 8px; background: var(--surface-subtle); color: var(--muted); }
.workspace-symbol svg { width: 1.05rem; height: 1.05rem; }
.workspace-entry[aria-current='true'] .workspace-symbol { background: var(--accent-soft); color: var(--accent); }
.workspace-entry-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 550; }
.workspace-state { flex: none; max-width: 40%; overflow-wrap: anywhere; padding: .16rem .5rem; border-radius: 8px; background: var(--surface-subtle); color: var(--muted); font-size: 12px; line-height: 1.4; text-align: center; }
.workspace-state.is-current { background: var(--accent-soft); color: var(--accent); }
.workspace-edit.ui-btn { flex: none; width: 44px; height: 44px; padding: 0; color: var(--muted); }
.workspace-edit svg { width: 1.15rem; height: 1.15rem; }
.workspace-loading { margin: .5rem 0; color: var(--muted); }
.workspace-load-error { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
.workspace-icon-fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
.workspace-icon-label { padding: 0; margin: 0 0 .375rem; font-weight: 600; }
.workspace-icon-choices { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: .5rem; }
.workspace-icon-page-button.ui-btn {
  width: min(100%, 44px); min-width: 0; height: auto; aspect-ratio: 1; place-self: center; padding: 0;
  border-radius: 50%; background: var(--surface-subtle); color: var(--accent);
}
.workspace-icon-page-button.ui-btn:not(:disabled):hover { background: var(--hover); }
.workspace-icon-page-button.ui-btn:disabled { color: var(--faint); }
.workspace-icon-page-button svg { width: 1.2rem; height: 1.2rem; }
.workspace-icon-option { position: relative; display: block; }
.workspace-icon-option input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.workspace-icon-option input:disabled { cursor: default; }
.workspace-icon-option span { display: grid; place-items: center; min-height: 44px; border: 1px solid var(--border-subtle); border-radius: var(--control-radius); color: var(--muted); pointer-events: none; }
.workspace-icon-option svg { width: 1.3rem; height: 1.3rem; }
.workspace-icon-option input:not(:disabled):hover + span { background: var(--hover); }
.workspace-icon-option input:checked + span { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.workspace-icon-option input:focus-visible + span { outline: 2px solid var(--accent); outline-offset: 2px; }
.space-hint { color: var(--muted); }
.space-form { display: grid; gap: .55rem; }
.space-form label { font-weight: 600; }
.space-delete p { margin: 0 0 .65rem; overflow-wrap: anywhere; }
.space-error { color: var(--danger); margin: 0; }
.space-actions { margin-top: .5rem; display: flex; gap: .5rem; flex-wrap: wrap; justify-content: flex-end; }
@media (max-width: 440px), (max-height: 420px) {
  :global(.workspace-manager .ui-modal-container) { padding: .875rem 1rem; }
}
@media (max-width: 440px) { .workspace-icon-choices { grid-template-columns: repeat(5, minmax(0, 1fr)); } }
@media (max-width: 340px) { .workspace-icon-choices { gap: .375rem; } }
</style>
