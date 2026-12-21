import type { Session, SessionBranchGroup } from '../types.js'

export type SessionSnapshotBoundary = { sessionId: string; eventSequence: number }

export function compareSessionOrder(a: Session, b: Session) {
  return Number(!!b.pinned) - Number(!!a.pinned) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
}

export function sessionHasUnread(session: Session) {
  return (session.latestReplySequence || 0) > (session.readSequence || 0)
}

export function sessionEntryId(session: Session) {
  return session.branchGroup?.entryId ?? (session.open ? session.id : undefined)
}

export function sessionListActivity(session: Session): SessionBranchGroup {
  return session.branchGroup ?? {
    entryId: sessionEntryId(session),
    unreadId: sessionHasUnread(session) ? session.id : undefined,
    awaitingId: session.pendingReply ? session.id : undefined,
    pausedId: session.inputQueuePaused && (session.pendingInputCount || 0) > 0 ? session.id : undefined,
    failedId: session.latestRunStatus === 'failed' ? session.id : undefined,
    executingId: session.executing ? session.id : undefined,
    runningId: session.running ? session.id : undefined,
    waitingForBackground: session.waitingForBackground,
  }
}

export function sessionNeedsAttention(session: Session, workerAvailable?: boolean) {
  const activity = sessionListActivity(session)
  return !!(activity.unreadId || activity.awaitingId || activity.pausedId || sessionEntryId(session) && workerAvailable === false)
}

export function sessionSnapshotIsCurrent(selected: Session | null, started: SessionSnapshotBoundary | null) {
  return (selected?.id || '') === (started?.sessionId || '')
}

// Title boundaries are on the root's log, not the current branch's cursor.
// Keep other fields on the branch that supplied the incoming session.
export function mergeSessionTitle(session: Session, current: Session | null | undefined): Session {
  if (!current || (current.branchRootId || current.id) !== (session.branchRootId || session.id)
    || current.titleThroughSequence === undefined || current.titleThroughSequence <= (session.titleThroughSequence ?? -1)) return session
  return { ...session, title: current.title, titleThroughSequence: current.titleThroughSequence }
}

// Override revisions also cover resetting to the default (absent key).
export function mergeSessionMetadata(session: Session, current: Session | null | undefined): Session {
  const titled = mergeSessionTitle(session, current)
  if (!current || current.id !== session.id || (current.modelOverrideRevision || 0) <= (session.modelOverrideRevision || 0)) return titled
  return { ...titled, modelOverrideKey: current.modelOverrideKey, modelOverrideRevision: current.modelOverrideRevision,
    manualModelKey: current.manualModelKey, manualReasoningEffort: current.manualReasoningEffort, processingTier: current.processingTier }
}

// A snapshot can arrive by HTTP or global SSE after newer conversation events.
// Its saved boundary keeps those events authoritative in the selected view.
export function mergeSessionSnapshot(
  snapshot: Session[], selected: Session | null, started: SessionSnapshotBoundary | null, lastEvent: number,
): Session[] {
  if (!selected || selected.id !== started?.sessionId) return snapshot
  const live = lastEvent > started.eventSequence
  const saved = snapshot.find(session => session.id === selected.id)
  if (!saved) return snapshot
  const titled = mergeSessionMetadata(saved, selected)
  if (!live && titled === saved && (selected.readSequence || 0) <= (saved.readSequence || 0)) return snapshot
  return snapshot.map(session => session === saved ? {
    ...titled, readSequence: Math.max(session.readSequence || 0, selected.readSequence || 0),
    ...(live ? {
      ...(saved.titleThroughSequence === undefined && selected.titleThroughSequence === undefined ? { title: selected.title } : {}),
      pendingReply: selected.pendingReply, executing: selected.executing, inputQueuePaused: selected.inputQueuePaused,
      latestReplySequence: Math.max(session.latestReplySequence || 0, selected.latestReplySequence || 0),
      latestRunStatus: selected.latestRunStatus, pendingInputCount: selected.pendingInputCount,
    } : {}),
  } : session)
}
