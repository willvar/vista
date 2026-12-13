import type { RunHistoryCache } from '../composables/useRunHistory'

export type RunTraceViewState = {
  nodes: Record<string, boolean>
  history: RunHistoryCache
}

export function createRunTraceView(): RunTraceViewState {
  return { nodes: {}, history: {} }
}
