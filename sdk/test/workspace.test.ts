import assert from 'node:assert/strict'
import test from 'node:test'
import { createConversationState, reduceConversationEvent, restoreConversationSnapshot } from '../dist/state/conversation.js'
import { compareSessionOrder, mergeSessionSnapshot, mergeSessionTitle, sessionEntryId, sessionHasUnread, sessionListActivity, sessionNeedsAttention, sessionSnapshotIsCurrent } from '../dist/state/workspace.js'
import type { Session } from '../dist/types.js'

const session: Session = { id: 'a', title: 'New session', modelKey: '', open: true, running: true, executing: false, createdAt: '' }

test('a server-projected background wait preserves the executing target', () => {
  const incoming = { ...session, executing: true, waitingForBackground: true }
  const boundary = { sessionId: session.id, eventSequence: 1 }
  const [waiting] = mergeSessionSnapshot([incoming], { ...session, executing: true }, boundary, 2)
  assert.equal(sessionListActivity(waiting).executingId, session.id)
  assert.equal(sessionListActivity(waiting).waitingForBackground, true)
  const [resumed] = mergeSessionSnapshot([{ ...session, executing: true }], waiting, boundary, 3)
  assert.equal(sessionListActivity(resumed).executingId, session.id)
  assert.equal(sessionListActivity(resumed).waitingForBackground, undefined)
})

test('late list and recovery snapshots cannot revive a cleared model override', () => {
  const pinned = { ...session, modelOverrideKey: 'alternate', modelOverrideRevision: 4, manualModelKey: 'alternate', manualReasoningEffort: 'high' }
  const following = { ...session, modelOverrideRevision: 5, manualModelKey: 'default', manualReasoningEffort: '' }
  const boundary = { sessionId: session.id, eventSequence: 0 }
  const synced = mergeSessionSnapshot([pinned], following, boundary, 0)[0]!
  assert.equal(synced.modelOverrideKey, undefined)
  assert.equal(synced.modelOverrideRevision, 5)
  assert.equal(synced.manualModelKey, 'default')
  const recovered = restoreConversationSnapshot(createConversationState(synced), {
    session: pinned, throughSequence: 0, messages: [], events: [], queuedInputs: [], hasOlder: false, hasOlderEvents: false,
  })
  assert.equal(recovered.selected?.modelOverrideKey, undefined)
  assert.equal(recovered.selected?.modelOverrideRevision, 5)
  assert.equal(recovered.selected?.manualReasoningEffort, '')
  assert.equal(mergeSessionSnapshot([following], pinned, boundary, 0)[0]?.modelOverrideKey, undefined)
})

test('local insertions and recovery keep pins first and preserve the server creation-time and ID order', () => {
  const sessions = [
    { ...session, id: 'new', createdAt: '2026-11-04T12:00:00Z' },
    { ...session, id: 'a', pinned: true, createdAt: '2026-11-01T12:00:00Z' },
    { ...session, id: 'c', pinned: false, createdAt: '2026-11-02T12:00:00Z' },
    { ...session, id: 'b', pinned: true, createdAt: '2026-11-01T12:00:00Z' },
  ]
  assert.deepEqual([...sessions].sort(compareSessionOrder).map(item => item.id), ['b', 'a', 'new', 'c'])
  const recovered = sessions.map(item => item.id === 'c' ? { ...item, pinned: true } : item)
  assert.deepEqual(recovered.sort(compareSessionOrder).map(item => item.id), ['c', 'b', 'a', 'new'])
})

test('unread results and pending actions need attention while viewed failures do not', () => {
  assert.equal(sessionNeedsAttention(session), false)
  assert.equal(sessionNeedsAttention({ ...session, latestReplySequence: 10, readSequence: 9 }), true)
  assert.equal(sessionNeedsAttention({ ...session, pendingReply: { runId: 'r', kind: 'question', content: '', questions: [] } }), true)
  assert.equal(sessionNeedsAttention({ ...session, inputQueuePaused: true, pendingInputCount: 1 }), true)
  assert.equal(sessionNeedsAttention({ ...session, inputQueuePaused: true, pendingInputCount: 0 }), false)
  assert.equal(sessionNeedsAttention(session, false), true)
  assert.equal(sessionNeedsAttention({ ...session, open: false }, false), false)
  assert.equal(sessionNeedsAttention({ ...session, latestRunStatus: 'failed' }, true), false)
  assert.equal(sessionNeedsAttention({ ...session, latestRunStatus: 'failed', latestReplySequence: 10, readSequence: 9 }, true), true)
  assert.equal(sessionNeedsAttention({ ...session, latestRunStatus: 'failed', latestReplySequence: 10, readSequence: 10 }, true), false)
  assert.equal(sessionNeedsAttention({ ...session, latestRunStatus: 'running' }, true), false)
  assert.equal(sessionHasUnread({ ...session, latestReplySequence: 10, readSequence: 10 }), false)
})

test('a slow poll cannot undo a read receipt or a streamed failure and paused queue', () => {
  const live = { ...session, readSequence: 10, latestReplySequence: 11, latestRunStatus: 'failed', inputQueuePaused: true, pendingInputCount: 2 }
  const snapshot = [{ ...session, readSequence: 0, latestReplySequence: 10, latestRunStatus: 'running', pendingInputCount: 0 }]
  assert.equal(mergeSessionSnapshot(snapshot, live, { sessionId: 'a', eventSequence: 1 }, 1)[0].readSequence, 10)
  const merged = mergeSessionSnapshot(snapshot, live, { sessionId: 'a', eventSequence: 1 }, 2)[0]
  assert.equal(merged.latestReplySequence, 11)
  assert.equal(merged.latestRunStatus, 'failed')
  assert.equal(merged.pendingInputCount, 2)
  assert.equal(merged.inputQueuePaused, true)
})

test('a stale poll cannot undo a streamed title and newly started execution', () => {
  let state = createConversationState({ ...session, pendingReply: { runId: 'previous', kind: 'question', content: 'Choose a path', questions: [{ question: 'Choose a path', options: [{ label: 'src' }, { label: 'web' }] }] } })
  const boundary = { sessionId: session.id, eventSequence: state.lastEvent }
  const staleSnapshot = [state.selected!]
  state = reduceConversationEvent(state, { sequence: 1, kind: 'message', data: { id: 'user', runId: 'new-run', sequence: 1, role: 'user', content: 'Hi', createdAt: '' } })
  state = reduceConversationEvent(state, { sequence: 2, kind: 'session_title', data: { title: 'A useful title' } })
  const merged = mergeSessionSnapshot(staleSnapshot, state.selected, boundary, state.lastEvent)
  assert.equal(merged[0].title, 'A useful title')
  assert.equal(merged[0].executing, true)
  assert.equal(merged[0].pendingReply, undefined)
  assert.equal(staleSnapshot[0].title, 'New session')
})

test('server worker and open state remain authoritative when live metadata is protected', () => {
  const live = { ...session, title: 'Streamed title', executing: true }
  const merged = mergeSessionSnapshot([{ ...session, open: false, running: false }], live, { sessionId: 'a', eventSequence: 1 }, 2)
  assert.equal(merged[0].title, live.title)
  assert.equal(merged[0].open, false)
  assert.equal(merged[0].running, false)
})

test('a pushed list predating an accepted send cannot undo execution before its conversation event arrives', () => {
  const accepted = { ...session, executing: true, latestRunStatus: 'running' }
  const oldList = [{ ...session, executing: false, latestRunStatus: 'succeeded' }]
  const savedBoundary = { sessionId: 'a', eventSequence: 9 }
  const appliedConversationEvent = 9, acceptedMessageSequence = 10
  const merged = mergeSessionSnapshot(oldList, accepted, savedBoundary, Math.max(appliedConversationEvent, acceptedMessageSequence))
  assert.equal(merged[0].executing, true)
  assert.equal(merged[0].latestRunStatus, 'running')
  const completed = mergeSessionSnapshot(oldList, accepted, { sessionId: 'a', eventSequence: 11 }, acceptedMessageSequence)
  assert.equal(completed[0].executing, false)
  assert.equal(completed[0].latestRunStatus, 'succeeded')
})

test('a poll without intervening events or with a changed selection uses the server snapshot', () => {
  const snapshot = [{ ...session, title: 'Server title' }]
  assert.equal(mergeSessionSnapshot(snapshot, session, { sessionId: 'a', eventSequence: 2 }, 2), snapshot)
  assert.equal(mergeSessionSnapshot(snapshot, { ...session, id: 'b' }, { sessionId: 'a', eventSequence: 2 }, 3), snapshot)
})

test('a poll started on home cannot apply an empty snapshot after the first session is created', () => {
  const started = null
  assert.equal(sessionSnapshotIsCurrent(null, started), true)
  const created = { ...session, id: 'first', executing: true }
  assert.equal(sessionSnapshotIsCurrent(created, started), false)
  // The refresh after first send can safely apply the updated server state.
  assert.equal(sessionSnapshotIsCurrent(created, { sessionId: 'first', eventSequence: 1 }), true)
})

test('changing sessions or returning home rejects the prior refresh while new SSE events preserve its boundary', () => {
  const started = { sessionId: 'a', eventSequence: 1 }
  assert.equal(sessionSnapshotIsCurrent({ ...session, id: 'b' }, started), false)
  assert.equal(sessionSnapshotIsCurrent(null, started), false)
  assert.equal(sessionSnapshotIsCurrent({ ...session, executing: true, title: 'Streamed' }, started), true)
})


test('list activity uses the group projection without changing branch read cursors', () => {
  const root: Session = { ...session, open: false, running: false, readSequence: 20, latestReplySequence: 20,
    branchGroup: { entryId: 'b', executingId: 'c', runningId: 'c', awaitingId: 'b', unreadId: 'c' } }
  assert.equal(sessionEntryId(root), 'b')
  assert.equal(sessionEntryId({ ...root, branchGroup: undefined }), undefined)
  assert.equal(sessionHasUnread(root), false)
  assert.equal(sessionNeedsAttention(root), true)
  const openChildOnly: Session = { ...session, open: false, running: false, branchGroup: { entryId: 'b' } }
  assert.equal(sessionNeedsAttention(openChildOnly, true), false)
  assert.equal(sessionNeedsAttention(openChildOnly, false), true)
  assert.equal(sessionNeedsAttention({ ...session, open: false, branchGroup: undefined }, false), false)
  assert.deepEqual(sessionListActivity(root), root.branchGroup)
  const merged = mergeSessionSnapshot([root], { ...root, branchGroup: undefined, readSequence: 40 }, { sessionId: 'a', eventSequence: 30 }, 40)[0]!
  assert.deepEqual(merged.branchGroup, root.branchGroup)
  assert.equal(merged.readSequence, 40)
})

test('title freshness is independent of the selected branch event cursor', () => {
  const branch: Session = { ...session, id: 'branch', branchRootId: session.id, title: 'Before', titleThroughSequence: 7 }
  const changed = { ...branch, title: 'After', titleThroughSequence: 8 }
  const boundary = { sessionId: branch.id, eventSequence: 55 }
  // No branch event advanced the cursor, but a late workspace read is stale.
  assert.equal(mergeSessionSnapshot([branch], changed, boundary, 55)[0].title, 'After')
  // New branch activity never outranks a newer root title.
  assert.equal(mergeSessionSnapshot([changed], branch, boundary, 80)[0].title, 'After')
  const root = { ...session, title: 'After', titleThroughSequence: 8, readSequence: 22 }
  assert.deepEqual(mergeSessionTitle(branch, root), changed)
  assert.equal(mergeSessionTitle(branch, { ...root, id: 'unrelated' }), branch)
})

test('legacy title replay cannot overwrite new group metadata after restoring or switching', () => {
  const before: Session = { ...session, id: 'branch', branchRootId: session.id, title: 'Before', titleThroughSequence: 5 }
  const latest = { ...before, title: 'Now', titleThroughSequence: 6 }
  const historical = { sequence: 21, kind: 'session_renamed', data: { title: 'Legacy branch title' } }
  const live = reduceConversationEvent(createConversationState(latest), historical)
  assert.equal(live.selected?.title, 'Now')
  assert.equal(live.lastEvent, 21)
  const restored = restoreConversationSnapshot(live, { session: before, messages: [], events: [historical], queuedInputs: [], hasOlder: false, hasOlderEvents: false, throughSequence: 22 })
  assert.equal(restored.selected?.title, 'Now')
  assert.equal(restored.selected?.titleThroughSequence, 6)
  assert.equal(restored.lastEvent, 22)
  const root = createConversationState({ ...session, title: 'Already applied', titleThroughSequence: 30 })
  const replayed = reduceConversationEvent(root, { ...historical, sequence: 29 })
  assert.equal(replayed.selected?.title, 'Already applied')
  const renamed = reduceConversationEvent(replayed, { ...historical, sequence: 31, data: { title: 'Latest rename' } })
  assert.equal(renamed.selected?.title, 'Latest rename')
  assert.equal(renamed.selected?.titleThroughSequence, 31)
})
