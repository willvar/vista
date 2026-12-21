import type { ModelSetting } from '@vista/client'

// Collect explicitly configured model IDs for a connection, ignoring the
// persisted default pin row created for an automatically discovered model.
export function explicitConnectionModelIDs(
  models: readonly ModelSetting[],
  target: Pick<ModelSetting, 'key' | 'connectionId'>,
): string[] {
  return models
    .filter(item => (target.connectionId ? item.connectionId === target.connectionId : item.key === target.key) && !item.discoveredDefaultPin)
    .map(item => item.id)
    .filter(Boolean)
}
