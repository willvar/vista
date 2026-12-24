import { readdirSync } from 'node:fs'

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Desktop runs every browser scenario. Additional viewports cover actual
// layout, pointer/touch, scrolling and responsive control behavior.
// Mixed contract/state suites opt in per scenario with @responsive rather
// than repeating every keyboard, value-rule and request assertion on phones.
const responsiveFiles = [
  'appearance', 'composer-sizing', 'drawer-swipe', 'images', 'layout',
  'main-outputs', 'modal-header', 'modal-motion', 'model-names', 'reduced-motion',
  'session-batch', 'session-bulk', 'session-reminders', 'settings-navigation',
  'sidebar-width', 'worker-status',
]
const responsiveTitles: Record<string, string> = {
  'agent-settings': 'full-screen instructions|General and Personalization remain usable|automatic titles toggle|desktop-only login startup',
  'compaction': 'short referenced summaries|an automatic summary appears|manual compaction preserves chat and draft|interrupted manual compaction',
  'execution-flow': 'complete saved replies open before held|execution messages appear|interleaved main and child|long chronological execution|new execution steps|expanded execution history|continuous history prepares|historical full text|earlier history shows a row-local loader|current action, timing|stopping a run|new runs clear|write_file diffs|truncated file and search|usage totals|multi-megabyte process logs|switching monitored processes|token usage uses',
  'iteration': 'configured defaults, pending controls|processing tier follows the selected model|response options entry stays available',
  'mcp-settings': 'MCP dialogs and long tools stay readable',
  'model-catalog': 'model catalog updates live|catalog conflicts identify',
  'onboarding': 'connect a provider and create the first session',
  'provider-setup': 'connect and edit use a second dialog|connect Z.ai with only a key',
  'question': 'question choices persist|question tabs switch',
  'resource-storage': 'originals survive compaction',
  'search-settings': 'search settings remain readable',
  'session-actions': 'executing sessions show progress|pointer menu dismissal|an open session menu|header titles save|sidebar rename|sidebar deletion',
  'session-manager': 'manager rows share|fixed manager controls',
  'skills-settings': 'file tree preserves separate drafts',
  'statistics': 'token comparisons change reference',
  'usage': 'message actions and usage retain',
}
export const responsiveGrep = new RegExp([
  '@responsive',
  '@mobile-only',
  ...responsiveFiles.map(name => `${escape(name + '.spec.ts')} `),
  ...Object.entries(responsiveTitles).map(([name, titles]) => `${escape(name + '.spec.ts')} .*?(?:${titles})`),
].join('|'))

const groups: Record<string, string[]> = {
  navigation: ['layer-navigation', 'settings-navigation', 'modal-header', 'modal-motion', 'mobile-back', 'drawer-swipe', 'images', 'follow-up'],
  conversation: ['service-drafts', 'resumable-uploads', 'generation-tools', 'background-process', 'compaction', 'composer-sizing', 'conversation-anchors', 'conversation-sync', 'detached', 'empty-reply', 'execution-flow', 'failure-analysis', 'follow-up', 'images', 'interjection', 'iteration', 'layout', 'main-outputs', 'message-html', 'message-html-interaction', 'message-math', 'message-revert', 'conversation-history-versions', 'model-diagnostics', 'model-retry', 'provider-output', 'question', 'quoted-reply', 'usage', 'worker-status'],
  sessions: ['background-process', 'workspaces', 'branch-workspace', 'management-pagination', 'session-actions', 'agent-session-tools', 'session-batch', 'session-bulk', 'session-close', 'session-flow', 'session-manager', 'session-sidebar', 'session-reminders', 'session-scope', 'state-sync'],
  models: ['generation-tools', 'codex-login', 'model-catalog', 'model-names', 'model-visibility', 'onboarding', 'provider-errors', 'provider-setup', 'selection-flow', 'selection-stats'],
  personalization: ['conversation-history-versions', 'agent-settings', 'reply-html-preference', 'long-term-instructions'],
  skills: ['skills-settings'],
  mcp: ['mobile-host-settings', 'mcp-settings'],
  search: ['search-settings'],
  network: ['mobile-host-settings', 'network-settings', 'provider-setup', 'codex-login', 'search-settings', 'mcp-settings', 'settings-navigation', 'state-sync', 'modal-header'],
  controls: ['controls', 'result-toast'],
  about: ['mobile-host-settings', 'about-advanced', 'settings-navigation', 'capacity-settings', 'environment-check', 'model-catalog', 'reset-settings', 'resource-destination', 'resource-storage', 'user-agent', 'ui-contracts', 'onboarding', 'execution-flow'],
  statistics: ['statistics'],
  replyUsage: ['usage', 'appearance'],
  operationProgress: ['environment-check', 'resource-storage', 'session-batch'],
  contextHeader: ['resource-storage', 'settings-navigation'],
  schedules: ['schedules', 'mobile-host-settings'],
  sidebar: ['schedules', 'workspaces', 'drawer-swipe', 'sidebar-width', 'settings-navigation'],
  desktopCaption: ['modal-header', 'appearance'],
  brand: ['state-sync', 'appearance', 'workspaces'],
  hostCapabilities: ['layer-navigation', 'mobile-host-settings'],
  reducedMotion: ['reduced-motion'],
}
const consumers: [RegExp, string[]][] = [
  [/^web\/src\/ui\/Pagination\.vue$/, ['controls', 'sessions']],
  [/^web\/src\/ListPagination\.vue$/, ['sessions']],
  [/^web\/src\/composables\/usePresentation\.ts$|^internal\/server\/(?:events|snapshot_cache|run_overview|run_events)\.go$/, ['models']],
  [/^internal\/server\/(?:run_overview|run_events)\.go$/, ['conversation']],
  [/^web\/src\/(?:composables\/useInteractionPreferences\.ts|pages\/SettingsPage\.vue)|^internal\/store\/model_selection(?:_reset)?\.go$/, ['models', 'conversation']],
  [/^web\/src\/(?:AppProvider\.vue|ui\/(?:ResultToaster\.vue|resultToast\.ts))$/, ['controls', 'personalization', 'models', 'skills', 'mcp', 'search', 'sessions', 'schedules', 'replyUsage']],
  [/^web\/src\/ui\/(?:CopyAction\.vue|clipboard\.ts)$/, ['controls', 'conversation', 'models', 'mcp']],
  [/^web\/src\/composables\/attachmentUploads\.ts$|^sdk\/src\/(?:uploads|messageBody)\.ts$|^internal\/(?:server|store)\/(?:uploads?|resource_transfers|message_text|long_message).*\.go$/, ['conversation', 'sidebar']],
  [/^web\/src\/ResourceStorage(?:Settings|Destination)\.vue$|^internal\/(?:server|store|resources)\/.*(?:capacity|reservation).*\.go$|^internal\/(?:resources\/(?:pool|quota)|server\/resource_storage_config).*\.go$/, ['about', 'conversation']],
  [/^web\/src\/(?:DesktopTitlebar\.vue|ui\/appearance\.ts)$/, ['desktopCaption']],
  [/^web\/src\/(?:MessageUsage\.vue|ui\/replyUsagePreferences\.ts|pages\/SettingsPage\.vue)$|^internal\/store\/reply_timing\.go$/, ['replyUsage']],
  [/^web\/(?:index\.html|src\/(?:VistaMark\.vue|VistaStartupMark\.vue|brand\/))/, ['brand', 'about']],
  [/^web\/src\/(?:pages\/ConversationPage\.vue|composables\/useWorkspace\.ts)$/, ['conversation', 'sessions', 'sidebar']],
  [/^internal\/(?:provider\/(?:reasoning_controls|session_reasoning|model_catalog(?:_update)?|openrouter_media_catalog|codex_models)\.go|modelcatalog\/(?:custom_model_metadata|codex_models)\.go)$/, ['models', 'about', 'conversation']],
  [/^web\/src\/(?:WorkspaceModal\.vue|ui\/(?:Modal\.vue|types\.ts|mobilePageMotion\.(?:css|ts)))$/, ['navigation', 'about', 'skills', 'network', 'models', 'sessions', 'schedules', 'mcp', 'operationProgress']],
  [/^web\/src\/composables\/routeLayers\.ts$|^web\/e2e\/controls\/LayerNavigation\.vue$/, ['navigation', 'about', 'models', 'skills', 'network', 'search', 'mcp', 'personalization']],
  [/^web\/src\/composables\/useDrawerSwipe\.ts$/, ['sidebar', 'navigation']],
  [/^web\/src\/(?:android-host-state\.ts|Message(?:File(?:Preview)?|Images)\.vue|File(?:Pdf|Text)Preview\.vue|composables\/(?:useMessage(?:Image|File)Route|useReplyImageNames)\.ts|ui\/(?:(?:filePreview|fileTextMarkup|imageDownload|markdown)\.ts|messageFile\.(?:ts|css)))$/, ['navigation', 'conversation']],
  [/^(?:internal\/server|web)\/html_reply\.go$/, ['conversation']],
  [/^web\/src\/ui\/markdownMath\.(?:ts|css)$/, ['conversation']],
  [/^web\/(?:index\.html|src\/(?:Message(?:HTML|InteractiveFrame|Markdown|QuoteSelection)\.vue|ui\/html(?:Reply(?:\.ts|\.css|Frame\.js|Selection\.js)|InteractiveFrame\.js)))$|^internal\/agent\/(?:context|run_scope)\.go$/, ['conversation']],
  [/^web\/src\/(?:composables\/use(?:StreamingHtml|LiveEntryMotion|PacedText)\.ts|ui\/(?:streamingMarkdown\.(?:ts|css)|conversationMotion\.css))$/, ['conversation', 'reducedMotion']],
  [/^internal\/(?:server\/resource_storage|store\/(?:images|resource_storage)|resources\/(?:backend|check_lock|migration|reclaim|object_recovery))\.go$/, ['about', 'conversation']],
  [/^internal\/(?:schedule\/|(?:server|store)\/schedules\.go$)|^web\/src\/(?:Schedule(?:Settings|ClockInput|DateTimeInput)\.vue|state\/scheduleTiming\.ts|pages\/(?:Schedules|Settings)Page\.vue)$/, ['schedules']],
  [/^web\/src\/state\/clientRuntime\.ts$/, ['about']],
  [/^web\/(?:index\.html|src\/(?:state\/hostCapabilities\.ts|pages\/SettingsPage\.vue))$|^internal\/server\/frontend\.go$/, ['hostCapabilities']],
  [/^web\/src\/(?:App|WorkspaceMenu|WorkspaceManager)\.vue$/, ['sidebar']],
  [/^web\/src\/(?:SessionSortMenu\.vue|composables\/useSidebarSessions\.ts)$|^sdk\/src\/sessionPages\.ts$/, ['sessions', 'sidebar']],
  [/^internal\/server\/(?:workspaces|workspace_delete)\.go$|^web\/src\/(?:Workspace(?:Menu|Manager)\.vue|client\/workspaceScope\.|ui\/workspaceIcons\.ts)/, ['sessions', 'models', 'about', 'navigation']],
  [/^web\/src\/client\/conversationLinks\./, ['sessions']],
  [/^internal\/store\/(?:branches|branch_history|branch_workspace)\.go$|^internal\/server\/revert\.go$|^web\/src\/state\/conversationBranches\.ts$/, ['conversation', 'sessions']],
  [/^internal\/namesort\//, ['sessions', 'models']],
  [/^internal\/(?:store|server)\/session_title\.go$|^web\/src\/composables\/usePresentation\.ts$/, ['conversation', 'sessions']],
  [/^internal\/(?:store|server)\/drafts\.go$|^web\/src\/composables\/serviceDrafts\./, ['conversation', 'about', 'sessions']],
  [/^web\/src\/ContextCompaction\.vue$/, ['contextHeader']],
  [/^internal\/(?:generation\/|provider\/output_catalog|modelcatalog\/(?:generation|inventory|custom_model_metadata)|resources\/generated\.go|server\/generation_(?:settings|roster)\.go)|^scripts\/onnx-decision\/|^web\/src\/(?:Generation|state\/(?:generationCards|comfyWorkflow))/, ['models', 'conversation']],
  [/^web\/src\/(?:App\.vue$|SessionActionDialog\.vue$)|^internal\/(?:server|store)\/(?:session|conversation)_actions\.go$|^internal\/agent\/tool_(?:session|history)\.go$/, ['sessions', 'conversation']],
  [/^web\/src\/(?:RunTrace\.vue|composables\/useConversation(?:Scroll)?\.ts)$/, ['conversation']],
  [/^sdk\/src\/(?:sse\.ts|conversationSync\.ts|state\/workspace\.ts)$/, ['sessions', 'conversation']],
  [/^web\/src\/compat-abort-signal\.ts$/, ['navigation', 'sessions', 'conversation', 'models', 'network', 'skills', 'about', 'statistics']],
  [/^sdk\/src\/state\/(?:conversation|events|inputQueue|mainOutputs)\.ts$/, ['conversation']],
  [/^web\/src\/(?:ui\/TabbedModal\.vue|state\/clientRuntime\.ts)$/, ['about']],
  [/^web\/src\/ui\/Tabs\.vue$/, ['controls', 'about', 'models', 'conversation']],
  [/^internal\/provider\/(?:reasoning_controls|session_reasoning)\.go$/, ['models', 'conversation']],
  [/^web\/src\/ConversationSender\.vue$/, ['navigation', 'conversation', 'sidebar']],
  [/^web\/src\/ui\/Sender\.vue$/, ['conversation', 'models', 'sessions']],
  [/^web\/src\/ui\/LoadingIcon\.vue$/, ['conversation', 'sessions']],
  [/^web\/src\/(?:ui\/ProgressBar|BatchOperationModal)\.vue$/, ['operationProgress']],
  [/^web\/src\/ui\/Collapsible\.vue$/, ['conversation', 'models', 'skills', 'mcp']],
  [/^internal\/(?:network|codexauth|copilotauth|useragent)\/|^internal\/server\/(?:network_config|provider_network)|^web\/src\/(?:Network|ProxySelection|client\/network|composables\/useNetwork)/, ['network', 'models', 'search', 'mcp', 'conversation']],
  [/^web\/src\/(?:pages\/ConversationPage|Conversation|Message|Run|Trace|FullTraceOutput|TimelineItem|Context|PendingInputs|QuestionForm|BackgroundProcesses|WorkerStatus)|^web\/src\/(?:client\/(?:queries|modelDiagnostics)|ui\/traceTypes|state\/(?:conversationTimeline|replyCopy|runTrace|quotedReply|jobs|failureAnalysis)|composables\/use(?:Conversation|Presentation|FullOutput|RunHistory|ScrollbarDrag))|^internal\/(?:agent|worker|workerproto|provider|modeltrace|tool)\//, ['conversation']],
  [/^web\/src\/schema\/(?:question|QuestionChoiceControl)|^internal\/question\//, ['conversation']],
  [/^web\/src\/composables\/useQuestionComposer/, ['conversation']],
  [/^web\/src\/state\/cacheUsage/, ['conversation']],
  [/^web\/src\/(?:pages\/SessionManager|Session|InlineSessionTitle)|^web\/src\/composables\/useSessions/, ['sessions']],
  [/^internal\/store\/(?:message_search|session_page)|^internal\/agent\/tool_message_search/, ['sessions', 'conversation']],
  [/^internal\/store\/(?:main_outputs|model_output|run_overview|agent_tasks)/, ['conversation']],
  [/^internal\/store\/(?:restart|runtime_events|jobs|output_links|checklist)|^internal\/server\/(?:runtime_events|worker_lifecycle|memory_settings|execution)/, ['conversation', 'sessions', 'about']],
  [/^internal\/store\/compaction|^internal\/server\/(?:compaction|worker_results_context)/, ['conversation']],
  [/^internal\/store\/(?:branch_history|history_versions|branches)\.go$|^internal\/server\/revert\.go$|^web\/src\/ConversationHistoryVersions\.vue$/, ['conversation', 'sessions']],
  [/^internal\/store\/(?:display_messages|message_results|conversation_snapshot|conversation_opening|conversation_anchors|records)|^internal\/server\/(?:events|compaction_messages|message_results|snapshot_cache)/, ['conversation', 'sessions', 'statistics']],
  [/^internal\/provider\/(?:prompt_cache|cache_|bedrock_cache|codex_routing|request_state|catalog(?:_credentials|_resolve)?\.go$)|^internal\/modelcatalog\/|^internal\/server\/(?:model_settings|custom_models|local_models|copilot_models|codex_models|model_directory|model_selection|model_credentials|provider_settings|provider_network|provider_removal|processing_tiers|connection_statistics)/, ['models', 'conversation']],
  [/^web\/src\/(?:Provider|Model|DefaultModel|Reasoning|ConversationResponseOptions|ConnectionUsage)|^web\/src\/(?:state\/model|composables\/useProvider)|^internal\/(?:model|models|selection)\//, ['models', 'conversation']],
  [/^web\/src\/(?:AgentSettings|Delegation|BranchingSettings)|^internal\/(?:agentconfig)\//, ['personalization', 'conversation']],
  [/^web\/src\/(?:pages\/SettingsPage\.vue|composables\/useProviderSettings\.ts)$|^internal\/server\/agent_settings\.go$/, ['personalization']],
  [/^web\/src\/(?:Skill)|^internal\/skill/, ['skills', 'conversation']],
  [/^web\/src\/MCP|^internal\/mcp/, ['mcp', 'conversation']],
  [/^web\/src\/(?:Search|WebPreview)|^internal\/web(?:search|fetch)/, ['search', 'conversation']],
  [/^internal\/server\/(?:model_catalog(?:_updates)?)\.go$|^web\/src\/(?:About|ModelCatalog|Capacity|EnvironmentCheck|ResourceStorage|UserAgent|Reset|Restart)|^internal\/(?:capacity|useragent|buildinfo|server\/environment_check)/, ['about']],
  [/^internal\/(?:debugconfig\/|server\/model_diagnostics\.go$)|^web\/src\/composables\/useDebugSettings\.ts$/, ['about', 'conversation']],
  [/^web\/src\/(?:Statistics|Usage)|^internal\/(?:activity|usage)/, ['statistics']],
]

export function documentationPath(path: string) {
  return /^README(?:\.zh-CN)?\.md$|^docs\/.+\.(?:md|png)$/.test(path)
}

export const nativeTargets = ['linux/amd64', 'linux/arm64', 'windows/amd64', 'windows/arm64', 'darwin/amd64', 'darwin/arm64']

export function validationScope(paths: readonly string[] | undefined, available: readonly string[]) {
  const docsOnly = paths !== undefined && paths.every(documentationPath)
  const highRisk = paths === undefined || paths.some(path => /^(?:\.github\/|codemagic\.yaml$|scripts\/(?:ci_|package_release|mobile_package|prepared_inputs)|Makefile$|AGENTS\.md$|\.gitattributes$|desktop\/build\.py$|web\/(?:playwright\.config\.ts|scripts\/(?:test-scope|test-local|e2e-coverage)))|(?:^|\/)(?:go\.(?:mod|sum)|package(?:-lock)?\.json)$/.test(path))
  const browser = highRisk ? { full: true, files: [] } : browserScope(paths!, available)
  const nativePaths = paths?.filter(path => /^(?:desktop\/|internal\/(?:launch|platform|instance|appdirs)\/)/.test(path)) ?? []
  const native = nativeTargets.filter(target => highRisk || nativePaths.some(path => {
    const os = path.match(/_(linux|windows|darwin)(?:_(amd64|arm64))?(?:_test)?\.go$/)
    return !os || (os[2] ? target === `${os[1]}/${os[2]}` : target.startsWith(`${os[1]}/`))
  }))
  const mobile = !docsOnly && (highRisk || paths!.some(path => /^(?:ios\/|android\/|(?:web|sdk)\/src\/|internal\/(?:agent|appdirs|instance|launch|platform|server|sqliteconn|store|worker)\/)/.test(path)))
  return { docsOnly, deep: highRisk || browser.full, browser, native, mobile }
}

// These files orchestrate verification and publication, but are not inputs to
// the running application. Keep smoke; CI separately checks these contracts.
const releaseInfrastructure = new Set([
  '.github/release-signers', '.github/workflows/validate.yml', 'codemagic.yaml', 'scripts/ci_release.py', 'scripts/ci_providers.py',
  'web/scripts/e2e-coverage.ts', 'scripts/mobile_package.py', 'scripts/ci_mobile.py', 'scripts/prepared_inputs.py',
])

export function browserScope(paths: readonly string[], available: readonly string[]) {
  const selected = new Set<string>()
  const frontendSourceChanged = paths.some(path => /^(?:web|sdk)\/src\//.test(path) && !/\.(?:test|spec)\.ts$/.test(path))
  for (const path of paths) {
    if (releaseInfrastructure.has(path)) continue
    if (documentationPath(path) || path === 'AGENTS.md' || /^(?:LICENSE|licenses\/)/.test(path)) continue
    if (frontendSourceChanged && /^internal\/server\/assets\//.test(path)) continue
    if (/^web\/e2e\/[^/]+\.spec\.ts$/.test(path)) { selected.add(path.slice('web/e2e/'.length)); continue }
    if (/\.(?:test|spec)\.ts$|_test\.(?:go|py)$/.test(path)) continue
    const matches = consumers.filter(([pattern]) => pattern.test(path))
    if (!matches.length) return { full: true, files: [...available].sort() }
    for (const [, names] of matches) for (const group of names) for (const name of groups[group]!) selected.add(name + '.spec.ts')
  }
  return { full: false, files: [...selected].filter(file => available.includes(file)).sort() }
}

export function browserSelection(files: readonly string[], full = false) {
  return full ? undefined : ['@smoke', ...files.map(escape)].join('|')
}

export function localBrowserArgumentsValid(args: readonly string[]) {
  return args.every(arg => /^(?:--list|--headed|--(?:max-failures|workers|timeout)=\d+|--reporter=\S+)$/.test(arg))
}

export function browserSpecs(directory: string) {
  return readdirSync(directory).filter(file => file.endsWith('.spec.ts')).sort()
}
