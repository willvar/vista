import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { VistaAPIError, type DebugSettings, type DiagnosticStorageStats, type ServerStatus, type StateTopic, type VistaClient, type WorkspaceSnapshots } from '@vista/client'

type StateSync = {
  subscribe: (
    topics: StateTopic[],
    receive: (topics: StateTopic[], signal: AbortSignal, snapshots: WorkspaceSnapshots, revisions: Record<StateTopic, number>) => Promise<void>,
  ) => () => void
}

export function formatDiagnosticBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export function useDebugSettings(options: {
  client: VistaClient
  stateSync: StateSync
  open: Ref<boolean>
  status: Readonly<Ref<Pick<ServerStatus, 'debugMode' | 'debugRevision'> | null>>
  onSaved: (enabled: boolean, revision: string) => void
  onCleared?: () => void
}) {
  const settings = ref<DebugSettings | null>(null)
  const enabled = ref(false)
  const loading = ref(false)
  const saving = ref(false)
  const conflict = ref(false)
  const clearing = ref(false)
  const error = ref('')
  const clearError = ref('')
  let loadController: AbortController | undefined
  let clearController: AbortController | undefined
  let saveController: AbortController | undefined
  let generation = 0
  let statusGeneration = 0
  let unsubscribe: (() => void) | undefined

  const dirty = computed(() => !!settings.value && enabled.value !== settings.value.enabled)
  const ready = computed(() => !!settings.value && !loading.value)
  const diagnostics = computed<DiagnosticStorageStats | null>(() => settings.value?.diagnostics ?? null)

  function accept(value: DebugSettings, preserveDirty = false) {
    if (preserveDirty && settings.value && (dirty.value || conflict.value)) {
      // A background storage refresh must not rebase edits on an unseen revision.
      if (conflict.value || (settings.value.revision !== value.revision && value.enabled !== enabled.value)) {
        settings.value = { ...settings.value, diagnostics: value.diagnostics }
        conflict.value = true
        return
      }
    } else {
      enabled.value = value.enabled
    }
    settings.value = value
    conflict.value = false
  }

  async function load(signal?: AbortSignal, preserveDirty = false) {
    loadController?.abort()
    const controller = loadController = new AbortController()
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const revision = ++generation
    const atStatus = statusGeneration
    if (!settings.value || !preserveDirty) loading.value = true
    error.value = ''
    try {
      const value = await options.client.request<DebugSettings>('/debug', { signal: requestSignal })
      if (requestSignal.aborted || revision !== generation) return
      const live = options.status.value
      if (atStatus !== statusGeneration && live?.debugRevision) {
        accept({ ...value, enabled: !!live.debugMode, revision: live.debugRevision }, preserveDirty)
      } else {
        accept(value, preserveDirty)
      }
    } catch (cause) {
      if (!requestSignal.aborted && revision === generation) {
        error.value = cause instanceof Error ? cause.message : String(cause)
      }
    } finally {
      if (revision === generation) loading.value = false
    }
  }

  async function save(): Promise<boolean> {
    if (!dirty.value) return true
    if (saving.value || !ready.value || !settings.value || conflict.value) return false
    loadController?.abort()
    const controller = saveController = new AbortController()
    const atStatus = statusGeneration
    saving.value = true
    error.value = ''
    try {
      const value = await options.client.request<DebugSettings>('/debug', {
        method: 'PUT',
        body: JSON.stringify({ enabled: enabled.value, revision: settings.value.revision }),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return false
      // An SSE update may have superseded the PUT while its response was in flight.
      if (atStatus !== statusGeneration && options.status.value?.debugRevision !== value.revision) return !dirty.value
      accept(value)
      options.onSaved(value.enabled, value.revision)
      return true
    } catch (cause) {
      if (controller.signal.aborted) return false
      if (cause instanceof VistaAPIError && cause.status === 409) conflict.value = true
      else error.value = cause instanceof Error ? cause.message : String(cause)
      return false
    } finally {
      if (saveController === controller) saving.value = false
    }
  }

  async function clearDiagnostics(): Promise<boolean> {
    if (clearing.value || saving.value) return false
    clearController?.abort()
    const controller = clearController = new AbortController()
    clearing.value = true
    clearError.value = ''
    try {
      const result = await options.client.request<{ diagnostics: DiagnosticStorageStats }>('/diagnostics', {
        method: 'DELETE',
        signal: controller.signal,
      })
      if (controller.signal.aborted) return false
      loadController?.abort()
      if (settings.value) settings.value = { ...settings.value, diagnostics: result.diagnostics }
      options.onCleared?.()
      return true
    } catch (cause) {
      if (!controller.signal.aborted) {
        clearError.value = cause instanceof Error ? cause.message : String(cause)
      }
      return false
    } finally {
      if (clearController === controller) clearing.value = false
    }
  }

  watch(() => options.status.value?.debugRevision, revision => {
    if (!revision) return
    statusGeneration++
    if (!settings.value || settings.value.revision === revision) return
    accept({ ...settings.value, revision, enabled: !!options.status.value?.debugMode }, true)
  }, { flush: 'sync' })

  watch(options.open, isOpen => {
    unsubscribe?.(); unsubscribe = undefined
    loadController?.abort()
    clearController?.abort()
    saveController?.abort()
    generation++
    conflict.value = false
    saving.value = false
    clearError.value = ''
    if (!isOpen) {
      settings.value = null
      loading.value = false
      clearing.value = false
      error.value = ''
      return
    }
    void load(undefined, false)
    let seenRevision: number | undefined
    unsubscribe = options.stateSync.subscribe(['diagnostics'], async (_, signal, __, revisions) => {
      const current = revisions.diagnostics
      if (seenRevision === undefined) {
        seenRevision = current
        return
      }
      if (current === seenRevision) return
      seenRevision = current
      await load(signal, true)
    })
  }, { immediate: true })

  onScopeDispose(() => {
    unsubscribe?.()
    loadController?.abort()
    clearController?.abort()
    saveController?.abort()
  })

  return {
    settings,
    enabled,
    diagnostics,
    loading,
    saving,
    clearing,
    error,
    conflict,
    clearError,
    dirty,
    ready,
    load,
    save,
    clearDiagnostics,
  }
}
