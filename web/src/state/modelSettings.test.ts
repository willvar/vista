import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModelSetting } from '@vista/client'
import { explicitConnectionModelIDs } from './modelSettings.ts'

const base: ModelSetting = {
  key: 'gw-connection',
  connectionId: 'conn-1',
  kind: 'custom',
  name: 'Gateway',
  provider: 'openai-chat',
  providerId: 'custom',
  id: '',
  hasApiKey: true,
  editable: true,
}

test('explicitConnectionModelIDs ignores discovered default pins on automatic connections', () => {
  const models: ModelSetting[] = [
    base,
    { ...base, key: 'remote-0123456789abcdef0123', id: 'gpt-6-luna', discoveredDefaultPin: true },
  ]
  assert.deepEqual(explicitConnectionModelIDs(models, base), [])
})

test('explicitConnectionModelIDs preserves genuine manual IDs and excludes mixed pins', () => {
  const manualA: ModelSetting = { ...base, key: 'gw-manual-a', id: 'manual-a' }
  const manualB: ModelSetting = { ...base, key: 'gw-manual-b', id: 'manual-b' }
  const pin: ModelSetting = { ...base, key: 'remote-0123456789abcdef0123', id: 'discovered-default', discoveredDefaultPin: true }
  const other: ModelSetting = { ...base, key: 'other-m', connectionId: 'conn-2', id: 'other-model' }
  assert.deepEqual(explicitConnectionModelIDs([manualA, manualB, pin, other], manualA), ['manual-a', 'manual-b'])
})

test('explicitConnectionModelIDs handles legacy rows without connectionId', () => {
  const legacy: ModelSetting = { ...base, key: 'legacy-manual', connectionId: undefined, id: 'legacy-model' }
  const legacyPin: ModelSetting = { ...base, key: 'remote-fedcba9876543210fedc', connectionId: undefined, id: 'legacy-pin', discoveredDefaultPin: true }
  assert.deepEqual(explicitConnectionModelIDs([legacy, legacyPin], legacy), ['legacy-model'])
  assert.deepEqual(explicitConnectionModelIDs([legacy, legacyPin], legacyPin), [])
})
