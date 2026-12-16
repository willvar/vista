# Frontend development

[简体中文](./README.zh-CN.md)

## Entry points

Use an isolated Vista backend. In `web/`, install locked dependencies, set its loopback address, and start Vite:

```sh
npm ci
VISTA_DEV_BACKEND=http://127.0.0.1:5186 npm run dev
```

Use the backend's actual port. The dev server listens on `127.0.0.1`; `/api` streams through the proxy. Only the dev page's own Origin is rewritten. Without `VISTA_DEV_BACKEND`, API requests return 503. Browser clients call Vista APIs, not upstream model providers.

| Command | Purpose |
| --- | --- |
| `npm run test:unit` | Node test runner for client, state, composables, and i18n |
| `npm run typecheck` / `npm run check` | Vue/TypeScript checking, including Vite and E2E configuration |
| `npm run generate:i18n` | Generate Chinese catalogs and backend reply-language names |
| `npm run check:i18n` | Verify generation, keys, placeholders, and message syntax |
| `npm run build` | Generate/validate translations and build the embedded static site |
| `npm run test:e2e` | Playwright projects, requiring built frontend assets and `VISTA_CHROME` |

From the repository root, `make test frontend` runs unit/types/build and `make test e2e` builds its isolated application and runs browser checks. General requirements and evidence limits are in [verification](../docs/testing.md).

`web/` imports `@vista/client` as a local npm dependency. Dev, checks, and production builds compile the SDK before loading its entry point. Rebuild with `npm run build:sdk` after editing SDK sources; restart Vite if it is serving old modules. Vue scopes, routing, the document language and visibility, and read acknowledgements remain WebUI concerns. See [Client SDK](../docs/client-sdk.md) for the connection and synchronization contracts.

## Browser fixtures

`e2e/frontend-fixture.ts` serves the built application through Vite preview; workers share only the read-only files in `internal/server/assets/`.
`scripts/e2e-setup.ts` builds the separate control-contract page once per Playwright run under ignored `web/.vista/test-state/controls/`; it is not part of the shipped application.
The same setup builds `scripts/resource_storage_fixture` once in its disposable preparation directory. Resource-destination scenarios run that bounded HTTP fixture as a child process, reuse its deterministic hold/failure controls, and stop it after each case; it is not shipped with Vista and does not validate S3 signatures. The separate live Go storage contract uses a real S3 service.
Each worker has its own listener, and each case has its own browser context and mutable API fixtures.
Execution-history fixtures retain real streaming HTTP responses through the listener's SSE handler.
Only the two rendering-failure tests use `startSourceFrontend` to replace source modules before mounting.
Native-server cases in `e2e/fixtures.ts` keep separate configurations and databases; the immutable catalog template is cached per worker, and CLI startup/shutdown is asynchronous.
`shared-fixture.ts` prepares immutable data once per Playwright invocation; global setup gives it a fresh directory and teardown removes it. Failed preparation propagates to every consumer; data is never reused between runs.
`settings-layout-fixture.ts` captures current settings responses from an isolated native instance, then serves them through the built frontend for every language and viewport. It rejects uncaptured reads and configuration/model mutations; saving, reload recovery and reply-language checks retain native-server coverage.
Its worker listener serves pre-serialized JSON and persistent SSE directly over HTTP, keeping large response bodies out of Playwright routing. Settings geometry reads batch related bounds into one browser evaluation; clicks, input and asynchronous readiness retain their own checks.
Geometry helpers wait for fonts, rendering frames and finite animations; timing, negative-observation and gesture tests retain the waits needed by their assertions.
Language and web-credential workflows use reduced motion; dedicated motion tests retain normal transitions and preference-change coverage.
Bulk progress history is generated once through the real Server/Worker, without artificial model latency, and its successful 105-tool/106-model run is checked before shutdown. Each viewport restores its own database and tool outputs with rebased managed paths, without process identities or runtime locks; persistence, pagination, full text, scrolling and refresh assertions stay on the native server.
The first failed attempt retains a trace with DOM snapshots, sources, and network records; Playwright captures a failure screenshot separately, not a screenshot filmstrip in the trace.
A failed case is retried once for diagnosis. `failOnFlakyTests` keeps the command unsuccessful even if that retry passes. Use `--trace=on` only when an investigation also needs traces for passing attempts.
Multi-page workflows activate the page receiving input; peer-page assertions still verify cross-tab updates.

## Static build and loading

`index.html` is the Vite application entry; output is a complete static site in `internal/server/assets/`, embedded as a directory by Go.
The same output can be served by a static host with SPA route fallback and same-origin proxies for `/api` and `/licenses`; the ordinary service backend accepts any Host and Origin and provides credentialed CORS. This does not describe the mobile app’s private listener. Deployment access restrictions belong to the environment or reverse proxy.
Browser API requests use the same-origin `/api` endpoint.
The initial HTML declares the serving mode as `data-vista-host`: `service` for an ordinary Vista deployment, and `android-app` or `ios-app` for the corresponding private app service. [Host capabilities](./src/state/hostCapabilities.ts) apply to both UI entries and restored routes, independently of the viewport and native client runtime.
Settings and session management use lazy routes; statistics loads its charts only when that section opens.
The initial language load requests the effective catalog and English fallback before mounting; later switches apply only after loading and reject superseded selections.
`src/i18n/catalogs.ts` eagerly assembles all catalogs for checks and tests only; browser code uses `loaders.ts`.
Use named Ark component parts so unused parts can be removed from the build.

Assets use content-hashed filenames and immutable caching; HTML uses `no-cache` with ETag revalidation.
Vista serves uncompressed assets; deployments may configure response compression at their reverse proxy.
Missing chunks return 404 rather than HTML.
Lazy-load failures preserve the active view and editors, with an explicit reload confirmation; saved composer drafts restore from the service, including uploaded attachments; changes not yet saved may need to be entered or selected again.

## State and UI boundaries

| Layer | Entry points |
| --- | --- |
| HTTP/SSE client | `../sdk/src/{types,vista,sse}.ts` |
| Global state synchronization | `../sdk/src/workspaceSync.ts` |
| Conversation initialization/recovery | `../sdk/src/conversationSync.ts` |
| Event state | `../sdk/src/state/{conversation,workspace}.ts`, `src/state/runTrace.ts` |
| Conversation loading/sending | `src/composables/useConversation.ts` |
| Shared workspace, models, state subscriptions | `src/composables/useWorkspace.ts` |
| Provider settings / historical runs | `src/composables/useProviderSettings.ts`, `useRunHistory.ts` |
| Shared welcome/conversation input | `src/ConversationSender.vue` |
| Context estimate / compaction | `src/ContextCompaction.vue`, `ConversationExecution.vue` |
| Routes and modal layout | `src/pages/`, `src/WorkspaceModal.vue`, `src/App.vue` |

Settings and the manager overlay the conversation through named route views; opening them keeps SSE active. Mobile settings uses a category page, then the selected settings page; Back returns through that hierarchy. Desktop retains the settings sidebar.

`meta.workspaceOverlay` identifies routes sharing a modal; `WorkspaceModal.vue` uses this stable identity to preserve the frame while switching settings tabs, independent of lazy component resolution. Desktop settings categories share a single entry as tabs; on narrow viewports the directory and its category are separate Back steps.

Use `src/composables/routeLayers.ts` for a user-entered surface that should consume one Back step. A mobile bottom sheet and a desktop dialog can present the same navigation layer; a tooltip, menu, transient confirmation or expansion of the current surface does not get another entry. Declare the owning route and any stable identifier. Render from the committed route, keep drafts and credentials out of the URL, and run destructive actions only on explicit confirmation, never on route restoration.

Open with `useRouteLayer().open()`, use `close()` for a close request and capture `captureClose()` before an asynchronous action. A known adjacent parent consumes its history entry; an in-app close from a direct link replaces to the parent. On narrow viewports or in a mobile host, `ui/mobileBack.ts` lets the top local dialog, staged editor, or interactive popup cancel or block Back first. Routed dialogs pass Back through (`history-back` for an explicitly routed surface; a `mobile-page-exit` owner already has a route). `composables/mobileHistory.ts` restores the committed entry for a consumed same-document Back without pushing an entry. Forward and cross-document navigation retain browser behavior. Android asks the WebUI before traversing WebView history. Nested layers keep their parents mounted. On direct entry and refresh, a nested dialog opens after its parent has mounted so it receives focus and pointer input. Run leave guards for relevant query changes as well as page exits; a discard prompt is part of the pending navigation, not an entry. See `e2e/layer-navigation.spec.ts` and `e2e/settings-navigation.spec.ts` for regression contracts.

The mobile session drawer and message-image preview are route layers. `complete(destination)` consumes a drawer entry when choosing a conversation, settings, or another workspace destination so Back does not reopen the drawer. Responsive layout changes do not push entries. `MessageImagePreview.vue` owns the single zoom viewer above the conversation timeline; restored entries resolve the original image through the current Profile, conversation, message and attachment index without requiring the thumbnail to be mounted.

`ui/Modal.vue` owns the Ark dialog lifecycle, focus, mask and footer; `ui/ModalHeader.vue` provides the shared accessible title, action area and close control. Use the `header-actions` slot for actions beside Close; keep the `title` slot limited to title content. `WorkspaceModal.vue` reuses this header inside its routed frame and owns mobile Back and route-exit motion. Pages supply titles, labels and actions rather than rebuilding modal headers. `closeDisabled` keeps the close control visible but disabled; `closable: false` hides it. Follow the [narrow-screen presentation rule](../docs/product.md#dialogs-and-full-screen-pages-on-narrow-viewports) when opting into `mobile-page`; quick edits and confirmations remain dialogs. It keeps the wide dialog and dismiss behavior, presents the shared Back control, and lets the content scroll between the header and footer above the software keyboard. Narrow pages use horizontal page motion instead of dialog motion and have no backdrop; wide dialogs and short confirmations keep their existing presentation. Use the existing layer’s `pageExit` as `mobile-page-exit` when its navigation removes the page: `mobilePageMotion.ts` slides only the top page out after leave guards approve, without changing the history stack. For directory/detail views that share an open frame, use the `ui-page-pane` transition and keep the directory mounted underneath. Direct entry and reduced motion do not animate entry. Dedicated full-screen editing places its explicit exit action in the same action slot.

Conversation switches abort old view reads and subscriptions, and reject late view callbacks by generation. A send already started in a conversation stays bound to that conversation; its execution is independent of the HTTP client once committed. Event sequences deduplicate SSE replay and reconcile snapshots. A stale snapshot must not replace newer titles, execution, or pending-answer state.

Core initialization uses a consistent `/snapshot` and presents it without waiting for the event stream. Automatic reads of job and artifact lists, compaction status, and context usage wait for the first verified checkpoint for that snapshot. Explicitly opened context and output details still load on demand.
SSE record coverage and separate checkpoints verify applied progress without advancing the cursor.
Stream faults, inactivity, foreground/online events, and manual retry share bounded replay and snapshot recovery, preserving composer state and older-history windows.
Recovery only reads persisted data; it does not resend messages or invoke models/tools, and adds no periodic conversation-content polling.

The workspace owns one additional fetch-based SSE connection for shared state changes.
Subscribe through `workspace.stateSync`; components do not open independent state streams or periodically request status.
Its connection-scoped subscription ID allows batched `PUT /api/events/subscriptions` interest/timezone updates without reopening the stream or reloading workspace metadata.
`useStateQuery.ts` keeps skill inventories and model-selection statistics on revision-driven, cached, cancellable HTTP reads; list updates never replace skill-editor drafts. `SkillEditor.vue` uses `ui/Tree.vue` for existing files, caches drafts per path, saves the selected UTF-8 file with its SHA-256 revision, and confirms discarding drafts. Shared skill revisions update only tree metadata while it is open; file bodies and raster previews are separate on-demand reads. System skills use the same viewer read-only. Mobile navigates between the tree and file inside the same modal.
The server coalesces storage scans for visible storage views and schedules statistics hour/day invalidation in each subscribed viewer's timezone.
Routine Refresh controls are absent from automatically updated views; catalog checks, import reads, authorization, cleanup and error recovery retain explicit actions.
Changed sessions/status, models, catalog progress/history, storage status, MCP settings, and login outcomes arrive as bounded state-frame payloads.
The workspace session list contains open summaries only; archived counts come from status.
The manager owns its paginated summary read and session-revision subscription, cancelling both on unmount; search/filter/count and the selected sort run before database pagination, without the unpaginated endpoint's 1,000-summary limit.
`usePagedList.ts` cancels superseded page reads, deduplicates concurrent requests and compares epoch/revision versions before rereading on a state notification; `ListPagination.vue` provides the shared page and 10/20/50/100 page-size controls.
Replace the current page as one snapshot, keep active title editors mounted, and scope bulk selection to that page; do not reopen the global stream or refresh unrelated endpoints.
`SessionManagerPage.vue` keeps the search/status controls, sorting and selection toolbar, and pagination outside the scrolling list; status filters reuse workspace counts without extra reads. The toolbar offers creation time or recent update in either direction and Title: A–Z, with newest creation first by default and pins first. Paginated `/sessions` requests accept `created-desc`, `created-asc`, `updated-desc`, `updated-asc`, and `title-asc`. Recent update derives from the last persisted conversation event, falling back to creation time; read/pin/open/close actions do not affect it. Only pages sorted by update include `updatedAt`; sidebar reads and shared summaries keep their existing scope and order. Each title/information area enters the conversation, reopening a closed session before navigation and showing a local error if reopening fails. Selection mode uses native checkbox hit areas covering each row, while inline renaming reuses `InlineSessionTitle.vue` and holds the displayed rows until editing ends. Search, filter, sort, page, and page-size changes clear the selection.
`BatchOperationModal.vue` is the shared secondary dialog for batch confirmation, progress and per-item failures; it accepts operation labels, counts and results without owning requests or domain data. It blocks dismissal while running, closes after success, and keeps failures available for review. Bulk session actions retain the displayed rows, pagination, counts and Worker indicators behind this dialog; SSE and underlying page state keep synchronizing. Read the current page after the final mutation before releasing the display snapshot, including after partial failures.
Connection, MCP and skill imports use its confirmation slot for source selection, then show indeterminate progress for the existing single import request; failures return to the preview for correction or retry.
Resource cleanup uses the same dialog and displays actual deletion counts from shared state updates; an HTTP 202 acknowledgement starts progress, and the final pushed storage state ends it.
Use determinate progress only when completed and total item counts are known; do not invent per-item progress or split an atomic request just to animate a bar.
The visible fill transitions between completed counts and respects reduced motion; native progress retains the accessible values.
Show failure results only for failed entries or a batch-wide `error`; `failureSummary` is a label, not a failure flag. Keep successful progress content stable through the dialog's exit animation.
HTTP initialization and SSE updates must have the same view scope; check response contents and bytes alongside request counts.
Subscriptions initialize from the latest matching payload and serialize their own reconciliation; components must not add a separate mount-time read for the same subscription.
Initial/reconnect calibration, missing or oversized payloads and bounded content pages use ordinary HTTP.
Shared login updates contain outcomes only; authorization links/codes remain attempt-specific reads.
`StatisticsSettings.vue` uses `useStatistics.ts` to read/cache bounded 7/30/90-day chart history only while mounted; the shared stream carries statistics revisions rather than chart payloads. Period changes and reconnects reject cancelled/stale reads. `client/activity.ts` batches actual visible input minutes; it never reports idle presence or reads statistics from other views.
`StatisticsTrend.vue` delegates trend scales, responsive axes, SVG rendering and pointer/keyboard navigation to TanStack Charts; the selected day remains application state, and the heatmap remains a seven-by-24 grid of accessible controls.
The visible Model HTTP tab consumes saved-record summaries and revision coverage from the same stream; bodies remain on demand and new records preserve the current selection.
Apply session-list payloads against their saved per-conversation event boundaries so delayed global frames cannot undo newer conversation state or send acknowledgements.
Unchanged checkpoints initiate no reads or repeated state payloads.
Apply successful command acknowledgements locally; let topic notifications reconcile shared views instead of adding a second workspace refresh.
Session metadata changes push only the list; runtime lifecycle changes also push status, while model/tool progress stays on the conversation stream.
Global reconnect reconciles current subscribed state, while conversation reconnect retains durable cursor replay.
Metrics are pushed only for debug subscriptions; local elapsed-time clocks are independent of network synchronization.
`RenderGuard.vue` isolates execution-detail failures; `MessageMarkdown.vue` falls back to plain text.
See [synchronization contracts](../docs/architecture.md#conversation-synchronization) for timeouts and ownership.

Main model text is a message-area row, distinct from execution details. `main-outputs` indexes history; visible rows load full model text. Formal replies replace the corresponding row by `outputTurn` rather than duplicating it. Reasoning, tools and child activity appear chronologically inside always-visible, visually secondary execution messages. `RunTrace.vue` and `TraceSteps.vue` keep one chronological sequence instead of separate folded agent lists. Tool calls show a clickable icon, operation and target; their results are collapsed initially and expand in place. Opening a result loads any missing full content through bounded, cached reads; closing it retains its disclosure state and cached results while scrolling through loaded history. Saved task reports project as ordinary assistant rows at their completion events without adding formal messages or model history. Mounted rows fetch missing text through the existing model-output endpoint and cache. Unsubmitted child prose is not a visible reply; neither it nor the report breaks a main output span. A call count or whole-run failure alone does not create an empty execution panel; whole-run diagnostics appear in the message area.

`ConversationExecution.vue` renders the current action, elapsed time and latest activity in ConversationSender's optional `execution` header slot, inside the composer card. Elapsed time precedes last activity in one wrapping metadata row below the current action. A subtle header background and divider share the input's border and focus treatment; no empty band remains when no status is shown. It also owns the single automatic/manual compaction indicator and interrupted/failed details, without a dedicated compaction cancel action. Manual maintenance visibility is independent of ordinary task cancellation. The conversation header retains the compaction entry and a Subtask-icon background-process entry with its active count; process ownership and monitoring remain unchanged. Its local display clock uses run timestamps from the consistent conversation snapshot and durable events, with no polling; child activity updates the last-activity clock without replacing the main action. The status stays visible between model and tool steps and shows **Waiting for process result** while the active run waits for a required background job.

`ConversationRecentMessage.vue` references the latest known canonical user message once its text and attachments are above the message viewport, even if the row's footer or padding is still visible. It is absent while the content remains visible, browsing older message windows, viewing overlays or showing pending inputs. A single summary row below the title becomes an icon on short viewports. Leading quote context is excluded only from the summary; the original text remains complete, with images loaded through existing on-demand components. The reference and header geometry remain stable while a readable window is retained during destination preparation. Original viewing does not navigate history; locating uses the bounded history preparation and scroll path. It does not create messages, alter model context or add background requests.

Checklists exist only in model context, not frontend state or chat display projections. Empty `internal` public events preserve cursor coverage; execution traces omit checklist-update tools. `PendingInputs.vue` sits above the whole composer card. On hosts that can launch shell jobs, `CapacitySettings.vue` edits the per-conversation active background-job limit under About Vista → Advanced settings → Memory and capacity. `BackgroundProcesses.vue` shows deadlines, scheduled warnings and warning delivery times on demand, synchronized through the existing event stream without polling.

`useConversationHistory` prepares records in internal batches of 20 messages; these batches are not the number of rows rendered and do not expose page controls.
A complete saved tail supplied by the opening snapshot fits in small hidden batches and appears together when it covers the viewport. Seeded runs reuse the snapshot for their collapsed rows and text spans; expanded tool bodies, earlier history and unsupported runs use their existing on-demand reads.
If that seed falls short, fitting can continue from already available rows after the latest reply appears, without paging in older messages.
Seed eligibility belongs to the completed run, not to whether its conversation is idle. Background work and queued input do not veto an otherwise eligible run; unfinished and out-of-budget runs are not seeded.
A complete saved reply at the visible tail can be read while related output indexes and execution history load. Finishing those reads refits the tail only if the reader is still following it. Incomplete bodies keep a local loading row until the full text is ready, with at most four concurrent body reads for a bounded range near the viewport or explicit scroll destination.
Opening requests output indexes and execution overviews for the newest run, not intermediate layout probes. At the latest end a visible trace prepares one compact recent event page; browsing earlier history resumes its cursor. Explicit navigation still prepares its destination.
`conversationTimeline.ts` orders loaded messages and prepared execution steps by stable key and event sequence. Small windows render in normal flow. Once more than 32 retained rows are needed, one TanStack window mounts the viewport and nearby rows inside the same native scroll container. Its extent represents the retained range, not unloaded history. Only the viewport and a bounded preparation range demand message bodies and execution details.
Rapid native movement in a windowed conversation uses text previews at the same estimated or measured heights; only the current window returns to full rendering. A prepainted viewport backdrop is exposed outside the mounted window without changing the scroll extent. While reading, late layout and its scroll-anchor correction are committed before paint.
The latest window is fitted to at most two heights of the message viewport on entry and resize, using measured collapsed row heights. A single taller row stays whole; manually browsed history is not discarded on resize.
Scrolling toward the beginning extends the retained history without keeping offscreen rows mounted in a large window. Newer rows remain unmounted while reading elsewhere; at the latest end, burst updates reveal the bounded tail or append incrementally to an already browsed window.

Loaded message indexes remain at both ends, so browsing older history does not evict the latest replies.
Model-output bodies use a separate 32-entry, roughly 8 MiB presentation cache; bodies required by the current viewport can exceed the cache budget without truncation. Eviction releases full-body copies in synchronization state and leaves indexes and measured heights intact.
Body reads return their snapshot version with the text. Presentation caching and source-buffer release require that version to match the current row; a newer SSE update keeps its buffer and prepares the row again.
Returning to an evicted body reads it again, with its last measured box held until the full text is ready. Tool outputs share `useFullOutput`'s separate cache with the same entry/text budgets.
`useFullOutput` uses TanStack Vue Query for snapshot-keyed HTTP deduplication, cancellation, loading/error state and cache reuse. The last viewer leaving cancels a pending read; inactive bodies are evicted by the entry/text budgets, while open viewers keep complete text. `client/queries.ts` disables automatic focus/reconnect refetching and retries; SSE and explicit retries own those decisions.
During native scrollbar dragging, touch movement and wheel/keyboard scrolling, HTTP and SSE continue updating synchronization state while presentation changes and new measurements are staged.
First entry hides the timeline only until the snapshot window has been positioned. After opening, the native scrollbar and gesture input remain available during history reads. Pending bodies and required execution details show loading at the affected row rather than freezing the viewport.
An explicit quote or recent-message jump owns the history window from the click. It resolves the referenced index and page before scrolling to the corresponding DOM row. Completing the opening index does not shrink a window being navigated; a lost target or canceled navigation releases the preparation.
The controller prepares the bounded destination, then scrolls to its measured row. In a virtualized history, a jump to the latest reply only completes when the prepared tail is at the browser's actual end; if a write is missed or clamped it retries a bounded number of times. Wheel, touch, keyboard and scrollbar input can cancel a pending explicit jump; a stable scrollbar gutter preserves content width.
Cold expanded outputs retain inline loading and retry controls. Earlier-page reads can show a top indicator without blocking scrolling; the visible row stays anchored when the page is inserted. HTTP and SSE reception continue throughout preparation.
`useConversationScroll` uses native scroll coordinates and actual row geometry to preserve the readable anchor after a prepend, to reveal quoted messages, and to stay at the end when following.
Gesture ownership ends only after input and scroll events settle, not from layout notifications. A touch tracks its original target so end/cancel can release staged updates even on navigation.
Content and viewport changes preserve following or history reading. Wheel, touch, keyboard, scrollbar and execution inspection cancel a pending jump; reaching the end, sending or the single Jump to latest control resumes following.
Recovery keeps a browsed prefix and its position while the authoritative replacement prepares. Images reserve their boxes before download, and expanded outputs keep their measured height while a cold cache is restored.

A stable text selection offers quoted follow-up after 350 ms. Dragging/selection changes, copy, scroll, or Escape dismiss it. Quote drafts are conversation-scoped and sent as Markdown with the question through the normal user-input path, including steering/queueing. The combined message still has the 8 KiB input limit; failure retains the full draft. Editing and withdrawal share the [conversation rollback contract](../docs/message-revert.md).

`src/ui/` contains Vista's presentation components. Ark UI supplies interaction and accessibility primitives for dialogs, selections, menus, toggles, sliders, pagination, collapsible sections, and the workspace splitter. Basic buttons, text fields, message bubbles, and the composer use native elements. Conversation state, rendering windows, and send behavior remain in Vista's existing state and composable layers. `@tabler/icons-vue` supplies the imported SVG icons; shared CSS sizes them relative to the surrounding font.

`TabbedModal.vue` composes the shared dialog and Ark tabs with a bounded height, a scrolling active panel and persistent tab drafts. On narrow screens About advanced uses a directory and a full-width selected panel without remounting the editors. Its page header and directory rows share the styles of the Settings directory. On desktop the Advanced settings sidebar shares the Settings header and touches the frame edge below it. Section tabs share the sidebar style but switch panels without pushing history entries. On narrow screens a section adds `advanced-section:<key>` after `advanced:`; Back to the directory keeps drafts and the shared Save changes action. The Debug mode row opens a compact editor at `advanced-section:debug`; Done updates the draft and dismissal leaves it unchanged. Viewport changes do not add history entries. Invalid drafts in About advanced settings disable the other section choices until corrected. `AboutAdvancedSettings.vue` uses one Save changes action for all tabs, validates every editor before writing and confirms a port restart before saving any section. It saves the port last; a later failure retains unsuccessful drafts without rolling back earlier successful sections. Dismissing a dirty modal requires confirmation.

`src/ui/appearance.ts` stores `vista-appearance` and syncs same-origin tabs. Semantic colors and control dimensions live in `src/ui/tokens.css`; shared component styles live in `src/ui/components.css`. Startup applies theme before styles. Motion follows `prefers-reduced-motion`, including component motion, CSS transitions/animations, and JavaScript smooth scrolling.

Keyboard navigation stays enabled. Tab moves focus unless an input consumes it for completion; preserve text editing, IME, send shortcuts and Escape. Enter submits synchronously when it is a normal keypress; active composition, `isComposing` and key code 229 prevent candidate-confirmation sends. There is no post-composition time window for Enter. Preedit belongs to the native editor, not tab recovery or server drafts. Only committed text enters revisioned autosave. Reformatting a quote hint must not refocus the editor or move its caret. The draft clears after Vista accepts the request, not after upstream model success.
Use `:focus-visible` for navigation indicators; pointer focus alone must not draw a keyboard ring.
`AppProvider` tracks Ark UI's interaction modality; focus outlines use `--focus-outline` so mouse/touch focus restoration stays quiet while keyboard and assistive navigation retain their indicators.

Text actions use the shared `Button` at its default 36px height, including list actions and confirmation popovers; do not use `small` or shrink them through local padding, height, or font overrides. Icon buttons use `.icon-button` and the shared `--button-icon-size`: 32px on desktop, 44px at widths up to 830px or with a coarse pointer. Send controls, message actions, image-preview dismissal, and sidebar navigation retain their dedicated layouts.

Empty views use `src/ui/Empty.vue`, with one shared illustration and spacing and typography in `.vista-empty-state`; narrow sidebars use `.vista-empty-state-compact`. Keep loading and errors separate from empty results, preserve context-specific descriptions, and omit pagination when no results exist.

`TraceToolResult.vue` renders `write_file` and multi-file `apply_patch` artifacts through `FileDiffOutput.vue`.
The diff records the committed write, not current filesystem contents; `RunToolOutput.vue` loads it when the full result is requested through the existing bounded output cache.
Unified hunks retain old/new line numbers, insertion/deletion markers and escaped text; fixed-height virtual rows bound DOM size and horizontal scrolling contains long lines.
Keep creation, unchanged-content and unavailable-diff states distinct, and preserve metadata-only results from older histories.

## Shared configuration editor

`src/SchemaForm.vue` owns the form-only draft and JSON Forms/Ajv validation. There is no raw JSON editor or mode switch. Required-value markers and `aria-required` describe mandatory input, not mere object-property presence: empty-allowed strings and false-capable switches are not marked, while the schema still validates their types and property presence. Renderers in `src/schema/` map scalars, enums, objects, ordered lists and write-only password inputs to Vista controls. Invalid field values stay local and block saving. Parent views own explicit save actions and typed API requests. Capacity presets are a separate schema-driven draft selector: choosing one fills all three numeric limits, never saves automatically or persists a preset ID, and manual values retain a Custom state. Business pages own section order and adjacent explanatory figures; UI schemas declare controls within each group. UI-schema enum controls can provide `enumGroups` for native select groups and `enumFullLabels` for unambiguous collapsed labels; the renderer stays independent of service names and keeps the underlying enum values. Fixed service priority lists use `reorderOnly`, never mutable per-row enum choices. Draft equality ignores object-key order but never sorts arrays. Ajv messages are localized by keyword; path-addressed business issues join JSON Forms additional errors so the actual control gets an error message, ARIA linkage and visible invalid border. Shared field before/after slots keep explanatory content adjacent without teaching renderers business field names.

Adapters expose editable setting fields and separate write-only credential-input drafts for the sections of `config.json` (`version: 2`); the agent editor also includes separate global `AGENTS.md` instructions. Static credentials live in `key.json` (`version: 1`), giving three fixed user filenames, regardless of the section count. Its `entries` map opaque references to `{section, owner, values}` bundles; managed model/MCP records, proxy profiles, resource backends, or the search object carry `credentialRef` in the main document. Owners follow stable identities, not display names or list positions; do not construct owner strings in UI adapters. See [configuration editing](../docs/product.md#configuration-editing) for section purposes, credential fields and migration inputs. Repository schemas and adapters are source code, not runtime configuration files; missing sections keep their existing defaults or environment fallback, and explicit empty/`null` values retain their typed meaning.

Form drafts never contain a complete `config.json`, its `version: 2`/section wrapper, or `key.json`. Credential-input drafts contain blank saved-secret placeholders and explicitly entered values only; write-only renderers mask them, and existing typed adapters retain reuse/clear rules. For service settings, the draft is `{"port":6186}`, stored in `config.json` · `server`, not `{"version":2,"server":{"port":6186}}`. Static model fields `apiKey`/`accessToken`/`authToken`/`appCode`/`headers`, MCP `token`/`clientSecret`/`headers`, and search `apiKeys`/`jinaApiKey`/`deepseekFetchApiKey` belong to private bundles. Entire custom `headers` objects move conservatively, not just recognized authorization headers. Public `clientId`, routing and identity settings stay in the main file.

Both JSON files remain private `0600` files in a `0700` Unix configuration root. This is plaintext file isolation, not encryption, a system keyring, cloud KMS or a same-user process security boundary. The main file can still reveal internal addresses and project/account identifiers and is not automatically safe to share. `AGENTS.md` stays separate from JSON. Skills, SDK account/refresh/login authorization data, generated catalogs and SQLite/runtime state are outside the three-file count; authorization is not redesigned and OAuth/login tokens are not migrated. Startup migration does not overwrite instructions or restore older account identities.

One-time conversion belongs only to Server startup, after acquiring the instance lock and before application settings load: it accepts the seven legacy JSON files only when no main exists, or upgrades the previous inline unified v1. It validates and prepares the conversion, verifies private exact backups with `SHA256SUMS` covering actual sources (including v1 main/existing key files as applicable), publishes keys before main references, verifies the published pair and required durability, then removes only unchanged legacy source originals. The private backup is retained, not automatically restored. A current main makes later starts validation-only: healthy starts do not scan legacy paths, import old data or create another migration backup; leftover old files are ignored even for missing sections.

Normal reads and writes use only current `config.json` v2 and `key.json` v1, without legacy data or credential fallback. Libraries and first writes do not migrate; normal access to old or unmigrated data reports “start Vista to migrate” instead of copying old values. Explicit writes in a fresh empty root may initialize the current files, but do not convert old state.

Provider selection, model discovery, OAuth, imports and private credential controls stay outside the JSON draft. Existing typed APIs resolve private bundles internally; keep their current masking, blank-to-reuse and explicit-clear semantics. Never expose saved credentials or copy redacted GET password/header values back into files. Saving uses those typed APIs, not an arbitrary filesystem-write endpoint or a credential-file editor. Preview limits are UTF-8 byte counts, with 0 meaning unlimited.

Parent-value changes preserve local raw or invalid drafts; reloading current values requires confirmation before discarding them. This local stale-draft handling does not provide CAS across all APIs. Service configuration uses the compact `server` revision; network settings/checks use an opaque private-section revision and model connection edits use their settings version. Other adapters retain their typed save semantics. The shared store serializes main/key-document writers with `state/config.lock` and updates a section in the latest main document while preserving other sections and credentials. It stages new immutable key references/entries while retaining old entries, publishes main references second, then removes only previously active references dropped by that committed update. Each replacement is atomic, not the pair; existing unreferenced/interrupted entries are not blindly garbage-collected, and secure erasure or automatic old-identity cleanup/recovery is not promised.

Store reads verify current private bytes and SHA-256 before reusing decoded content, including metadata-preserving edits. Secret-bearing reads recheck the main snapshot after reading keys and retry publication/pruning races; invalid/missing references in a stable snapshot fail closed without old-secret fallback. An existing main file is the sole source; older binaries must not use the migrated directory. Nonsecret section reads do not load the key file per request. Confirmed full reset retains the common writer lock, and Unix directory synchronization remains part of publication durability. None of this adds global hot reload for direct file edits. Existing typed API saves keep their runtime effects, agent/UA retain their direct-read boundaries, and cached model/MCP/search/capacity settings keep their reload/start requirements. A user-confirmed port change is the exception: Save and restart reserves the target in the successor before saving and returns the new address; the old tab uses a bounded readiness-image check and an explicit new-tab link. Port errors have their own codes rather than masquerading as revision conflicts. The saved port remains separate from the actual listener: precedence is CLI `--port` > `VISTA_PORT` > current `server.port` > default, and the regular WebUI Restart keeps the actual port. The CLI may read startup port inputs read-only for validation before restarting, without writing or migrating configuration; it does not promote a saved/default port into a synthetic explicit `--port`. The Server resolves the actual startup port after migration or current-format validation; preserving the live port for WebUI Restart is distinct from promoting saved/default values. See [storage contracts](../docs/architecture.md#unified-configuration-storage).

## Network configuration

`NetworkSettings.vue` owns Global requests and proxy profiles; `NetworkProfileEditor.vue` keeps credential drafts write-only. `ProxySelection.vue` selects saved profiles before service sign-in/discovery. `useNetworkConfig.ts` shares reads and scoped redacted snapshots while preserving drafts and rejecting stale responses. Advanced settings and connection-check behavior are documented in [network configuration](../docs/network.md).

## Structured questions

`src/schema/question.ts` adapts the restricted question contract into JSON Schema conditional requirements and JSON Forms `SHOW` rules. Internal `qN` paths are independent of model IDs and labels. The same generated rules determine the active navigation path and normalize inactive answers; only active answers are submitted. Backend validation remains authoritative.
`QuestionForm.vue` retains one-panel navigation, keyboard/focus behavior and explicit submission. `schema/QuestionChoiceControl.vue` uses JSON Forms state and Vista radio/checkbox/text controls for choice descriptions and custom answers. It is loaded on demand with the questionnaire rather than adding JSON Forms to the initial conversation bundle.
`ConversationSender.vue` owns the only active questionnaire through the optional `ui/Sender.vue` content slot and `contentActive` flag; message history stays read-only. Both the ordinary textarea and pending form remain mounted across mode switches, with hidden controls disabled. `useQuestionComposer.ts` stores only the answers/text presentation choice under the session/run/call identity, removes it after actual pending consumption and never mutates pending or sends a request. Active editing/composition defers takeover; explicit quote or message editing selects text mode. Accepted answers return to the ordinary editor immediately, while failed submissions retain answers and show an inline retry notice. Embedded question bodies scroll within the bounded composer; navigation, submit and shared model controls stay outside that scroller. Default Sender consumers retain their ordinary editor behavior.
`SchemaForm.vue` accepts optional additional `renderers`, `normalizeDraft` and `draftUpdates`. Questions opt in to normalized incomplete draft updates; settings retain their default valid-only updates, explicit saves and conflict handling. No settings API, data projection or credential behavior changes. Question answers belong to conversation history and must not replace dedicated credential-entry workflows.
Session-storage drafts include the original prompt fingerprint, internal data and active question key, scoped by session/run/call identity. Restoration rechecks choices and visibility; switching branches clears dependent values without changing independent answers, and successful submission removes only that request's draft.

## MCP OAuth callback submission

`MCPSettings.vue` starts an attempt with `POST /api/mcp-servers/{id}/login` and reads its authorization link through `GET /api/mcp-auth/{id}`.
Open or copy that link and authorize in a browser. A browser connection error after authorization is expected: copy the complete callback URL from the address bar, return to Vista, paste it into the dialog, and submit it.
Attempts expire after 5 minutes; closing the dialog cancels with `DELETE /api/mcp-auth/{id}`, including a start response that arrives after closing.
Do not paste callback URLs into chats or logs.

Submit only while `pending`: `POST /api/mcp-auth/{id}` with JSON `{ "callbackUrl": "complete URL" }`.
HTTP 200 returns a Login in `exchanging` with an empty `authorizationUrl`; HTTP 400 leaves the attempt pending so the input can be corrected and retried; HTTP 409 means not ready, already submitted, or terminal and triggers an attempt-specific recovery read.
`starting`, `pending`, and `exchanging` are active; submission is disabled while its request is in flight or while exchanging, but cancellation stays available.
Shared MCP login updates contain only `id`, `status`, and optional `error`; they never carry authorization links or callback URLs.
Attempt IDs, generations, read revisions, and forward-only phases reject late responses and prevent SSE completion from regressing when a POST response arrives later.
Completion uses the shared state payload without another configuration or login read.

The callback field is limited to 8,192 characters and lives only in component memory, with autocomplete and spellcheck disabled.
Cancel, retry, unmount, accepted submission, exchanging, and terminal outcomes clear it; request or validation errors retain it while the attempt remains pending.
The UI sends it only as the Vista API request body: it never opens or fetches that URL, logs it, or saves it to browser storage.
All maintained languages share the instructions and controls; Chinese regional catalogs come from the generator below.

## Internationalization

Language registration and client matching are in `src/i18n/languages.ts`; region choices are in `src/i18n/regions.ts`. Only maintained wording variants are offered, not every CLDR territory or differences in date formatting alone. Automatic mode and single-region languages hide the region selector. Effective region is used for formatting and the next run's default reply language; explicit user language requests take precedence.

Maintain Simplified Chinese in `src/i18n/locales/zh-CN.ts`, with corrections in `src/i18n/chinese-overrides.ts`. `scripts/generate-chinese.ts` uses locked OpenCC JS to generate Taiwan (`twp`), Hong Kong/Macau (`hk`), and Singapore/Malaysia catalogs, storing only differences from their shared bases. Do not edit generated catalogs directly. Generation preserves placeholders, inline code, and URLs; OpenCC is a build dependency, not browser runtime code.

Other regional wording is maintained in `src/i18n/regional-overrides.ts`. `AppProvider.vue` passes the effective locale to Ark UI; component labels and announcements use the same application catalogs. `scripts/generate-reply-languages.ts` derives `internal/replylanguage/language_names.json` from the same language registry. Dev and production builds generate both outputs; `check:i18n` rejects stale generation. Tests cover keys, syntax, placeholders, region matching/formatting, backend names, and plural forms.

## Browser checks

[playwright.config.ts](./playwright.config.ts) defines:

| Project | Viewport |
| --- | --- |
| `desktop` | 1440 × 900 |
| `mobile-portrait` | 390 × 844, touch |
| `mobile-landscape` | 568 × 320, touch |

Set `VISTA_CHROME` to the browser executable; direct Playwright runs may set `VISTA_BIN` (otherwise the fixture uses repository `bin/vista`). Prefer `make test e2e`, which builds `.vista/test-state/bin/vista-e2e`. List tests with:

```sh
VISTA_CHROME=/absolute/path/to/chrome npm run test:e2e -- --list
```

[e2e/fixtures.ts](./e2e/fixtures.ts) manages separate configuration/state, explicit ports, simulated model services, and cleanup. Reports, failed screenshots, traces, and browser profiles stay under `web/.vista/test-state/`. Failed cases get one diagnostic retry and remain gate failures even if the retry passes. Catalog tests seed the automatic-check schedule to avoid unintended upstream fetches.
