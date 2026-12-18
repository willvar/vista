# Model connections, catalogs, and routing

[简体中文](./providers.zh-CN.md)

## Connections and discovery

The WebUI connection list comes from [provider setups](../internal/modelcatalog/provider_setup.go). Explicit setups cover platform-specific integrations, local services, and curated aliases; additional single-API-key providers with fixed HTTPS routes in [catalog_providers.csv](../internal/provider/catalog_providers.csv) and text models in models.dev are derived automatically using their published models.dev display names and listed together in alphabetical order with search. Built-in entries require an implemented route, not a current model. Most connections can be saved and edited without a model ID, including while their inventory is empty or unreachable. Custom, Zen, Copilot, and local connections discover models from their own service. Explicit model IDs and required deployment mappings remain supported. A catalog entry does not establish account entitlement.

Connections have independent IDs. Credentials, discovery, editing, defaults, and disconnection are connection-scoped, even when URLs or model IDs match. Read APIs report credential presence rather than secret values.

Successful `POST` / `PUT /api/provider-config` responses return the same credential-redacted settings snapshot and `settingsRevision` as `GET /api/model-config`.
The editor accepts that snapshot before closing; older responses cannot replace newer settings received through synchronization.

In **Settings → Service connections**, use the switch to turn off a saved connection, or remove the connection altogether.
Both actions clear its specialized model bindings and return conversations using it to **Follow default**. Re-enabling the connection restores the candidates, not those choices.
If the default conversation model is affected, Vista selects the first remaining selectable conversation model in catalog order. If none remains, Vista clears the default and prompts you to set up a usable model before starting a new conversation. Disabled or unusable connections stay visible in settings.
The confirmation shows the affected purposes and replacement before applying the change. Conversation history, usage statistics and active runs are not cleared. Turning the switch off keeps the connection and its credentials; removing it deletes that saved configuration.
Environment-only connections are managed outside this switch. Scheduled tasks with explicit model choices keep those choices and require attention if the model is unavailable.
`GET /api/provider-config/impact?key=…` previews the affected purposes and whether the default model will be replaced or cleared, without changing settings.
Send `revision` and the expected outcomes `expectedReplacement` (the replacement key or an empty string) and `expectedClearsDefault` (the preview’s `clearsDefault`) with `PATCH /api/provider-config` (`key`, `disabled`) or `DELETE /api/provider-config` (`key`) to reject a stale confirmation.
On success, the availability patch returns the redacted settings snapshot; deletion returns HTTP 204 and publishes the committed state.

A custom connection selects one conversation API format for all its models:

| Format | Implementation |
| --- | --- |
| OpenAI Chat Completions | [openai_chat.go](../internal/provider/openai_chat.go) |
| OpenAI Responses | [openai_responses.go](../internal/provider/openai_responses.go) |
| Anthropic Messages | [anthropic.go](../internal/provider/anthropic.go) |
| Google Gemini generateContent | [gemini.go](../internal/provider/gemini.go) |
| Cohere Chat v2 | [cohere.go](../internal/provider/cohere.go) |

Authentication is independent: Bearer, `x-api-key`, `x-goog-api-key`, or none. Changing format does not change authentication. Custom headers override matching defaults and apply to discovery, conversation, title, and compaction requests. Arbitrary custom headers are currently available for custom connections only. An unchanged destination preserves stored secret header values when the edit leaves them blank; removing a field removes that header.

Metadata supplements names, capabilities, limits, and reasoning settings; it does not override a custom connection's explicit format. Failures do not probe or switch protocols. Manual model IDs are a fallback shown after failed or empty custom discovery, with the specific discovery error retained.

The conversation model picker hides unrecognized models by default.
Enable **Show unrecognized conversation models** next to that picker in Model connections to include them. This setting does not change specialized model choices.
An exact catalog match, explicit input capabilities, or validated capabilities/limits from discovery counts as recognized; a display name alone does not.
Text-only and non-reasoning models can be recognized.
This classification describes the metadata available to Vista, not whether a model has particular capabilities; recognition does not imply complete metadata.
Hidden choices are not selectable. An existing hidden or disconnected choice requires explicit reselection.
Changing visibility does not interrupt an execution already in progress; subsequent executions apply the current setting.
Filtering does not remove models from connection inventories or conversation history and is not a provider-compatibility check.

Custom `/models` discovery reads optional metadata using these supported field shapes:

| Metadata | Fields, in precedence order |
| --- | --- |
| Display name | `display_name`, `displayName`, `name` |
| Context limit | `max_model_len`, `context_length`, `contextWindow`, `top_provider.context_length`; otherwise the sum of valid input and output limits |
| Input limit | `limits.max_input_tokens`, `limits.input`, `inputTokenLimit` |
| Output limit | `limits.max_output_tokens`, `limits.output`, `max_output_tokens`, `max_completion_tokens`, `top_provider.max_completion_tokens`, `max_tokens`, `outputTokenLimit` |
| Tools | Boolean `supports_tools` / `supports_tool_calls`, `capabilities.tools` / `capabilities.tool_calls`, or the corresponding `metadata` booleans; otherwise membership of `tools` / `tool_choice` in `supported_parameters` |
| Modalities | `input_modalities` / `output_modalities` (also camel case), `architecture.input_modalities` / `architecture.output_modalities`, `modalities.input` / `modalities.output`; `supports_vision` or `capabilities.vision` supplies text/image input when no list is declared |
| Reasoning | Boolean `reasoning`, `reasoning.supported`, or `thinking`, plus `supported_reasoning_levels` or `reasoning.effort` arrays, at the top level, under `metadata`, or under `capabilities` |

Valid live declarations override reference metadata for the same model; missing or malformed fields retain the catalog fallback.
Explicit false values and empty reasoning-level arrays suppress catalog reasoning controls, while `reasoning: true` without levels keeps any catalog controls.
Reasoning levels are limited to Vista's supported effort values and the selected transport's encodable controls; capability flags alone never invent a reasoning ladder.
Positive integer limits are bounded before use, and each optional field and model is decoded independently.
Explicit input or output modality lists without text exclude a model from the conversation inventory.
Explicit user restrictions can further narrow context, tools, and input modalities.
These derived values feed the composer and Worker request configuration; they remain in memory and are not written into connection settings.
Discovery cannot replace API formats, endpoints, authentication, or request headers.

Discovery schedules are implemented separately: custom/Zen every minute, Copilot every five minutes, local services every 30 seconds. Temporary discovery errors retain the latest successful inventory. Editing a connection invalidates obsolete discovery responses. See [custom](../internal/server/custom_models.go), [Copilot](../internal/server/copilot_models.go), and [local](../internal/server/local_models.go) discovery.

Directory caches use a [metadata-only model type](../internal/modelcatalog/inventory.go): IDs, names, advertised per-model protocols, capabilities, and token limits. Runtime models combine those facts with current connection addresses, credentials, proxy selections and user options. Proxy, routing and prompt-cache option edits apply to new runs using the retained inventory, without waiting for a successful refresh. Changing service/account access invalidates that inventory; responses started before a connection access or request-settings edit remain obsolete. Saved per-model restrictions stay with their anchor and do not restrict newly discovered siblings. Existing runs retain their acquired network snapshots.

Cache capabilities are selected independently of transport routing. See [prompt caching](./prompt-caching.md) for the multi-provider policy and configuration.

## Specialized output connections

Models.dev supplies input/output modalities and specialized categories independently of chat protocol admission. A known specialized model cannot become a chat model by declaring text output. Settings stores one optional binding for each of image generation, video generation, and structured decisions. Connect a service once under Model connections, then assign its models under Specialized models. Services without chat models use the same connection editor. Pick from the models categorized and grouped by saved connection; the server selects a compatible adapter. Built-in connections use typed model directories. A custom gateway needs a compatible per-model media API declaration in its inventory; a chat protocol alone is not evidence. Empty lists do not invite a guessed model or API. Saved bindings missing from a settled directory or inventory are cleared automatically; while that data is still loading, the picker shows a loading state without clearing them. No additional address or key is stored, and the tool never switches connection or model.

Specialized model names come from the service inventory or, for catalog-based choices, from OpenRouter's public media catalog (for OpenRouter image/video models) and models.dev. A missing name or one identical to the model ID does not suppress a name from the next source. Vista shows the model ID when no catalog supplies a name; adapter declarations can add candidates, not separate display names.

The [media transports](../internal/generation) adapt the OpenClaw `v2026.11.5` wire formats for text-to-image, text-to-video, and a single private first frame when supported. An input that requires a public image URL is not sent. ComfyUI accepts an API workflow with named input and output nodes; Vista does not edit workflows. Text decisions retain the result as an artifact and use the selected service's native decision protocol: System One, OpenAI or Gemini Decisions, or Levanto Sage. The locked OpenClaw integrations include Baseten, ClawRouter, Google, Levanto, Liquid AI, local ONNX, OpenAI, OpenRouter, SubQ and TypeSafe. A saved OpenCode Console connection also offers its System One models; an OpenCode Go connection never switches to Console. Typed metadata and published routes are not a confirmation of workspace access. ClawRouter checks the connection's catalog; ONNX lists the model loaded by the local scorer. A Microsoft Foundry image connection uses the saved deployment name. For MAI Image, use the resource endpoint or its `/mai/v1` base; for Azure GPT Image, use the Azure OpenAI resource endpoint or an explicit `/openai/v1` base. For routes that require turning a private reference into a public upload, Vista offers text generation only. Provider capability and account entitlement still apply. Local protocol fixtures describe the adapter behavior, not verified live support.

### Local ONNX decisions

The optional [loopback service](../scripts/onnx-decision/server.mjs) runs the pinned OpenClaw-compatible ONNX classifiers without starting OpenClaw. Vista itself remains a standalone binary. On the host where Vista runs, use Node.js and install the service's separate CPU dependencies with `npm ci --ignore-scripts` in `scripts/onnx-decision/`. Run `node server.mjs <model-directory> <model-id>` there. It only listens on `127.0.0.1:8189` by default. Connect **ONNX (local)** once, then choose its loaded model under **Classification and scoring**. No key, proxy or remote endpoint is used for this connection.

The model directory contains one subdirectory named for the model ID, with the graph and tokenizer files described in the [pinned manifest](../scripts/onnx-decision/models.mjs). Use files from the listed source revision with the expected filenames, sizes and SHA-256 hashes. Prepared local exports must include their matching `model.json` manifest. The service neither downloads models nor runs an export tool. The optional regression runs with `npm test` and uses a small synthetic graph, not downloaded weights.

## Importing connections

In Model connections, the import button beside the plus opens the OpenCode importer. Opening the dialog does not read any files; click **Read configuration** to preview connections. Importing into an empty connection list is recommended. Select connections before confirming; existing connections to the same provider/address are skipped, and the current default is preserved.

The importer automatically recognizes OpenCode v1 and v2. It reads global `opencode.json` / `opencode.jsonc`, normalizes `provider` / `npm` / `options` and `providers` / `package` / `settings`, then merges file layers. Within one document, a native v2 entry replaces the entire same-name legacy entry. It follows XDG paths and additional `OPENCODE_CONFIG` / `OPENCODE_CONFIG_DIR` file layers. Both `auth.json` and the read-only `credential` table in `opencode.db` are scanned; a v1 session database without that table is ignored. An explicit credentials path restricts the scan to that file, with JSON/SQLite detected from its content. Database credentials are selected by active status, then creation time and ID. Equivalent effective credentials are deduplicated; differing credentials appear as mutually exclusive, initially unselected source choices. A configured API key takes precedence over stored login credentials.

JSONC, provider-level environment/file references, built-in canonical aliases, common API keys, compatible OpenAI Codex/Copilot credentials, and recognized native/AI SDK packages are handled. Supported custom packages map to Vista's five API formats. Non-equivalent transport/body/compatibility overrides and unsupported authentication are skipped with reasons.

When plugins are detected, the scope description suggests asking the agent to help import connections that were not detected. Plugins are never loaded or executed; dynamically generated connections require separate inspection. This imports connections only; it does not evaluate project/remote/inline settings or transfer conversations, tools, and model preferences. MCP services and skill folders have separate import actions in their settings sections.

`POST /api/provider-import` with `source: "opencode"` and `action: "preview"` accepts optional `configPath` / `credentialPath` and returns detected paths, plugins, a fingerprint, and selectable/skipped entries without credentials. Conflicting entries include `credentialGroup` and `credentialSource`; confirmation rejects more than one selected source per group. The response lists credential files in `credentialPaths`. Preview does not contact providers or write settings. Confirmation uses `action: "import"`, the fingerprint, and selected `ids`; source changes require a new preview. Selected connections pass the normal validation/discovery path and publish in one model-settings save. Failure identifies the connection and retains the upstream reason with credentials redacted; it leaves the connection list unchanged and removes newly staged Codex credentials. Imported credentials are stored by Vista; OpenCode's files are unchanged and later edits are not synchronized.

## HTTP client identity

About Vista → Advanced settings provides a general-request `User-Agent` setting, with Vista, Codex, OpenCode, OhMyPi, Claude Code, Gemini CLI, Kimi Code, Cline, GitHub Copilot, and custom choices. Selecting an option previews the full default header for general requests before saving. The default format is `vista/<version> (<OS>; <architecture>)`, for example `vista/0.1.0 (Linux; x86_64)`; development builds use `dev`. Other presets use bundled compatibility strings, not live-discovered client versions. The Gemini CLI preset includes its product/version prefix without model-specific metadata. A custom value accepts up to 512 printable ASCII characters on one line.

[Settings and HTTP helpers](../internal/useragent/useragent.go) read the `userAgent` section of `config.json` for each new general request, including requests in resident Workers. The older `user-agent.json` is a startup migration input only. The configurable default covers ordinary model APIs, model discovery, catalog downloads, web search/page reading, and remote MCP tool requests. Explicit connection headers take precedence. External page readers follow the configured fallback order; a failed local page read never sends the URL to an external reader.

Login, token exchange, and channel-specific identities do not use that setting. Codex authorization, refresh, and account inference share the bundled `codex_cli_rs` identity and version. Copilot device authorization uses its OAuth identity; account lookup, discovery, and inference use the bundled Copilot CLI identity and associated editor/integration headers. AWS Bedrock keeps its SDK UA unless the connection explicitly overrides it. Vertex credentials and instance metadata, GitLab/SAP/IBM token exchange, and MCP OAuth retain their HTTP client or SDK behavior. These paths do not read general UA settings, so changing or corrupting that file cannot replace their identities or prevent credential exchange. Browser requests and independently launched commands use their own HTTP clients. Compatibility profiles and simulated checks do not establish live-provider acceptance or account permissions.

`GET /api/user-agent` returns the saved selection, available presets, and resolved header. `PUT` validates and saves the selection atomically; it does not modify requests already in progress.

Builds with a non-`dev` `VERSION` first run [the version updater](../scripts/update_user_agents.mjs). It fetches `latest` metadata from the eight clients' official npm packages, accepts stable versions only, and generates [the bundled version constants](../internal/useragent/versions_generated.go). Failed lookups, invalid metadata, prereleases, or downgrades leave the whole snapshot unchanged and stop the build. The updater changes versions, not UA formats, and does not install or run the clients.

`make update-ua` refreshes the snapshot separately; `node scripts/update_user_agents.mjs --check` checks upstream versions without writing. Normal `dev` builds use the existing snapshot without fetching UA metadata. Use `UPDATE_UA=0` to keep the checked-in snapshot when rebuilding the same source commit. Generated output has no timestamp and is not rewritten when unchanged.

## Built-in integrations

Built-in setups encapsulate platform-specific endpoint and authentication requirements:

- OpenAI API-key and OpenAI Codex are separate entries. Codex uses ChatGPT device-code login, account-specific live model discovery (`/codex/models`, including reasoning effort levels and processing tiers, with missing metadata enriched from `models.dev["openai"]`), and credential refresh.
- Copilot provides device-code login and account-specific model discovery.
- Azure keeps the actual model identity separate from the deployment used in requests.
- Bedrock selects credential sources and uses AWS signing/Converse or Mantle Responses as applicable.
- Vertex has one setup; model routing selects Gemini, Anthropic, or MaaS behavior. API-key mode lists compatible Gemini models.
- Ollama, LM Studio, and vLLM discover models locally; authentication is not required for unauthenticated services.

Additional native transports include Mistral and Vercel AI Gateway. These are built-in integration details, not extra formats offered in the custom-connection selector. The shared [credential resolver](../internal/provider/credential_refresh.go) obtains renewable request credentials through the Server and coalesces exchanges by credential source. Explicit keys and short-lived tokens remain user-maintained.

## Catalog ownership

| Source | Purpose |
| --- | --- |
| models.dev online catalog | Primary model metadata, modalities, specialized categories, and explicit reasoning controls |
| OpenRouter public media endpoints | Supplementary OpenRouter dedicated image (`/api/v1/images/models`) and video (`/api/v1/videos/models`) model inventories |
| [Provider routes](../internal/provider/catalog_providers.csv) | Vista protocol packages, endpoints, and credential environment variables |
| [Route overrides](../internal/provider/catalog_overrides.csv) | Required per-model protocol or endpoint differences |
| [Generated regression fixture](../scripts/provider_matrix/testdata/catalog.csv) | Deterministic route/configuration comparison, not live-request results |

Offline protocol and route tests use the recorded [test fixture](../internal/testcatalog/testdata/model-catalog.json); builds do not embed it. Vista owns protocol routes, endpoints, and authentication; models.dev endpoints and authentication do not enter routing, while model-level package discriminators route multi-API gateways such as OpenCode Zen and Bedrock Mantle.

[Reasoning selection](../internal/provider/reasoning_controls.go) gives priority to the connection's own live declarations (including Copilot `reasoning_effort`, Codex `supported_reasoning_levels`, and custom `reasoning_efforts`); otherwise it uses explicit models.dev controls (with same-provider Bedrock regional sibling fallback when a regional profile omits controls). Custom connections can look up those controls by exact model ID without changing the configured endpoint or protocol. If neither discovery nor the catalog supplies usable controls, Vista uses the provider default.
Catalog imports omit unsupported effort names without failing the update or adding a notice. Malformed metadata still fails validation.

Native choices are encoded as declared, including explicit `off`; Default sends no override. Budget presets are token counts bounded by the published range and adapter. Controls are offered only where the protocol can encode them; when a protocol toggle is present, redundant `budget:0` and overlapping `none`/`off` effort entries are deduplicated into the single toggle-off option.

Zen, custom, Copilot, Codex, and local discovery still decide account/service availability. Metadata alone does not certify tools, images, reasoning, or context size on a particular gateway. Context overflow handling is [independent of catalog limits](./context-compaction.md).

## Download and installation

There is no bundled model catalog. A fresh installation or full reset starts with an empty catalog until the first successful download. Existing downloads are loaded at startup (`model-catalog.json`, with one-way fallback migration from legacy `omp-models.json` snapshots that contain a `modelsDev` block). Models that require this metadata are unavailable while the catalog is empty; explicitly configured custom models and live-discovered accounts can still be used.

[models.dev downloads](../internal/provider/models_dev_catalog.go) use models.dev, models.opencode.ai, and Stencil. Addresses are shuffled, tried at most once, and each download attempt has a 15-second deadline. A normalized metadata digest ignores formatting and unused mirror fields. Superseded digests are remembered for three days to reject known-old content; this is a mirror-delay heuristic, not proof that an unseen digest is newer.

Ordinary additions and small corrections can be accepted from one publisher. [Risky changes](../internal/provider/models_dev_reliability.go)—removals, API changes, capability/control losses, changed existing reasoning controls, large known-limit changes, and widespread edits—need confirmation of affected provider/model fields from another publisher. models.dev and models.opencode.ai count as one publisher; Stencil counts as another. Unrelated additions need not match. Unconfirmed changes retain the active catalog and identify conflicts; a mirror serving current content does not erase a known conflict. ETags and old-digest history persist with the catalog. A parser-schema upgrade bypasses old ETags and does not count newly retained control fields as widespread upstream edits.

[OpenRouter media updates](../internal/provider/openrouter_media_catalog.go) refresh alongside models.dev as best-effort supplementary inventories; an OpenRouter failure retains previously cached media rows without failing the models.dev update. The staged catalog is validated before atomic save to configuration-root `model-catalog.json`. A failure in models.dev validation, connection loading, or saving keeps the current installation. Removing a model is not a connection error: the associated account remains, the model leaves the picker, and a saved selection is not replaced with a different model. Changed catalog or media content updates the reported update time; unchanged checks do not. New runs use the update without a service restart.

[Scheduling](../internal/server/model_catalog_updates.go) saves results, next check, and seven days of history separately in `model-catalog-status.json`. Successful checks schedule 24 hours plus up to 15 minutes of jitter; failures retry after six hours. Startup checks if due. Manual and automatic checks share a lock. `GET /api/model-catalog` reads status/history; `POST` starts a check. About Vista keeps the content-update time outside the history dialog and check/schedule details inside it.

## Protocol and verification boundaries

Adapters preserve portable text/tool pairs while handling protocol-specific replay fields. Provider-executed hosted calls keep opaque IDs and are never executed again as local tools. Extra citations beyond the parser's source limit are ignored rather than failing the whole response. HTTP/stream handling uses shared error, cancellation, and buffering rules in [model_http.go](../internal/provider/model_http.go). Explicit overflow enters compaction; ordinary failures do not replay tool effects.

Regenerate the deterministic route matrix after changing the model catalog test fixture or routes:

```sh
GOWORK=off go run ./scripts/provider_matrix > scripts/provider_matrix/testdata/catalog.csv
GOWORK=off go test ./internal/provider ./internal/modelcatalog ./scripts/provider_matrix
```

`configuration_only` denotes configuration-level checks; `unverified_per_model` and `unverified` indicate that the fixture contains no per-model live-verification result.
Protocol tests use local simulated endpoints; they do not establish every account or model's live compatibility.
Local live-service checks have a separate [script](../scripts/live_local_chat_smoke.mjs).
Reusable test entry points are in [verification](./testing.md).

## Codex routing

Built-in Codex retains its native endpoint, OAuth credentials and account headers. [codex_routing.go](../internal/provider/codex_routing.go) owns `session-id`, per-user-turn `x-client-request-id` and volatile `x-codex-turn-state`; generic cache selection and diagnostics do not own these headers.

The saved configuration and `POST` / `PUT /api/provider-config` accept an explicit `responsesRoute: "codex-compatible"` for custom Responses gateways known to support Codex routing headers. This is a routing capability declaration, not a general cache-efficiency setting. `GET /api/model-config` reports the selection. It preserves the configured path and authentication, enables no OAuth login and probes no alternative endpoint. An empty string disables routing. Ordinary edits preserve it; an endpoint or format change clears it unless explicitly selected again. A model name or general client identity never enables it.

Legacy `codex-compatible` configurations retain their session-derived cache key. `promptCaching.key: false` disables only that key; `promptCaching.format: "none"` omits cache hints while retaining explicitly enabled routing. Conversely, cache-key support alone adds no Codex headers.

The first successful response with a valid token seeds the current user turn. Tool continuations, eligible retries and internal full-history resume retain it; delivered new user input resets it. Owner checks include session, connection, model, credentials, endpoint, headers and the effective network configuration, so editing a proxy under the same ID also resets routing. Late responses cannot seed a newer owner or turn. Titles carry no conversation identity; summary and child requests use independent routing state. A Worker restart loses the memory-only token. Static overrides of session-owned headers are rejected. A compatible gateway must preserve this lifecycle and must not carry one serving account's opaque token across account-pool failover.

## Processing tiers

**Response options** in the conversation header shows **Processing tier** for a model/connection with eligible options. **Default** sends no override and lets the provider choose the tier; **Standard**, where available, explicitly requests ordinary processing. Faster or reserved capacity may use different pricing or quota. Switching tiers can lower cache reuse on the next request; Vista does not change the prompt, cache key, or TTL to switch tiers.

The selection belongs to the chosen model and the next execution. Tool continuations keep its snapshot. Switching the connection or model clears the override. Titles, compaction and child tasks do not inherit it. A returned tier can differ from the selection; an ambiguous or missing report is shown as unconfirmed. Vista keeps the tier on retries and never pays for an automatic upgrade.

[Provider policy](../internal/provider/processing_tier.go) checks the actual built-in endpoint, model and protocol. OpenAI/Codex, Azure, xAI, Gemini, Vertex Gemini, Claude, Bedrock, Ark, DeepInfra, Groq, Mistral, Fireworks, OpenRouter and Vercel AI Gateway do not share an identical parameter or tier set. Codex uses its authenticated model catalog over HTTP; OpenRouter uses per-model endpoint advertisements and supported routing constraints. The provider still enforces account entitlements and capacity. A deployment whose capabilities cannot be established (for example, an opaque Ark endpoint or an unverified Cerebras dedicated endpoint) does not gain a selector by inference. Custom providers manage their own tiers, for example via model aliases, and receive no Vista tier override.
