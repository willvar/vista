# Message withdrawal and editing

[简体中文](./message-revert.zh-CN.md)

Editing opens a temporary composer without changing history.
In **Settings → Personalization → Branching**, choose the **Off** or **On** preview card. Branching is off by default and follows the workspace across devices.
With Branching off, resending an edit or confirming a withdrawal retains the conversation address and saves the displaced history as a restorable version, not an active branch.
The WebUI has no standalone history-restore action. Branch arrows appear only with sent messages.
Confirming in-place withdrawal of the latest user message stops its active reply before returning the draft.
The same confirmation lists running or starting background processes launched in the part of history being removed. Vista waits for them to end before withdrawing the message. If it cannot stop one, the conversation history stays unchanged.
Earlier processes keep running and remain available in Background processes. New input, unanswered questions and other conflicting work are not stopped or discarded to complete the withdrawal.
For other in-place changes, let work in the current conversation finish or resolve its pending actions first.
With Branching on, resending or withdrawing creates a new branch at the selected user message's send boundary, leaving the original branch and its work unchanged.
Both modes preserve earlier committed messages and replies, including earlier replies from the same run. Withdrawal returns the original text and attachments to the composer without sending them.

Use the left and right arrows below the changed message to switch between its versions. If that message is outside the visible history, scroll back to it. Unsent replacements are excluded from the arrows until they are sent. Switching branches keeps each draft with its own branch and does not stop work or transfer queued input. One foreground run can be active across the branches of a conversation. Already executed tools, work on the host filesystem and remote side effects are not undone.

The sidebar keeps one row per conversation. Unread, paused-queue, failed-execution, and Worker status reflect the conversation's current branch; live work (**Executing**, background runs, and **Waiting for your answer**) prefers the current branch and still links to another open branch when active there.
Forking a new branch or switching with the version arrows saves the current branch for this workspace on the Vista service. Entering from the sidebar or Manage sessions uses that current branch on any device connected to the same workspace. It never redirects another tab that's already reading a branch. Opening a direct URL, reloading, or clicking an activity status does not change the current branch.
If the preferred branch isn't open, the row opens the original if available, otherwise another open branch. This does not reopen a closed branch or replace the saved preference. Reopen an entirely closed conversation from Manage sessions. Explicitly choosing a closed version with the arrows reopens just that branch, without resuming its tasks or opening sibling branches.

## Storage and context

A branch has a stable ID, parent, and original message identifier. It uses a separate persisted session stream, so UI queries and the Worker use the same branch. Common history is stored once. A branch references the original streams up to its fork point, keeping message and run IDs; only new records belong to its own stream. Attachments, completed tool outputs and replay data are also referenced, not copied. A compaction checkpoint is inherited only if both the checkpoint and its covered history precede the fork. Live queue, continuation and ownership records remain with their source. Events and messages at or after the boundary are not visible in the new branch.

`GET /api/sessions/{id}/branches` lists the branch addresses, the source message and, when present, the first user message owned by each branch. The response contains message identifiers and sequence numbers, not message bodies. `PUT /api/sessions/{id}/branch-preference` saves that open branch for its own conversation group. Session-list snapshots include a bounded `branchGroup` entry and status projection when open derived branches exist; the branch-specific execution and read state are unchanged. A branching withdrawal returns a new session. Same-session edits and restoration require the displayed history cursor, publish a durable reset event and retain the canonical message/attachment references. The WebUI closes a whole conversation with `POST /api/sessions/{id}/group/close` and deletes it with `DELETE /api/sessions/{id}/group`. Either endpoint resolves the root and applies to all members, including closed branches; success returns `{sessionIds}`. The branch-specific endpoints retain their original scope and reject deletion of an ancestor with dependants. Old destructive withdrawals cannot be restored retroactively.

An in-place `GET /api/sessions/{id}/messages/{messageId}/draft` includes `jobsToStop` when it would stop background processes. Confirm with `stopJobs: true` on `POST /api/sessions/{id}/messages/{messageId}/revert` only after presenting that list, and keep the preview's `throughSequence`. The service rechecks the scope; `withdrawal_jobs_changed` requires a new preview, while `withdrawal_job_stop_failed` identifies the process in `details.jobId` and leaves history unchanged.

## Verification

- `internal/store/branches_test.go`: original history, the single foreground slot, and compaction cutoff isolation.
- `internal/server/revert_test.go`: original resource ownership and restored composer data without filesystem changes.
- `internal/store/history_versions_test.go` and `web/e2e/conversation-history-versions.spec.ts`: same-session replacement, restoration, original branches, and the workspace preference.
- `internal/store/withdrawal_jobs_test.go` and `web/e2e/background-process.spec.ts`: withdrawal scope, stale confirmation, and retained process output and controls.
- `web/e2e/message-revert.spec.ts`: edit, withdrawal, interjection, branch changes during live work and existing file effects.
