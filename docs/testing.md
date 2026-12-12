# Verification entry points

[简体中文](./testing.zh-CN.md)

The [Makefile](../Makefile) groups checks by behavior. The sections below describe their entry points, dependencies, and environments.

## Make targets

Run from the repository root with Go 1.26.1 or later, Node.js with native TypeScript support, npm, Python 3, and Make. The race target also needs a supported C compiler/toolchain. Direct Go commands use `GOWORK=off`.

```sh
make test
make test go
make test frontend
make test e2e
make test integration
make test mcp
make test memory
make test capacity
make test all
```

| Goal | Current checks |
| --- | --- |
| `test` (without another goal) | Go/frontend checks, fixed browser smoke flows, and affected modules plus their consumers |
| `go` | Go unit tests, `go vet`, and `go test -race` |
| `frontend` | Node unit tests, UA version updater checks, Vue/TypeScript checking, i18n validation, and embedded asset build |
| `e2e` | All desktop-applicable Playwright scenarios in a desktop browser; selected responsive, touch, and scrolling scenarios in mobile browser viewports |
| `integration` | Native CLI/Server/Worker application test and smoke scripts for persistence, tools, queues, compaction, conflicts, and faults |
| `mcp` | SDK stdio/HTTP fixtures and pinned upstream Filesystem/Everything servers |
| `memory` | 20 open conversations plus 200 additional turns in one persistent Worker, with memory regression checks |
| `capacity` | Mixed stdio/HTTP MCP, shell and child work; Chat/Responses long output; slow SSE; eight image adapters |
| `all` | All seven goals in sequence, stopping at failure |

Explicit goals such as `make test frontend memory` run only those checks; shared prerequisites run once. Locked npm dependencies are installed when needed. Browser checks find Chrome/Chromium on `PATH`; set `VISTA_CHROME` to override. Integration scripts require `sqlite3`. Missing prerequisites fail explicitly. MCP upstream dependencies may require network access to install.

Make builds test executables under `.vista/test-state/bin` and uses separate configurations and ports. It does not replace `bin/vista` or restart the user's instance. Browser state, traces, screenshots, and HTML reports live under `web/.vista/test-state/`; see [frontend checks](../web/README.md).

`E2E_ARGS` passes options to Playwright without changing the default projects, for example `make test e2e E2E_ARGS='--max-failures=1 --workers=2'`.
Independent cases can run in parallel within one spec file.
Local runs default to at most four workers, capped by available CPU parallelism; CI uses two, and `--workers` overrides either default.
Each case retains its own browser context and mutable fixture state, including isolated configuration, database and port for native Vista instances.
Shared browser fixture builds and the two source-module failure-injection exceptions are described in [frontend checks](../web/README.md#browser-fixtures).
Failed cases run once more for diagnosis; even a passing retry fails the gate. Playwright records the first attempt and retains its trace only on failure. Both fixed smoke and viewport CI jobs collect first-failure diagnostics.

`make test` compares staged, unstaged and untracked source against `HEAD` by default.
Set `TEST_BASE=<commit>` to include changes already committed since an earlier validation.
The selector in [`e2e-coverage.ts`](../web/scripts/e2e-coverage.ts) adds the browser consumers of known modules and always retains `@smoke` workflows.
Shared components, global styles, fixtures, build/configuration changes and unclassified source select the complete browser suite.
Regenerated frontend bundles follow the accompanying source selection; bundle-only changes select the complete suite.
Confirmed documentation-only changes run no product checks. Unit-test-only changes retain smoke without unrelated browser scenarios. CI and build changes select conservative coverage.
Selection and result records, source identity, binary SHA-256 and elapsed browser time are written under `.vista/acceptance/local-checks/`.
Custom file/grep filters use `make test e2e`; the local selector rejects filters that could silently remove mandatory smoke or consumers.

Desktop remains the complete browser baseline.
Mobile projects use the explicit responsive coverage list, including multilingual layout, touch, dragging, scrolling, native conversation scrolling and history pagination and modal geometry; width-independent persistence and protocol recovery run once on desktop.
Mixed suites for controls, page contracts, quoted replies and background processes mark their viewport-dependent cases with `@responsive` instead of repeating the whole file on phones.
Value rules, keyboard behavior and request contents retain their desktop browser assertions; dedicated touch cases and layout checks still run in both mobile orientations.
The same classification applies locally and in CI.
Language detection, saved preferences, localized controls and request-language injection remain desktop workflows; separate language-parameterized checks perform the page-wide layout sweeps, verify both themes, and capture nested dialogs on all three viewports.
Pure state/protocol checks also run through Node and Go tests rather than depending solely on browser repetitions.

## CI builds and releases

[`validate.yml`](../.github/workflows/validate.yml) runs Go/frontend checks and fixed browser smoke flows on `main` pushes. On pull requests, `Merge gate` requires the selected browser scenarios and native targets against the tested merge result. `Fast CI` by itself does not certify a release candidate.

A candidate binds one commit and version to six desktop archives, two locally signed APKs, one unprovisioned IPA, and their verification manifest. Browser shards use the executable unpacked from the Linux amd64 archive. Native window and tray checks require a desktop session. A package report covers architecture, executable metadata and archive contents; native runtime reports describe the checks actually run. For the coverage of a specific release, see its release notes. Package checks do not replace incomplete native desktop or device testing.

For a release dispatch, the local Linux builder creates all desktop archives and signs macOS and Android packages before verification. GitHub independently verifies those files without rebuilding or re-signing them. The manual [Codemagic workflow](../codemagic.yaml) `release-apple` builds the IPA. Both receive the same full signed `source` and `release_version`. Ordinary pull-request checks are unchanged. No cloud workflow publishes or holds the Android signing identity.

Build from that clean commit with `scripts/prepared_inputs.py build --source "$source" --version "$version" --archive "$transfer" --android-identity "$identity" --macos-signer "$rcodesign"`. Set the Actions secret `VISTA_BUILD_INPUTS_URL` to a short-lived private HTTPS link for the transfer archive and dispatch `validate.yml` with the printed `prepared_sha256`. GitHub verifies the manifest and its file digests against an independently built frontend. For `v0.0.1`, Windows ARM64 is verified as an archive on Linux. For `v0.0.1` and `v0.0.2`, Android and iOS require package checks, not device or simulator results.

From a clean checkout of that commit, assemble the provider inputs with:

```sh
python3 scripts/ci_release.py --assemble "$GITHUB_RUN_ID" --apple-build "$CM_BUILD_ID" --source "$source" --version "$version" --output "$bundle"
```

The output directory must be new. Use an authenticated `gh` client and set `VISTA_CODEMAGIC_APP_ID` to the trusted Vista application ID. Keep Codemagic read access local (`CODEMAGIC_API_TOKEN` or the owner-only file `~/.config/codemagic/token`). The verifier checks the official repository, runs, required steps, matching embedded frontend and artifact digests. Assembly and acceptance read the independent receipts from both providers; publication verifies the saved bundle without calling either build service.

`scripts/ci_release.py --verify-inputs` checks the candidate input bundle. `--accept-mobile` checks the signed APKs, the IPA, and the supplied acceptance record. It writes the accepted manifest and checksum list without rebuilding or modifying the archives. For `v0.0.1` and `v0.0.2`, the record contains only `source`, `version`, and `run`; no device receipts are required. `--verify-bundle` checks the final manifest and `SHA256SUMS`.

The release commands use `--source` for the full commit SHA, `--version` for the release tag, and `--output` for the bundle directory. `--publish OWNER/REPO` requires a signed annotated tag bound to the final manifest by `Vista-Candidate-SHA256`. It reads the verified archives without rebuilding or overwriting release attachments.

## Target-platform application checks

Build the application for the target OS, then run its application test there:

```sh
VISTA_TEST_BINARY=/absolute/path/to/vista GOWORK=off go test ./internal/launch -run '^TestNative(Application|ResetPort|WindowsDesktopLauncher)$' -count=1
```

On Windows, set the equivalent environment variables in PowerShell and use the `.exe` path. A cross-compiled `go test -c` executable can run without installing Go on that machine. The tests use temporary configuration and a simulated model, exercising real application Workers, shell/background work, cancellation, startup/shutdown, reset, and crash recovery. The Windows desktop-launch test uses a private Explorer-named parent and browser command to check startup, reopening, and the native startup-error dialog without opening the user's browser. Platform-specific tests also cover process ownership and cleanup.

On Windows, the service checks (`VISTA_TEST_BINARY`) and desktop checks (`VISTA_TEST_DESKTOP`) use the same `vista.exe` from the archive.
`desktop/build.py --test --output <file>` builds the test runner, not a second application.
The tray test runs in an interactive Explorer session and checks that Vista registers a single tray icon, reopens the same window, reports service status, and can restart or stop the service.

Cross-compilation confirms compilation only. Mock endpoints establish request/stream behavior, not real account authorization or live-provider compatibility.

## Capacity tools

| Script | Purpose |
| --- | --- |
| [capacity_smoke.mjs](../scripts/capacity_smoke.mjs) | Open-conversation and repeated-turn memory regression |
| [mixed_capacity_smoke.mjs](../scripts/mixed_capacity_smoke.mjs) | Mixed shell/MCP/child tasks, stdio or HTTP |
| [slow_sse_capacity_smoke.mjs](../scripts/slow_sse_capacity_smoke.mjs) | Slow event readers and long replies |
| [long_output_smoke.mjs](../scripts/long_output_smoke.mjs) | Long model-text persistence and reading |
| [image_capacity_smoke.mjs](../scripts/image_capacity_smoke.mjs) | Concurrent and repeated image input; historical images must not be resent automatically |
| [image_guard_smoke.mjs](../scripts/image_guard_smoke.mjs) | A 50 MiB original, Worker memory interruption, retained original and text recovery without replay |
| [evaluate_mixed_capacity.py](../scripts/evaluate_mixed_capacity.py) | Evaluate mixed-workload reports against its explicit cgroup, workload, and memory-growth checks |

Direct script runs need an absolute `VISTA_BIN` and isolated `VISTA_TEST_TMPDIR`; mixed/MCP workloads also need `VISTA_MCP_FIXTURE`. Parameters are defined in each script. The 20-session load scripts explicitly configure an 8 GiB admission budget and 20 concurrent executions in their isolated state; they do not rely on the product defaults. The evaluator expects the report's specified 8 GiB cgroup and workload; it is not a generic validator for arbitrary reports. Ordinary `make test memory`/`capacity` does not create a constrained cgroup or establish a long-duration capacity guarantee.

Record executable SHA-256/source revision, platform/toolchain, parameters, failures, Worker identities, idle heap/RSS, and any cgroup peak/OOM values. Compare several idle checkpoints after warm-up. Measured-memory admission and Go soft limits are not OS hard memory limits. Measure browser memory separately; bounded cache tests do not by themselves prove browser endurance.

## Live-model benchmarks

Use `make benchmark tb` for the three pinned Terminal-Bench samples, or `make benchmark gaia` for GAIA validation tasks. `make benchmark` alone lists the suites. Both use Harbor and the real Vista session API; they are separate from `make test all` and can incur model and search-service charges.

See [benchmarks](./benchmarks.md) for setup, model credentials, execution commands, and result interpretation.
Recorded results and analyses are maintained separately for [Terminal-Bench](./benchmarks/tb.md) and [GAIA](./benchmarks/gaia.md).
The maintained adapters live in [`benchmarks/harbor/`](../benchmarks/harbor/) and [`benchmarks/gaia/`](../benchmarks/gaia/).

## Specialized model protocols

Run `GOWORK=off go test ./internal/generation ./internal/modelcatalog ./internal/server` for image, video, and decision contracts.
[Wire fixtures](../internal/generation/protocol_fixture_test.go) independently specify model IDs, paths, queries, credential headers, and entire request bodies. They reject wrong requests before returning a documented response, and check request order and counts for queued jobs. Add a fixture when adding a provider or a model with a different schema; update the negative cases for unsupported input modes and terminal failures. The [browser check](../web/e2e/generation-tools.spec.ts) verifies the saved connection, runtime submission, and original resource on an isolated Vista instance.

These checks never use live credentials. Catalog metadata and a passing protocol fixture do not establish current account entitlement, availability, or successful inference on a remote provider.

## Generated provider fixture

The [provider matrix fixture](../scripts/provider_matrix/testdata/catalog.csv) is deterministic catalog/routing data, not a real-provider report. Regeneration and evidence limits are in [providers](./providers.md#protocol-and-verification-boundaries).

When running tests through the foreground `shell` tool, set the test runner's diagnostic timeout below the shell timeout.
For example, use `GOWORK=off go test -timeout=120s ./internal/agent` with `timeoutSeconds: 180`; Go can print its timeout stack trace before shell process cleanup.
For a suite that may exceed the foreground timeout, use a managed background job and read its saved output rather than increasing or removing the shell's deadline.

Run `sh scripts/ci_linux_desktop.sh --target linux/amd64 --version dev` for the unpacked executable in an isolated KDE Wayland session (match the native architecture). Windows validation uses an Explorer tray. On macOS, the GitHub native jobs run `python3 scripts/ci_native.py --target darwin/arm64` (or the Intel target) in an Aqua session. The same unpacked executable must pass the CLI, service/Worker, port recovery and native desktop checks without CGO.

The macOS runner validates the bundle signature after unpacking and opens the app through Launch Services. Release validation checks the locally signed bundle as received; it does not re-sign it. For ad hoc signatures it uses `syspolicy_check` to verify that the bundle lacks distribution trust. When the native runner builds its own archive instead of consuming prepared inputs, a versioned run can use a configured Developer ID Application identity and notarization profile; it then validates the notarization ticket. The policy assessment is separate from clicking **Open Anyway** on a quarantined download; the native checks do not simulate that click, menu-bar interaction, or an actual new login.
