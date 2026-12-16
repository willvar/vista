import type { RunTraceNode } from '../state/runTrace'

export type TraceNodeView = RunTraceNode & { taskLabel?: string; description?: string; assignment?: { purpose: string; preview: string; meta: string } }
