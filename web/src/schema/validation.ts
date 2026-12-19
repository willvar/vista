import type { ErrorObject } from 'ajv'
import type { ControlProps } from '@jsonforms/core'
import { computed, inject, onScopeDispose, ref, watch, type Ref } from 'vue'

let activePointers = 0
let listeningPointers = false
const afterPointer = new Set<() => void>()

function flushAfterPointer() {
  if (activePointers > 0) return
  setTimeout(() => {
    if (activePointers > 0) return
    const callbacks = [...afterPointer]
    afterPointer.clear()
    for (const callback of callbacks) callback()
  }, 0)
}

function ensurePointerTracking() {
  if (listeningPointers || typeof window === 'undefined') return
  listeningPointers = true
  window.addEventListener('pointerdown', () => { activePointers++ }, true)
  const release = () => {
    if (activePointers > 0) activePointers--
    flushAfterPointer()
  }
  window.addEventListener('pointerup', release, true)
  window.addEventListener('pointercancel', release, true)
  window.addEventListener('blur', () => { activePointers = 0; flushAfterPointer() })
}

export function useControlErrors(control: Ref<Pick<ControlProps, 'errors' | 'uischema'>>) {
  ensurePointerTracking()
  const blurred = ref(false)
  const resetEpoch = inject<Ref<number> | undefined>('vista-schema-reset-epoch', undefined)
  const showAllErrors = inject<Ref<boolean> | undefined>('vista-schema-show-errors', undefined)
  let pending: (() => void) | undefined
  const clearPending = () => {
    if (!pending) return
    afterPointer.delete(pending)
    pending = undefined
  }
  if (resetEpoch) watch(resetEpoch, () => { clearPending(); blurred.value = false })
  onScopeDispose(clearPending)
  const errors = computed(() => control.value.uischema.options?.showErrorsOnBlur !== false && !blurred.value && !showAllErrors?.value ? '' : control.value.errors)
  function onFocusout(event: FocusEvent) {
    const container = event.currentTarget as HTMLElement | null
    if (event.relatedTarget instanceof Node && container?.contains(event.relatedTarget)) return
    if (activePointers > 0) {
      clearPending()
      pending = () => {
        pending = undefined
        if (container?.isConnected && !container.contains(container.ownerDocument.activeElement)) blurred.value = true
      }
      afterPointer.add(pending)
      return
    }
    blurred.value = true
  }
  return { errors, onFocusout }
}

export type FormIssue = { path: string; message: string }
export function additionalErrors(issues: FormIssue[]): ErrorObject[] {
  return issues.map(issue => ({ keyword: 'business', instancePath: issue.path, schemaPath: '', params: {}, message: issue.message }))
}

export function validationMessage(error: ErrorObject, t: (key: string, values?: Record<string, string | number>) => string): string {
  const limit = error.params.limit
  switch (error.keyword) {
    case 'business': return error.message || t('configFieldInvalid')
    case 'required': return t('configFieldRequired')
    case 'type': return t(error.params.type === 'integer' ? 'configFieldInteger' : error.params.type === 'number' ? 'configFieldNumber' : 'configFieldInvalid')
    case 'minimum': return t('configFieldMinimum', { limit })
    case 'maximum': return t('configFieldMaximum', { limit })
    case 'minLength': return error.params.limit === 1 ? t('configFieldRequired') : t('configFieldMinLength', { limit })
    case 'maxLength': return t('configFieldMaxLength', { limit })
    case 'minItems': return t('configFieldMinItems', { limit })
    case 'maxItems': return t('configFieldMaxItems', { limit })
    case 'uniqueItems': return t('configFieldUniqueItems')
    case 'enum': case 'const': return t('configFieldOption')
    case 'pattern': {
      if (error.data === '' && (error.parentSchema as { minLength?: number } | undefined)?.minLength) return ''
      const pattern = String(error.params.pattern ?? '')
      return pattern === '\\S' || pattern === '[^ ]' ? t('configFieldRequired') : t('configFieldInvalid')
    }
    case 'if': return '' // The failing branch already supplies its specific field errors.
    default: return t('configFieldInvalid')
  }
}
