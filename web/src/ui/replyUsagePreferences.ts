import { ref } from 'vue'

export const replyUsageFields = {
  model: 'replyUsageModel', input: 'usageInput', output: 'usageOutput', cache: 'usageCache',
  cacheHitRate: 'usageCacheHitRate', reasoning: 'usageReasoning',
  tps: 'usageTPS', ttft: 'usageTTFT', duration: 'replyUsageDuration', calls: 'replyUsageCalls',
} as const
export type ReplyUsageField = keyof typeof replyUsageFields
const storageKey = 'vista-hidden-reply-usage-fields'

function readHidden(value: string | null): Set<ReplyUsageField> {
  try {
    const fields = JSON.parse(value ?? '[]')
    if (Array.isArray(fields)) return new Set(fields.filter((field): field is ReplyUsageField => typeof field === 'string' && Object.hasOwn(replyUsageFields, field)))
  } catch { /* Use defaults if saved data is invalid. */ }
  return new Set()
}

function savedHidden() {
  try { return readHidden(localStorage.getItem(storageKey)) }
  catch { return new Set<ReplyUsageField>() }
}

const hidden = ref(savedHidden())
window.addEventListener('storage', event => {
  if (event.key === storageKey || event.key === null) hidden.value = readHidden(event.newValue)
})

export function showsReplyUsage(field: ReplyUsageField) { return !hidden.value.has(field) }
export function setReplyUsage(field: ReplyUsageField, visible: boolean) {
  if (visible) hidden.value.delete(field)
  else hidden.value.add(field)
  try { localStorage.setItem(storageKey, JSON.stringify([...hidden.value])); return true }
  catch { return false } // The selection still applies for this visit.
}
