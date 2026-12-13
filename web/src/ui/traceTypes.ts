import type { RunTraceNode } from '../state/runTrace'

export type TraceNodeView = RunTraceNode & { ownerLabel?: string; description?: string; assignment?: { purpose: string; preview: string; meta: string } }
