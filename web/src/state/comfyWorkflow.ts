export const MAX_COMFY_WORKFLOW_BYTES = 128 * 1024

export type ComfyWorkflowNode = {
  id: string
  classType: string
  title: string
  label: string
  stringFields: string[]
  hasSeed: boolean
}

export type ComfyWorkflowSuggestions = {
  promptNode?: string
  promptField?: string
  outputNode?: string
  imageNode?: string
  imageField?: string
}

export type ComfyWorkflowParseResult =
  | { ok: true; workflow: Record<string, unknown>; nodes: ComfyWorkflowNode[]; suggested: ComfyWorkflowSuggestions }
  | { ok: false; error: 'invalid' | 'ui_format' | 'empty' }

const PROMPT_FIELDS = ['text', 't5xxl', 'prompt', 'clip_l', 'positive', 'string']
const IMAGE_FIELDS = ['image', 'ref_image', 'start_image', 'first_frame']

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function compareNodeIds(a: string, b: string) {
  const numA = Number(a), numB = Number(b)
  if (Number.isFinite(numA) && Number.isFinite(numB) && String(numA) === a && String(numB) === b) return numA - numB
  return a.localeCompare(b)
}

export function pickPreferredField(fields: readonly string[], preferred: readonly string[]): string | undefined {
  for (const name of preferred) {
    if (fields.includes(name)) return name
  }
  return fields[0]
}

export function pickPromptField(fields: readonly string[]): string | undefined {
  return pickPreferredField(fields, PROMPT_FIELDS)
}

export function pickImageField(fields: readonly string[]): string | undefined {
  return pickPreferredField(fields, IMAGE_FIELDS)
}

function promptScore(node: ComfyWorkflowNode): number {
  if (!node.stringFields.length) return -1
  const text = `${node.classType} ${node.title}`
  const negative = /\bneg(?:ative)?\b|负面|反向/i.test(text)
  const positive = /\bpos(?:itive)?\b|正面|正向/i.test(text)
  const encoder = /clip.*text|text.*encode|prompt|string/i.test(text)
  const hasPreferredField = PROMPT_FIELDS.some(field => node.stringFields.includes(field))
  if (encoder && !negative) return 100 + (positive ? 20 : 0) + (hasPreferredField ? 10 : 0)
  if (hasPreferredField && !negative) return 40
  if (encoder && negative) return 20
  return 1
}

function outputScore(node: ComfyWorkflowNode, kind: 'image' | 'video'): number {
  const text = `${node.classType} ${node.title}`
  if (kind === 'video') {
    if (/save.*video|vhs_videocombine|saveanimated|savewebm/i.test(text)) return 100
    if (/save.*image|preview.*image/i.test(text)) return 50
  } else {
    if (/save.*image/i.test(text)) return 100
    if (/preview.*image/i.test(text)) return 80
    if (/saveanimated/i.test(text)) return 60
  }
  if (/save|output/i.test(text)) return 30
  return 0
}

function imageInputScore(node: ComfyWorkflowNode): number {
  if (!node.stringFields.length) return -1
  const text = `${node.classType} ${node.title}`
  if (/load.*image/i.test(text)) return 100 + (node.stringFields.includes('image') ? 10 : 0)
  if (IMAGE_FIELDS.some(field => node.stringFields.includes(field))) return 30
  return 0
}

export function parseComfyWorkflow(payload: unknown, kind: 'image' | 'video'): ComfyWorkflowParseResult {
  if (!isRecord(payload)) return { ok: false, error: 'invalid' }
  if (Array.isArray(payload.nodes) && (Array.isArray(payload.links) || 'last_node_id' in payload)) {
    return { ok: false, error: 'ui_format' }
  }
  const nodes: ComfyWorkflowNode[] = []
  for (const [id, raw] of Object.entries(payload)) {
    if (!isRecord(raw) || !isRecord(raw.inputs)) continue
    const classType = typeof raw.class_type === 'string' ? raw.class_type.trim() : ''
    const metaTitle = isRecord(raw._meta) && typeof raw._meta.title === 'string' ? raw._meta.title.trim() : ''
    const title = metaTitle || classType
    const stringFields = Object.entries(raw.inputs)
      .filter(([, value]) => typeof value === 'string')
      .map(([field]) => field)
    const hasSeed = typeof raw.inputs.seed === 'number' || typeof raw.inputs.noise_seed === 'number'
    nodes.push({
      id,
      classType,
      title,
      label: title ? `#${id} · ${title}` : `#${id}`,
      stringFields,
      hasSeed,
    })
  }
  if (!nodes.length) return { ok: false, error: 'empty' }
  nodes.sort((a, b) => compareNodeIds(a.id, b.id))

  const bestPrompt = [...nodes]
    .filter(node => promptScore(node) > 0)
    .sort((a, b) => promptScore(b) - promptScore(a) || compareNodeIds(a.id, b.id))[0]
  const bestOutput = [...nodes]
    .filter(node => outputScore(node, kind) > 0)
    .sort((a, b) => outputScore(b, kind) - outputScore(a, kind) || compareNodeIds(a.id, b.id))[0]
  const bestImage = kind === 'video'
    ? [...nodes]
        .filter(node => imageInputScore(node) >= 30)
        .sort((a, b) => imageInputScore(b) - imageInputScore(a) || compareNodeIds(a.id, b.id))[0]
    : undefined

  return {
    ok: true,
    workflow: payload,
    nodes,
    suggested: {
      promptNode: bestPrompt?.id,
      promptField: bestPrompt ? pickPromptField(bestPrompt.stringFields) : undefined,
      outputNode: bestOutput?.id,
      imageNode: bestImage?.id,
      imageField: bestImage ? pickImageField(bestImage.stringFields) : undefined,
    },
  }
}
