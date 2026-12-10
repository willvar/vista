# Verification entry points

[简体中文](./testing.zh-CN.md)

The [Makefile](../Makefile) groups checks by behavior. The sections below describe their entry points, dependencies, and environments.

## Make targets

Run from the repository root with Go 1.26+, Node.js with native TypeScript support, npm, and Make. The race target also needs a supported C compiler/toolchain. Direct Go commands use `GOWORK=off`.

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
| `e2e` | Every Playwright scenario on desktop; responsive, touch and scrolling checks on mobile portrait/landscape |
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

## GitHub builds and releases

[`validate.yml`](../.github/workflows/validate.yml) gives Go/frontend and browser smoke feedback on `main` pushes.
PRs additionally verify affected browser scenarios and native targets against the tested merge result.
Missing diffs select conservative checks; confirmed documentation changes skip product jobs.
`Merge gate` requires the selected jobs; `Fast CI` alone is not merge or release evidence.
Declare viewport applicability using `@mobile-only` and `@desktop-only` before test selection; skipped, absent, or retried required cases are not passes.

A push to `build/windows/vMAJOR.MINOR.PATCH` runs the same Windows x86-64 native checks without requesting a release candidate. Use `build/ios/vMAJOR.MINOR.PATCH` for the iOS device package and simulator checks. Neither branch publishes a release.

A candidate tests an exact SHA and version without publishing. It requires Go, frontend, race, four browser shards, five desktop archives (Linux x86-64 and ARM64, Windows x86-64, and macOS Intel and Apple Silicon), the two separate Android signing inputs and the unprovisioned iOS device IPA. The mobile jobs use the frontend artifact from the same commit and run. The unsigned device IPA is available for sideload testing as soon as it is built. Its workflow must still pass the simulator checks, and physical-device acceptance remains separate.
On a release dispatch the macOS arm64 runner also builds the iPhoneOS package and runs the iOS Simulator checks; it does not request a second Apple Silicon runner. Standalone iOS preview runs use the same steps.
Browser shards use the executable unpacked from the Linux amd64 candidate; they do not rebuild it.
Linux service checks run before desktop setup; a real desktop is still required for tray and window checks.
After a verified preflight failure, rerun the unfinished jobs, not the entire matrix; a product assertion failure requires a fix.

To use an external Linux amd64 builder, install the workflow's pinned Go and Node versions, JDK 21+, Android platform 36, Build Tools 37.0.0 and NDK 28.2.13676358 in its isolated environment. From a clean checkout run:

```sh
python3 -B scripts/prepared_inputs.py build --version "$version" --source "$(git rev-parse HEAD)" --archive /path/outside/checkout/inputs.zip
```

Stage the ZIP in an approved private download location. Set `VISTA_BUILD_INPUTS_URL` as a repository secret to a short-lived, read-only direct HTTPS URL and pass `-f prepared_sha256=<printed manifest SHA-256>` on the dispatch below. Do not pass the URL or a signing identity as a dispatch input. Native runners unpack the Linux and Windows archives and run their regular tests, browser jobs exercise the same Linux amd64 executable, and Android validates the two unsigned APKs. Intake checks the external frontend against the workflow's independent build; certification compares every file hash with the pinned manifest. A selected external build never falls back to compiling a replacement. Apple builds, local Android signing and device acceptance are unchanged. A transfer ZIP is not a certified release.

Dispatch and save `candidate-bundle` after its workflow passes:

```sh
source=$(git rev-parse HEAD)
version=vMAJOR.MINOR.PATCH
gh workflow run validate.yml --ref <branch> -f source="$source" -f release_version="$version"
bundle=.vista/ci/release-$version
gh run download <candidate-run-id> -n candidate-bundle -D "$bundle"
python3 scripts/ci_release.py --verify-inputs --source "$source" --version "$version" --output "$bundle"
python3 scripts/ci_release.py --sign-mobile "$identity" --source "$source" --version "$version" --output "$bundle"
python3 scripts/ci_release.py --accept-mobile "$device_evidence" --source "$source" --version "$version" --output "$bundle"
python3 scripts/ci_release.py --verify-bundle --source "$source" --version "$version" --output "$bundle"
```

`--sign-mobile` requires local Android Build Tools 37.0.0, a JDK with ML-DSA support, and a protected identity directory with the release keystore, public fingerprints and both signing lineages. Supply the passphrase at the prompt or through private stdin, never a command-line argument. It checks the independent Actions manifest and the signed source before signing the validated APK inputs. No production keys go to CI. The custodian must confirm that the keystore, lineages, and separate passphrase are recoverable offline before publishing.

`--accept-mobile` takes JSON with `source`, `version`, `run` (string), `offlineRecoveryConfirmed` (boolean), and `targets`. Each target has `sha256` of the file distributed to testers (the original self-sign IPA, not the user-resigned bytes), `environment`, and the completed `passed` check names defined in `DEVICE_CHECKS` in `scripts/ci_mobile.py`. Record only checks actually performed, without private device identifiers. The ARM64 APK and IPA require physical devices; the amd64 APK requires Android 11 and 17 emulator checks. The signed release notes must include: `The iOS IPA requires your own signing identity.` A CI input bundle cannot be published directly.

Add `Vista-Candidate-SHA256: <printed-digest>` as the final paragraph in the signed annotated tag, then push the tag and publish the saved bundle:

```sh
python3 scripts/ci_release.py --publish willvar/vista --source "$source" --version "$version" --output "$bundle"
```

Publication verifies the tag, source, lineage and hashes without building, testing or contacting Actions.
It only publishes a draft after verifying all nine assets; retrying resumes the same draft and never overwrites an asset.

## Target-platform application checks

Build the application for the target OS, then run its application test there:

```sh
VISTA_TEST_BINARY=/absolute/path/to/vista GOWORK=off go test ./internal/launch -run '^TestNative(Application|ResetPort|WindowsDesktopLauncher)$' -count=1
```

On Windows, set the equivalent environment variables in PowerShell and use the `.exe` path. A cross-compiled `go test -c` executable can run without installing Go on that machine. The tests use temporary configuration and a simulated model, exercising real application Workers, shell/background work, cancellation, startup/shutdown, reset, and crash recovery. The Windows desktop-launch test uses a private Explorer-named parent and browser command to check startup, reopening, and the native startup-error dialog without opening the user's browser. Platform-specific tests also cover process ownership and cleanup.

On Windows, `ci_native.py` tests the two unpacked products separately. `desktop/build.py --test --output <file>` builds the native tray test. In an interactive Explorer session, invoke it with `VISTA_TEST_DESKTOP` pointing to the standalone desktop executable. The test exercises a single registered icon, closing and reopening the same window, native status, restart, and stop.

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

The macOS runner validates the bundle signature after unpacking and opens the app through Launch Services. Without release credentials it signs ad hoc and uses `syspolicy_check` to verify that the bundle is missing distribution trust. With both a preconfigured Developer ID Application identity and a notarization profile, a versioned run verifies the notarization ticket instead. The policy assessment is separate from clicking **Open Anyway** on a quarantined download; the native checks do not simulate that click, menu-bar interaction, or an actual new login.
