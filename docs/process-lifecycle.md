# Worker and background task lifecycle

[简体中文](./process-lifecycle.zh-CN.md)

This page describes the desktop service. The [Android](./android.md) and [iOS](./ios.md) apps have their own process and lifecycle rules.

A separate MCP host process, supervised by the Server, owns all shared MCP connections. Local MCP children belong to its process session or Windows Job rather than an individual conversation. Finishing an execution releases its version leases; closing the browser leaves connections running. Host exit cleans its local process tree; unexpected exit triggers bounded restart with backoff without replaying interrupted calls. `state/mcp-host.json` preserves process identity for startup/reset cleanup. Temporary results and authorization snapshots under `state/mcp-host-data/` are cleaned on release or recovery. Measured host memory counts toward the total budget and uses the same per-process soft limit as conversation Workers.

On Linux and macOS, each conversation Worker leads a separate process session. Shell processes have their own process groups and retain membership in the Worker's session; local MCP processes instead belong to the MCP host's session. The Worker cleans up its children on normal exit; the Server cleans up and reaps a Worker after an unexpected exit. Linux checks identity using `/proc` start times and pidfds; macOS uses `sysctl` start times and session IDs. The Server persists Worker PIDs and start identities, then checks them and handles leftovers at the next startup. macOS has no Linux parent-death signal: IPC EOF triggers Worker cleanup after Server exit, and subsequent startup also checks persisted Worker identities.

Windows uses Job Objects with `KILL_ON_JOB_CLOSE`. Before launching managed children, the current process enters an outer Job that children inherit at creation. Workers, the MCP host, shells, and local MCP processes also start suspended and enter their own Jobs before resuming. This covers parent failure during startup and prevents rapidly spawned descendants from escaping registration. Job handles are not inherited by children; the OS terminates the Job's process tree when its owning parent exits or crashes. Explicit stops also terminate the tree. Persisted identity uses Windows process creation time to avoid killing a reused PID. The CLI detaches the Server from its console and from terminal/SSH Jobs that permit breakaway, so the service survives closure of the startup connection. Managed Workers and tools remain in Vista Jobs.

On Windows, double-clicking `vista.exe` opens or restores the native window and reuses the registered service. Windows 11 24H2 and later honor Vista’s manifest policy not to allocate a new console for this start. Earlier versions may briefly show a console before the launcher detaches; terminal commands retain normal output. Use `vista web` for the browser or `vista serve` under a service manager.

On Windows the [desktop app](./desktop.md) owns the notification-area icon; the Server does not create native windows. Closing the desktop or hiding its window leaves the Server running. The tray sends confirmed restart and stop requests to the existing local service API.

Startup and restart controllers are explicitly detached so they outlive the Server they start or replace. The Server's outer supervision Job permits explicit breakaway; each managed child's individual Job still forbids it and is assigned before resuming the child. Normal children still inherit the outer Job at creation. Hidden tray-action failures retain native error reporting, while ordinary terminal commands keep their existing output.

Closing a Vista conversation stops its Worker. Switching pages or closing the browser does not.

## Upgrading and restoring an older version

Before upgrading, stop the service and make a private, consistent backup of the entire Vista configuration directory, including its database, configuration, credentials, resources, and all workspace directories. Include any attachment storage configured outside that directory in the backup procedure.
Existing data stays in the default workspace without moving its session database. Old `/profiles/{id}/…` bookmarks redirect to `/workspaces/{id}/…`; the `profiles` registry key, workspace IDs, and data directories are unchanged.
Do not assume older builds can read configuration or state already written by a newer build. To return to an older build, stop the newer service and use a separate restoration of the pre-upgrade backup; do not overwrite or merge the two data directories in place. Changes made after the backup are not part of the restored data.

## Port-change restart

`PUT /api/server-config` with a port different from the live socket requires `confirmRestart: true` after a dedicated WebUI confirmation.
The hidden `serve-reserved` successor binds the new port with the service’s existing IPv4 bind configuration before configuration is saved; readiness and commit use bounded stdin/stdout control messages, not inherited socket descriptors.
On reservation failure, no configuration is saved and the old process keeps running. Section revision conflicts cancel the prepared successor. An arming failure restores only the section written by this request using compare-and-swap; it never overwrites a concurrent edit.
The successor holds the socket while waiting up to 45 seconds for the old instance lock, then performs normal startup on that same listener. It never releases and rebinds the target port. This avoids an ownership gap and uses the same mechanism on Linux, macOS and Windows.
The accepted response supplies the new address and old process identity before the old process shuts down. Startup after acceptance can still fail; a late failure is not represented as success or automatically reverted over newer configuration.
The old tab keeps an explicit new-tab link. Direct HTTP access retains the browser's hostname and switches to the new port; HTTPS reverse-proxy access retains its public origin, with any required upstream proxy adjustment left to the deployment. The browser never navigates to the Server's loopback control address or a wildcard bind address. A bounded cross-origin image check of `GET /api/port-ready.svg` exposes no application state and marks HTTP availability at the entry; it is not routine application polling or a claim about upstream model readiness. An unconfirmed outcome only permits checking the address again, not automatically repeating a save/restart.
Server-side data, including saved composer drafts, is preserved. Browser preferences and unacknowledged edits stay at the previous origin; identity and login state are not transferred. The regular same-port Restart action below is unchanged.

## Server process restart

The WebUI's Restart Vista action always requires confirmation and restarts the Server process, not just the App runtime, conversation Workers or browser view.
A detached control process, independent of the old Server, reuses the CLI's `vista restart` flow: stop → wait for the instance lock to be released → start.
It loads the current binary at the running Server's executable path, so it can activate a newer binary already placed at that path; it does not download or install updates or switch to another checkout.
The current configuration directory and actual listening port are carried through, and no additional browser is opened.
Browser suppression applies only to this restart command; the new Server retains the original environment.

Conversations, resources, credentials, skills, memory, statistics and other settings remain, as do browser preferences and drafts.
Workers for open conversations are recreated under the usual admission and health checks. The old execution, unfinished subtasks and managed background jobs are recorded as interrupted. Eligible conversation work continues in a new execution using the durable conversation, model history and compaction checkpoint. Delegated work is not resumed independently; the continuing execution can use saved reports and interrupted task states to decide what to do next. Reuse completed tool results and verify unconfirmed effects before retrying. Canceled, completed, failed and closed tasks, pending questions and manual compaction do not automatically continue. Managed background processes are not preserved, reattached or automatically recreated.
Cancellation intent commits before Worker IPC, so a crash before the cancellation acknowledgment cannot revive a canceled task. Shutdown stages a durable restart notice; startup also captures runs left running by an abrupt Server exit, reconciles interruption and activates the notices in one transaction. Recovery reuses runtime-event admission and the Worker resume command without inventing a user message. Pending user inputs take priority, and recovery waiting for admission survives another restart. A notice is acknowledged with its retained model history, not when polled. Worker-only crashes retain their existing interrupted behavior.
When model discovery makes a model available, Vista rechecks pending continuations without waiting for a new message or another execution to finish. The same admission and model selection rules apply.
External files and services are not reverted.

`POST /api/restart` requires explicit JSON confirmation, `{"confirm":"restart"}`.
Acceptance returns HTTP 202 with `{"accepted":true,"instanceId":"<old Server instanceId>"}`; this identifies the accepting Server process, not a completed restart.
`GET /api/status` and shared state SSE use an `instanceId` unique to each Server process lifetime; an in-process full reset leaves it unchanged.
The client sends one restart request after confirmation and confirms success only when shared state SSE is ready with an `instanceId` different from the pre-restart Server's.
HTTP 202, the old Server becoming reachable, or an internal App/SSE epoch change is not sufficient evidence.
A timeout or lost response leaves the outcome unconfirmed; automatic reconnect and Retry connection only re-establish the shared connection and never send another restart POST or replay work.

## In-process full reset

A confirmed full reset restarts the application runtime inside the Server process.
`internal/server/reset.go` blocks new API work, cancels the old runtime context, drains requests and `App.background` work, stops Workers and verifies remaining ownership records before closing SQLite and deleting user data.
All asynchronous operations which can write runtime files, credentials, or stored state must join `App.background` or be synchronously joined by a tracked caller.
The instance lock stays held.
After reopening fresh data, `runtimeListener` replaces the listening socket if the reset port changes; the old accepted reset request survives long enough to return the new address.
A failure keeps other APIs unavailable while permitting reset retry and shutdown.

## Shells and subtasks

`shell` waits for a foreground command to finish, with a default timeout of 60 seconds and a maximum of 300 seconds.
Timeout or cancellation terminates the command and its managed descendants; command completion also cleans up remaining descendants.
Timeout results explicitly report termination and identify saved output as having been captured before termination.
Use `start_background` for GUI applications, servers, watchers, and other programs that must keep running.

Shell source is written to private temporary scripts under `state/shell-scripts/<Worker PID>/`, avoiding OS command-line length limits.
Linux/macOS use `/bin/sh`; Windows uses a UTF-8 BOM PowerShell script with readable text errors and native exit-code propagation.
Foreground completion, failure and cancellation remove the script; a background script stays until its job exits or is stopped.
Worker teardown removes its script directory, and Server startup discards abandoned scripts after recovering previous process ownership.
Background state carries a redacted, bounded command preview; this display limit does not truncate the source being executed.

Background shell jobs have no deadline by default and remain owned by their conversation Worker.
An optional positive `timeoutSeconds` sets a termination deadline; only then do the tool result and process monitor include an expiry time.
The existing concurrent-job and output limits still apply.
Optional positive `warnBeforeSeconds` requires a timeout and must be smaller; invalid combinations do not execute. Omission disables warnings. Each deadline warns once, without clamping, proportional timing or a grace period. `update_background_timeout` compares the job ID and exact `expectedExpiresAt` (empty for an unlimited job); the new timeout counts from this update request and omitting the new warning disables it. Failed or stale updates grant no time; the old hard timer remains armed until persistence confirmation. Exited/stopped jobs cannot be adjusted. `read_tool_output(jobId)` also returns current status/deadline metadata for conflict inspection. Standard timers manage warnings and deadline replacement; hard termination never waits on inference or notification delivery.
Capacity settings control active jobs per conversation (default 4), including startup/cleanup reservations. Lowering never kills existing jobs. Exit, stop and timeout cleanup release slots; captured output is retained and external effects are not rolled back.

Background shell jobs and `detached` subtasks belong to the Vista conversation and may outlive one foreground execution or its cancellation. `required` subtasks block parent submission; `best_effort` subtasks are canceled during parent finalization. Explicitly stopping a subtask cancels its existing descendants, including detached descendants. Normal parent finalization preserves detached work.

Subtask startup is persisted and acknowledged before returning the task ID or making model requests. Terminal state and reports must also be durably acknowledged before parent collection. Background tasks and their descendants may continue writing model text, tool records, and reports to their original execution trace after the parent ends; they do not create new formal assistant messages. State lives in `agent_tasks`; reports reuse events and model-output chunks. Worker exit, conversation closure, or Vista restart records unfinished tasks as interrupted without automatically resuming side effects.

Tool execution waits for a persisted, acknowledged start event. Tools whose results cannot be confirmed are recorded as unknown. Running background subtasks do not turn a completed foreground execution into a failure. Explicitly stopping a subtask does not alter an already submitted foreground reply.

Foreground shell and large tool output are saved as artifacts; background shells are saved as jobs. Interruption retains saved bytes and explicitly records whether output is complete. Unix cleanup covers descendants still in the Worker's process session or a tool's process group; it cannot guarantee cleanup of external programs that deliberately detach with `setsid`. Windows Jobs cover normally spawned descendants, not processes created through external mechanisms such as system services.

`make test integration` covers Worker crashes, Server crashes, and combined Server/Worker crashes, and is included in `make test all`. The lower-level Linux scripts are `scripts/worker_crash_smoke.mjs` and `scripts/background_job_smoke.mjs`; the former accepts `VISTA_CRASH_MASTER=1`, the latter `VISTA_DOUBLE_CRASH=1`. Direct script runs need isolated test state and `VISTA_BIN` pointing to the executable under test.

Cross-platform tests live in `internal/platform/platform_test.go`; Windows additionally checks that abrupt parent exit closes managed Jobs while an explicitly detached control process survives. `TestNativeApplication` in `internal/launch/platform_test.go` checks startup/shutdown, configuration, Workers, shells, cancellation, background jobs, and crash recovery using the real application executable. `TestNativeResetPort` checks reset, a changed port, instance discovery, and retry after a port conflict. `TestNativeWindowsDesktopLauncher` checks the Explorer launch path with private parent/browser executables, instance reuse, and a native startup-error dialog. The [native Wails tray test](./testing.md#target-platform-application-checks) checks one registered icon, reopening the same window, status, restart, and stop.
