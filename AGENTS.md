# Vista Development Rules

## Product Audience and Tradeoffs

Consult the [audience and design baseline](./docs/product.md#audience-and-design-baseline) before changing features or interactions. Vista primarily serves users who can independently manage files, install software, and adjust common settings; programming, command-line, API, and service-deployment knowledge are not prerequisites. Use clear defaults and explain unfamiliar concepts through their purpose and tradeoffs; expose advanced controls as needed.

Keep product wording neutral about deployment location; do not position Vista as tied to a user's personal computer.

## Client–Server Data Flow

Optimize the complete data path: round trips, payload size, server work, and recovery correctness.
Use the shared SSE connection for changing application state; keep conversation history on its durable event stream.
Publish after the underlying write commits, coalesce related updates, and include bounded state payloads instead of making clients fetch the same state after every notification.
Reuse synchronized snapshots when opening a view, deduplicate concurrent reads, and do not refresh unrelated endpoints after mutations.
Scope data to the active view: the workspace synchronizes open session summaries and aggregate counts; load closed summaries only while the session manager is open, and release its subscription when it closes.
Apply the same scope to HTTP responses and SSE payloads; fewer requests must not hide unnecessary preloading or broadcasts.
Keep large logs, diagnostic bodies, images, and older history as bounded, on-demand HTTP reads; push their availability or lightweight indexes rather than their contents.
Preserve complete upstream model text and native replay state through receipt, persistence, restoration, and replay. Do not impose arbitrary field-size or block-count ceilings on that canonical data or reuse IPC, preview, or diagnostic limits as model-response limits. Keep protocol validation and tool-input budgets separate.
Retain revision checks and authoritative snapshot recovery for initial loading, reconnects, missed events, and oversized payloads.
Do not replace these safeguards with periodic HTTP polling or broadcast credentials and login authorization URLs through shared state.
Background synchronization must preserve active editors and reject stale responses.
Automatically updated views have no routine refresh button. Retain a manual check only when automatic checks are infrequent and users have a clear need to force one immediately (for example, model catalog updates). Import reads, explicit cleanup, authorization and error retries remain deliberate actions.
Verify request counts, payload contents and size as well as visible updates, including cross-client changes and recovery.

### Client SDK

- Keep shared HTTP/SSE transport, wire types, state reduction, and synchronization in the framework-independent `sdk/` package (`@vista/client`). WebUI consumes that package and owns presentation, navigation, and UI lifecycle. Do not duplicate shared protocol logic or work around contract drift only in WebUI.
- When adding or changing a client-visible backend contract, check the SDK and its consumers: HTTP shapes and errors, SSE topics and events, revisions, cursors, pagination, and recovery. Update affected backend, SDK, WebUI, and tests in the same batch. Trace new shared state through initial snapshots, live updates, and reconnect recovery. Backend internals, UI-only changes, and unused compatible additions need no SDK change; use the existing generic client for view-specific endpoints.
- Verify the changed contract with backend producer tests, SDK tests (included in `make test frontend`), and affected WebUI browser checks. When SDK exports, dependencies, or packaging change, also verify installation and use of the packed SDK in a separate project.

## Conversation Branch Controls

Branch switching in the WebUI uses only left/right arrows in the corresponding sent message's action area. Do not add standalone branch controls or history restoration buttons, including in the header or above the composer.

## SQLite Store

- Use GORM for ordinary CRUD and parameterized SQL for complex queries and SQLite-specific operations, within the same GORM session or transaction. The underlying `sql.DB` owns connections and SQLite setup; business reads and writes stay on the GORM execution path.
- Pass the caller's context and transaction to helpers. Keep state changes and their durable events atomic, and read snapshots on the transaction-local Store. Expose Store error identities to consumers while retaining cancellation and underlying error identity.
- Keep fresh database initialization at the current complete schema, with one ordered initialization entry and only necessary existing-database compatibility. Run startup reconciliation and retention independently of schema changes. Preserve user data and existing one-time backfill markers; do not accumulate migrations for every unpublished development state.

## Documentation

Vista supports its own development. Product documentation serves users; development documentation primarily serves agents. Prefer executable commands, code entry points, and interface/state/data constraints over tutorials and duplicated inventories.

- Keep `README.md` and its Chinese edition as the user entry points. Put maintained product and technical documentation in `docs/`; keep frontend-specific development instructions in `web/README.md`.
- Public documents describe current implementation. Check behavior against source and relevant tests; do not turn intended behavior, catalog metadata, or mock tests into claims of verified live support.
- Keep repository workflow rules here. Public documentation should not repeat these rules or contain superseded development phases, local decision history, or temporary acceptance status.
- Store plans, decisions, POCs, acceptance checklists/results, and local diagnostics under ignored `.vista/`, for example `.vista/plans/`, `.vista/decisions/`, and `.vista/acceptance/`. Move lasting implemented contracts into the relevant maintained document.
- Maintain this `AGENTS.md` in English. Other permanent Markdown documents use English in the unsuffixed file and Simplified Chinese in `.zh-CN.md`, with reciprocal language links. Keep both editions and relative links consistent. Embedded system skills and their supporting documents are English-only; the UI may localize its controls.
- Vista's original code and documentation use MIT (`LICENSE`). Preserve third-party license, copyright, and NOTICE texts in their original language; project licensing does not replace them.
- Generated regression fixtures belong with their tests, not in a public reports directory. Do not publish user configuration, credentials, traces, screenshots, or machine-specific measurements.
- Keep benchmark instructions in `docs/benchmarks.md` and result histories in `docs/benchmarks/tb.md` and `docs/benchmarks/gaia.md`, with matching Chinese editions. Append result rows and dated analyses; preserve earlier records and identify corrections explicitly. Keep table columns and failure categories stable, use one sentence or condition per source line, and avoid reformatting existing rows when adding results.

## Source-Only Distribution

- Until the maintainer explicitly declares the project ready for a public release, distribute source only. Do not create public releases, prereleases, release tags, or public prebuilt downloads. Development builds, user-built packages, and private installations are not releases; CI artifacts are for verification, not distribution.
- Identify Vista builds and benchmark results by their source commit. Use the full SHA in links and verification records; abbreviated SHAs are fine for display. Record the binary SHA-256 as well when claiming exact executable identity. A local build version or platform package version is not a public release or a substitute for the source commit.
- Keep ordinary validation active. Do not invoke public publication tooling while this policy applies. Resume public releases only on the maintainer's explicit instruction.

## Build and Verification

- Verify macOS behavior on hosted macOS CI, not on a local Mac. For independent private package verification, build and sign desktop and Android archives on the local Linux builder; use Codemagic only for iOS builds. An authorized temporary branch may be used for focused checks.
- Set `GOWORK=off` for direct Go commands. `make build` embeds the frontend and uses the `dev` label. A non-`dev` `VERSION` is build metadata and does not publish anything.
- Non-`dev` builds refresh bundled UA versions from the clients' official npm packages before compiling; any lookup failure stops the build. Use `make update-ua` to refresh separately. `UPDATE_UA=0` reuses the checked-in snapshot for exact-source or multiple-platform builds. Do not edit `internal/useragent/versions_generated.go` directly.
- Use `make test TEST_BASE=<last-validated-commit>` during development; cloud checks with the same coverage need not be repeated locally. Use a verified ancestor as the baseline, not `HEAD` after committing untested changes.
- Pushes to `main` provide automatic fast feedback; PRs also verify the affected consumers and native targets. Compare the current change without chasing earlier green runs. Only confirmed documentation diffs may skip product verification. Keep selection and execution in sync: empty, skipped, or retried required tests are not evidence. Mark viewport-inapplicable tests before selection, not during execution.
- Bind package and browser verification to the exact source SHA and archive hashes. Preserve first-failure evidence; resolve verified environment failures before rerunning only unfinished jobs. Known assertion failures require a new source commit.
- `make licenses` rebuilds the frontend and regenerates `licenses/NOTICE` from its bundled packages, OpenCC conversion data, pinned Go modules, the Go standard library, and licenses of adapted code/model catalogs. Preserve upstream auxiliary notices. `make build` runs this step automatically; use `make check-licenses` to verify it without rewriting the notices. Do not edit the generated file directly.
- Ship one `vista` executable per target, built with `CGO_ENABLED=0`. The service, CLI, WebUI, desktop window and tray run from that image; native desktop libraries are not prerequisites for the service or CLI on Linux. Keep configuration in the WebUI or the existing deployment configuration rather than adding public startup configuration flags. Use `make package` (Python 3 required), or `python3 scripts/package_release.py --binary <path> --version <version> --output-dir <directory>` for an already built target. Each archive contains `LICENSE` and `THIRD_PARTY_NOTICES`; the packager rejects incompatible executables and binaries that do not embed the current notices. Outputs default to ignored `.vista/dist/`. These commands do not publish releases.
- After each completed batch of development changes, run `make build` to refresh `bin/vista` before handing the work back. An isolated test binary does not satisfy this requirement. Rebuilding does not authorize restarting the running instance.
- `make test` uses the shared validation scope to select Go/frontend, smoke and affected browser checks; `TEST_BASE` selects the Git comparison baseline. Select only specific checks with `make test <goal>`: `go`, `frontend`, `e2e`, `integration`, `mcp`, `memory`, and `capacity`. `make test all` runs all seven. See [verification](./docs/testing.md) and the [Makefile](./Makefile).
- Before committing a development batch, pass the checks needed for the changed behavior and run `git diff --check`. Use `make test` for impact-based local validation or use the equivalent focused goals; neither confirmed documentation-only changes nor already verified coverage require another product test. Focused commits split from the same validated source can share that result; do not repeat the suite solely because staging or commit boundaries changed. Rerun checks affected by subsequent source edits. Use `TEST_BASE` when the verification must also cover changes committed after the last validated baseline.
- Maintain browser scope in `web/scripts/e2e-coverage.ts` when changing module consumers. Mark viewport-dependent scenarios with `@responsive` or include them in the responsive coverage list; keep fixed `@smoke` flows for critical paths. Business/state/protocol checks should have unit or integration coverage, with real-browser checks retained for user-visible integration and recovery.
- Isolate configurations, ports, browser profiles, and test binaries. Do not replace the user's executable or restart their instance as part of testing. Put generated material under `.vista/`, except that Go test temporary directories (`TMPDIR`, `GOTMPDIR`) must be outside checkouts and project-rule directories so fixtures do not inherit real rules or ignore patterns.
- When developing Vista from Vista, read `.vista/development.md` at task start if it exists. This ignored file records the local development environment: the installed runtime's identity, isolated development launch commands, configuration directories, and ports. Update it when the setup changes, and keep pending proposals clearly separate from configured behavior.
- Keep the installed runtime hosting development conversations separate from the checkout's build output. Validate changes in the isolated development instance. Before reporting that a change is active, verify the target process's executable, source commit, and modified-source state; restarting an installed release does not load the checkout's binaries.
- Tie verification claims to the source commit, artifact hash, environment, and checks actually used. Keep local verification records under `.vista/acceptance/`. Mock protocol tests do not establish live-provider compatibility; cross-compilation does not establish runtime behavior on the target OS.

## Development and Test Synchronization

- Before changing behavior, identify the changed contract, invariants, affected consumers and target platforms in the task's working plan. Inspect their existing tests and fixtures before editing; a green unrelated suite is not coverage of the change.
- Update implementation, existing fixtures, assertions, build flags and local/CI invocation together in the same development batch. Check implicit assumptions about defaults, bind addresses, configuration paths, process ownership and event ordering. Share fixture construction where useful, but keep expected contract assertions independent of the implementation being tested.
- Select checks by behavior, not only file type: listener, CLI, restart/reset and process changes require the relevant built-application native checks with an explicit `VISTA_TEST_BINARY`; ordinary Go tests may skip these. Interface, persistence and event changes require producer and consumer coverage; layout, scrolling and touch changes require the affected browser viewports.
- For changes to routed dialogs or overlay stacking, follow the [WebUI navigation contract](./web/README.md#state-and-ui-boundaries). In the affected browser viewports, verify direct entry, reload, Back/Forward, and dismissal to the parent. Assert that the top dialog receives focus and pointer input, not merely that it is rendered.
- Mobile Back within Vista must give the topmost transient interaction priority: cancel it through its normal dismissal path, or stay in place if it cannot be dismissed. Do not bypass it or create a history entry for it. Back on a pending leave confirmation must cancel the leave and preserve the draft. Verify the affected Back paths, not just the dialog's Cancel button.
- Update `web/scripts/e2e-coverage.ts` when consumer scope changes. Keep local and CI test entry points aligned, including executable version, generated assets and required environment. Do not add a second competing test map or a parallel validation framework.
- Synchronize asynchronous tests on the specific state, event, or request that makes the next action valid; a rendered control does not imply that its surrounding view is ready. Use controllable fixture gates or a test clock for races and timers. Do not use fixed sleeps for readiness; when elapsed time is itself under test, document the timing contract and use a test clock where practical.
- Required checks must actually execute on the relevant platform. A skipped required native test, unavailable dependency, cross-compilation or mock cannot stand in for target-platform execution. Report missing coverage as incomplete rather than treating the suite's overall success as proof.
- For a defect, demonstrate that the relevant check detects the old behavior when practical, then verify the fix without weakening the contract. Decide whether the implementation or the test premise is wrong before changing an assertion; do not merely edit tests until CI is green.
- Development is complete only when the implementation and affected tests/fixtures/entry points agree and their required checks pass for the delivered source and binary. Reuse unchanged valid evidence; rerun affected checks after subsequent edits. Separate environment/bootstrap failures from product assertion failures and resolve the failing prerequisite before repeating a full matrix.

## Git Commit Messages

Use exactly one line, with no body:

```text
TYPE: English description
```

Use an uppercase type and a concise, specific English description:

| Type | Purpose |
| --- | --- |
| `ADD` | New functionality or capabilities |
| `FIX` | Corrections to defects |
| `OPT` | Usability or performance improvements |
| `REFACTOR` | Structural changes without intended behavior changes |
| `TEST` | Automated test additions or changes |
| `DOCS` | Documentation changes |
| `CHORE` | Builds, dependencies, versioning, and maintenance |

Keep each commit focused on one related group. Implementation and directly related tests may be committed together. Avoid vague descriptions such as `update` or `changes`.

## Repository State

The formal remote is [willvar/vista](https://github.com/willvar/vista).

Use a temporary branch for iterative CI and cross-platform runner investigations. After validation, consolidate exploratory commits into focused, signed commits before merging into `main`; retain regression tests and diagnostics with lasting value.

After merging a task into `main` and verifying the integrated result, remove that task's temporary worktree and delete its merged local branch as part of the handoff. Confirm its tip is reachable from `main`, its working tree is clean (including untracked files), and no process or running instance depends on it. Check ignored files and move any data or verification records that must be kept outside the worktree before using `git worktree remove` without `--force` and `git branch -d` without `--force`. If cleanup is not safe or the worktree or branch was requested to be kept, retain it and report why. Do not remove another task's worktree or branch without authorization.

Deleting a remote branch requires separate user confirmation.

Commit or push only when the user explicitly requests that operation. Authorization to edit, build, or test does not authorize a commit or push. Keep all Git operations within the requested scope.
