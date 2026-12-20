import assert from 'node:assert/strict'
import test from 'node:test'
import { browserScope, browserSelection, localBrowserArgumentsValid, responsiveGrep, validationScope, nativeTargets } from './e2e-coverage.ts'
test('storage maintenance covers destination transitions and explicit cleanup', () => {
  const wanted = ['resource-destination.spec.ts', 'resource-storage.spec.ts']
  for (const source of ['internal/resources/reclaim.go', 'internal/resources/backend.go', 'internal/store/resource_storage.go']) {
    assert.deepEqual(browserScope([source], [...wanted, 'statistics.spec.ts']), { full: false, files: wanted })
  }
})

test('capacity and transfer consumers cover cross-tab upload recovery', () => {
  const upload = 'resumable-uploads.spec.ts'
  for (const path of ['internal/resources/quota.go', 'internal/resources/pool_io.go', 'internal/server/resource_storage_config.go', 'internal/server/resource_transfers.go', 'sdk/src/uploads.ts', 'web/src/ResourceStorageSettings.vue', 'web/src/ResourceStorageDestination.vue', 'web/src/composables/serviceDrafts.ts', 'web/src/composables/attachmentUploads.ts']) {
    assert.deepEqual(browserScope([path], [upload, 'statistics.spec.ts']), { full: false, files: [upload] })
  }
})


const files = ['compaction.spec.ts', 'conversation-sync.spec.ts', 'execution-flow.spec.ts', 'session-flow.spec.ts', 'session-manager.spec.ts', 'statistics.spec.ts', 'usage.spec.ts']
test('local coverage includes consumers, staged/new specs and core smoke', () => {
  const scope = browserScope(['sdk/src/state/conversation.ts', 'web/e2e/session-flow.spec.ts'], files)
  assert.equal(scope.full, false)
  assert.deepEqual(scope.files, ['compaction.spec.ts', 'conversation-sync.spec.ts', 'execution-flow.spec.ts', 'session-flow.spec.ts', 'usage.spec.ts'])
  for (const path of ['internal/store/compaction.go', 'internal/server/worker_results_context.go']) {
    assert.deepEqual(browserScope([path], files).files, ['compaction.spec.ts', 'conversation-sync.spec.ts', 'execution-flow.spec.ts', 'usage.spec.ts'])
  }
  for (const path of ['web/src/ConversationSender.vue', 'web/src/ConversationExecution.vue', 'web/src/ConversationAnchorRail.vue', 'web/src/pages/ConversationPage.vue', 'web/src/state/cacheUsage.ts', 'sdk/src/state/inputQueue.ts']) {
    assert.deepEqual(browserScope([path], ['layout.spec.ts']).files, ['layout.spec.ts'])
  }
  for (const path of ['web/src/composables/useStreamingHtml.ts', 'web/src/composables/useLiveEntryMotion.ts', 'web/src/composables/usePacedText.ts', 'web/src/ui/streamingMarkdown.ts', 'web/src/ui/streamingMarkdown.css', 'web/src/ui/conversationMotion.css']) {
    assert.deepEqual(browserScope([path], ['execution-flow.spec.ts', 'reduced-motion.spec.ts', 'statistics.spec.ts']), {
      full: false, files: ['execution-flow.spec.ts', 'reduced-motion.spec.ts'],
    })
  }
  for (const path of ['internal/server/custom_models.go', 'internal/server/local_models.go', 'internal/server/model_directory.go']) {
    assert.deepEqual(browserScope([path], ['provider-setup.spec.ts', 'selection-flow.spec.ts', 'provider-output.spec.ts', 'statistics.spec.ts']), {
      full: false, files: ['provider-output.spec.ts', 'provider-setup.spec.ts', 'selection-flow.spec.ts'],
    })
  }
  const selection = new RegExp(browserSelection(scope.files)!)
  assert.ok(selection.test('desktop onboarding.spec.ts connect @smoke'))
  assert.ok(selection.test('desktop compaction.spec.ts scoped summary usage'))
  assert.equal(selection.test('desktop statistics.spec.ts unrelated totals'), false)
})
test('the entry document and brand marks select startup and cross-workspace activity checks', () => {
  const art = ['appearance.spec.ts', 'state-sync.spec.ts', 'workspaces.spec.ts']
  const host = ['layer-navigation.spec.ts']
  for (const path of ['web/src/VistaMark.vue', 'web/src/VistaStartupMark.vue']) {
    assert.deepEqual(browserScope([path], [...art, ...host]), { full: false, files: art })
  }
  assert.deepEqual(browserScope(['web/index.html'], [...art, ...host]), { full: false, files: [...art, ...host].sort() })
})

test('shared name ordering covers both session lists and connected providers', () => {
  const available = ['provider-setup.spec.ts', 'session-manager.spec.ts', 'session-sidebar.spec.ts', 'statistics.spec.ts']
  assert.deepEqual(browserScope(['internal/namesort/key.go'], available), { full: false, files: available.slice(0, 3) })
})
test('shared or unknown source changes conservatively select the whole browser suite', () => {
  for (const path of ['web/src/main.ts', 'web/src/ui/Select.vue', 'web/src/style.css', 'internal/server/routes.go', 'Makefile', 'web/playwright.config.ts', 'web/e2e/fixtures.ts']) {
    assert.deepEqual(browserScope([path], files), { full: true, files: [...files].sort() }, path)
  }
  assert.equal(browserSelection(files, true), undefined)
})
test('tabbed dialogs keep their first consumer and existing tabs retain diagnostic consumers', () => {
  const available = ['about-advanced.spec.ts', 'capacity-settings.spec.ts', 'controls.spec.ts', 'model-diagnostics.spec.ts', 'selection-stats.spec.ts', 'statistics.spec.ts']
  assert.deepEqual(browserScope(['web/src/ui/TabbedModal.vue'], available), { full: false, files: available.slice(0, 2) })
  assert.deepEqual(browserScope(['web/src/ui/Tabs.vue'], available), { full: false, files: available.slice(0, 5) })
})
test('network and authorization adapters retain their application consumers', () => {
  const available = ['codex-login.spec.ts', 'provider-setup.spec.ts', 'search-settings.spec.ts', 'mcp-settings.spec.ts', 'provider-output.spec.ts', 'modal-header.spec.ts', 'statistics.spec.ts']
  for (const path of ['internal/network/client.go', 'internal/codexauth/auth.go', 'internal/copilotauth/auth.go', 'internal/useragent/useragent.go']) {
    assert.deepEqual(browserScope([path], available), { full: false, files: available.filter(file => file !== 'statistics.spec.ts').sort() }, path)
  }
})

test('restart scheduling retains conversation and service-control consumers', () => {
  const available = ['execution-flow.spec.ts', 'session-flow.spec.ts', 'reset-settings.spec.ts', 'statistics.spec.ts']
  for (const path of ['internal/store/restart.go', 'internal/store/runtime_events.go', 'internal/server/runtime_events.go', 'internal/server/worker_lifecycle.go']) {
    assert.deepEqual(browserScope([path], available), { full: false, files: available.slice(0, 3).sort() }, path)
  }
})
test('documentation and unit-only changes keep smoke without inventing affected browser tests', () => {
  const scope = browserScope(['AGENTS.md', 'docs/testing.md', 'internal/store/display_messages_test.go', 'sdk/test/conversation.test.ts'], files)
  assert.deepEqual(scope, { full: false, files: [] })
  assert.equal(browserSelection(scope.files), '@smoke')
})
test('release infrastructure retains smoke and does not hide application changes', () => {
  const release = ['.github/release-signers', '.github/workflows/validate.yml', 'codemagic.yaml', 'scripts/ci_providers.py', 'scripts/ci_release.py', 'web/scripts/e2e-coverage.ts']
  assert.deepEqual(browserScope(release, files), { full: false, files: [] })
  assert.equal(browserSelection(browserScope(release, files).files), '@smoke')
  assert.equal(browserScope([...release, 'Makefile'], files).full, true)
})
test('regenerated frontend bundles follow source coverage and remain conservative without source', () => {
  const assets = ['internal/server/assets/index.html', 'internal/server/assets/assets/index-abcdef.js', 'internal/server/assets/assets/SettingsPage-ghijkl.css']
  const source = ['sdk/src/state/conversation.ts']
  assert.deepEqual(browserScope([...source, ...assets], files), browserScope(source, files))
  assert.equal(browserScope(['sdk/src/vista.ts', ...assets], files).full, true)
  assert.equal(browserScope(['sdk/src/workspaceSync.ts'], files).full, true)
  assert.equal(browserScope(assets, files).full, true)
  assert.equal(browserScope([...assets, 'sdk/test/conversation.test.ts'], files).full, true)
})
test('responsive coverage retains touch/layout checks while business recovery runs once on desktop', () => {
  for (const title of ['mobile-portrait layout.spec.ts composer fits', 'mobile-landscape execution-flow.spec.ts new runs clear the composer checklist', 'mobile-portrait i18n.spec.ts UI language de translated settings @responsive']) assert.ok(responsiveGrep.test(title), title)
  for (const title of ['mobile-portrait state-sync.spec.ts workspace initializes once', 'mobile-landscape model-retry.spec.ts stopping during the wait', 'mobile-portrait i18n.spec.ts browser detection, searchable override']) assert.equal(responsiveGrep.test(title), false, title)
})

test('mixed suites repeat explicitly tagged layout and touch cases without dropping their desktop contracts', () => {
  for (const [file, responsive, contract] of [
    ['controls', 'touch slider follows a finger and releases its drag state', 'number fields keep integer precision, bounds, empty drafts and fractional budgets'],
    ['ui-contracts', 'composer retains its text padding and borderless model search states', 'ordinary selects reject typing without filtering and still support keyboard selection'],
    ['quoted-reply', 'long selections remain complete while the quote preview keeps the composer reachable', 'a quote sent during execution reaches the next model request intact'],
    ['generation-tools', 'chooses classified media and decision models by name from saved connections', 'discovers a running ONNX model only in classifications and reuses its local connection'],
    ['background-process', 'real process survives foreground completion, persists metadata and logs, and stops from the monitor', 'explicit background timeout beyond 24 hours reaches the model and process monitor'],
  ]) {
    const spec = `${file}.spec.ts`
    const scope = browserScope([`web/e2e/${spec}`], [spec])
    assert.deepEqual(scope, { full: false, files: [spec] })
    const desktopSelection = new RegExp(browserSelection(scope.files)!)
    assert.ok(desktopSelection.test(`desktop ${spec} ${contract}`), spec)
    for (const project of ['mobile-portrait', 'mobile-landscape']) {
      assert.ok(responsiveGrep.test(`${project} ${spec} ${responsive} @responsive`), spec)
      assert.equal(responsiveGrep.test(`${project} ${spec} ${contract}`), false, spec)
    }
  }
})

test('local runner accepts execution options but cannot filter out required coverage', () => {
  assert.ok(localBrowserArgumentsValid(['--list', '--workers=2', '--max-failures=1', '--timeout=60000', '--reporter=json']))
  for (const argument of ['--grep=@smoke', '-g', '--project=desktop', '--shard=1/2', '--last-failed', '--only-changed', '--config=other.ts', 'compaction.spec.ts']) {
    assert.equal(localBrowserArgumentsValid([argument]), false, argument)
  }
})


test('only known reading material bypasses product checks', () => {
  assert.equal(validationScope(['README.md', 'docs/diagrams/overview.png'], files).docsOnly, true)
  assert.equal(validationScope(['docs/testing.md', 'internal/agent/run.go'], files).docsOnly, false)
  assert.equal(validationScope(['internal/tools/systemskills/vista-guide/SKILL.md'], files).docsOnly, false)
  assert.equal(validationScope(['AGENTS.md'], files).deep, true)
  assert.equal(validationScope(['docs/data.go'], files).docsOnly, false)
})

test('mobile hosts and their shared application inputs retain native preview checks', () => {
  for (const path of ['ios/native/main.m', 'android/host/main_android.go', 'web/src/App.vue', 'sdk/src/sse.ts', 'internal/server/app_listener.go']) {
    assert.equal(validationScope([path], files).mobile, true, path)
  }
  assert.equal(validationScope(undefined, files).mobile, true)
  assert.equal(validationScope(['docs/ios.md'], files).mobile, false)
  assert.equal(validationScope(['desktop/service_tray.go'], files).mobile, false)
})

test('high-risk, native and unknown differences keep conservative coverage', () => {
  assert.equal(validationScope(['web/package-lock.json'], files).deep, true)
  assert.equal(validationScope(['.github/workflows/validate.yml'], files).deep, true)
  assert.equal(validationScope(['scripts/mobile_package.py'], files).mobile, true)
  assert.deepEqual(validationScope(['scripts/prepared_inputs.py'], files).native, nativeTargets)
  assert.deepEqual(validationScope(['.gitattributes'], files).native, nativeTargets)
  assert.deepEqual(validationScope(['desktop/service_tray.go'], files).native, nativeTargets)
  assert.deepEqual(validationScope(['internal/platform/ownership_windows.go'], files).native, ['windows/amd64', 'windows/arm64'])
  assert.deepEqual(validationScope(['internal/platform/ownership_windows_arm64.go'], files).native, ['windows/arm64'])
  assert.deepEqual(validationScope(['web/src/style.css'], files).native, [])
  assert.equal(validationScope(undefined, files).docsOnly, false)
  assert.equal(validationScope(undefined, files).deep, true)
  assert.equal(validationScope(['internal/agent/run.go'], files).deep, false)
  assert.ok(validationScope(['internal/agent/run.go'], files).browser.files.includes('execution-flow.spec.ts'))
})

test('compact pagination and historical labels select the affected consumers', () => {
  const specs = ['controls.spec.ts', 'management-pagination.spec.ts', 'session-manager.spec.ts', 'model-names.spec.ts']
  assert.deepEqual(browserScope(['web/src/ui/Pagination.vue'], specs), { full: false, files: specs.slice(0, 3) })
  assert.deepEqual(browserScope(['web/src/ListPagination.vue'], specs), { full: false, files: specs.slice(1, 3) })
  for (const path of ['internal/server/events.go', 'internal/server/run_overview.go', 'web/src/composables/usePresentation.ts']) {
    assert.ok(browserScope([path], specs).files.includes('model-names.spec.ts'))
  }
})
