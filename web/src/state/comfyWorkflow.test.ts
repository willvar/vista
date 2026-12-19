import assert from 'node:assert/strict'
import test from 'node:test'
import { parseComfyWorkflow } from './comfyWorkflow.ts'

test('rejects ComfyUI UI-format workflow JSON distinctly from malformed input', () => {
  const uiWorkflow = { last_node_id: 9, last_link_id: 7, nodes: [{ id: 6, type: 'CLIPTextEncode' }], links: [] }
  assert.deepEqual(parseComfyWorkflow(uiWorkflow, 'image'), { ok: false, error: 'ui_format' })
  assert.deepEqual(parseComfyWorkflow([], 'image'), { ok: false, error: 'invalid' })
  assert.deepEqual(parseComfyWorkflow({}, 'image'), { ok: false, error: 'empty' })
})

test('parses API-format nodes and suggests positive prompt, Flux fields, output and first-frame nodes', () => {
  const apiWorkflow = {
    '7': { class_type: 'CLIPTextEncode', _meta: { title: 'Negative Prompt' }, inputs: { text: 'blurry', clip: ['4', 1] } },
    '6': { class_type: 'CLIPTextEncodeFlux', _meta: { title: 'Positive Prompt' }, inputs: { clip_l: '', t5xxl: 'old prompt', clip: ['4', 1] } },
    '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, positive: ['6', 0] } },
    '12': { class_type: 'LoadImage', _meta: { title: 'Start Frame' }, inputs: { image: 'frame.png' } },
    '19': { class_type: 'VHS_VideoCombine', _meta: { title: 'Video Output' }, inputs: { images: ['8', 0] } },
  }
  const parsed = parseComfyWorkflow(apiWorkflow, 'video')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.nodes.map(node => node.id), ['3', '6', '7', '12', '19'])
  assert.equal(parsed.nodes.find(node => node.id === '3')?.hasSeed, true)
  assert.deepEqual(parsed.nodes.find(node => node.id === '6')?.stringFields, ['clip_l', 't5xxl'])
  assert.deepEqual(parsed.suggested, {
    promptNode: '6',
    promptField: 't5xxl',
    outputNode: '19',
    imageNode: '12',
    imageField: 'image',
  })
})
