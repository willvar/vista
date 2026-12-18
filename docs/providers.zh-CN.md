# 模型连接、目录与路由

[English](./providers.md)

## 连接与发现

WebUI 连接列表来自[服务商配置](../internal/modelcatalog/provider_setup.go)。显式入口覆盖平台特有集成、本地服务与常用别名；其余在 [catalog_providers.csv](../internal/provider/catalog_providers.csv) 中具备固定 HTTPS 路由与单一 API Key 认证、且在 models.dev 中包含对话模型的标准服务商会自动生成内置入口，并采用 models.dev 发布的显示名，与其它入口统一按名称排序并支持检索。内置入口要求已实现调用路由，不要求当前有模型。大多数连接可在不填模型 ID 的情况下保存和编辑，即使目录为空或暂时无法读取。自定义、Zen、Copilot 和本地连接仍从各自的服务发现模型。显式模型 ID 和必需的部署映射仍可配置；目录条目不代表账号具有使用权限。

连接有独立 ID。即使地址或模型 ID 相同，凭据、发现、编辑、默认值和断开操作仍按连接隔离。读接口只报告凭据是否存在，不回显密钥。

`POST` / `PUT /api/provider-config` 成功后返回与 `GET /api/model-config` 相同的脱敏配置快照和 `settingsRevision`。
编辑框接收该快照后才关闭；较旧的响应不能覆盖同步收到的较新配置。

在**设置 → 服务连接**中，可用名称旁的开关禁用已保存的连接，也可以移除连接。
两种操作都会清除该连接的专用模型绑定，并让使用它的会话恢复「跟随默认」。重新启用时模型会回到候选列表，但不会恢复原选择。
如果默认对话模型受影响，Vista 按模型列表顺序选用剩余的第一个可选对话模型。如果没有可用模型，默认模型留空，开始新对话前会提示配置可用模型。已禁用或不可用的连接仍保留在设置中。
确认界面会先显示受影响的用途和替代模型。操作不清除会话历史、使用统计或正在进行的任务。禁用会保留连接和凭据；移除则删除保存的连接配置。
仅由环境变量等方式提供的连接不通过这个开关管理。显式指定模型的定时任务会保留其选择，模型不可用时需要处理。
`GET /api/provider-config/impact?key=…` 可预览受影响的用途，以及默认模型是否会被替换或清空，不改动设置。
`PATCH /api/provider-config`（`key`、`disabled`）或 `DELETE /api/provider-config`（`key`）可以附上预览的 `revision`、`expectedReplacement`（替代模型的键，没有替代时为空字符串）和 `expectedClearsDefault`（预览的 `clearsDefault`），避免应用已过期的确认。
成功后，可用性修改返回脱敏设置快照；移除返回 HTTP 204 并发布已提交的状态。

自定义连接选择一种对话 API 格式，连接内所有模型使用该格式：

| 格式 | 实现 |
| --- | --- |
| OpenAI Chat Completions | [openai_chat.go](../internal/provider/openai_chat.go) |
| OpenAI Responses | [openai_responses.go](../internal/provider/openai_responses.go) |
| Anthropic Messages | [anthropic.go](../internal/provider/anthropic.go) |
| Google Gemini generateContent | [gemini.go](../internal/provider/gemini.go) |
| Cohere Chat v2 | [cohere.go](../internal/provider/cohere.go) |

认证独立选择 Bearer、`x-api-key`、`x-goog-api-key` 或无认证，更换格式不修改认证方式。自定义请求头覆盖同名默认头，用于发现、对话、标题和压缩；目前仅自定义连接支持任意请求头。目标地址不变时，编辑中的空值保留已存密钥头值，移除字段即删除该请求头。

元数据补充名称、能力、限制和推理档位，不覆盖自定义连接明确选择的格式。失败时不探测或切换协议。手动模型 ID 是自定义发现失败或返回空列表后才显示的兜底，保留具体发现错误。

对话模型选择器默认隐藏未识别的模型。
在「服务连接」的对话模型旁开启「显示未识别的对话模型」可将其纳入选择；不影响专用模型候选。
精确匹配目录、明确配置输入能力，或从发现结果获得有效能力／容量资料，均视为已识别；只有显示名称不算。
纯文本模型和不支持推理的模型也可以是已识别模型。
这个分类反映 Vista 当前取得的资料，不代表模型是否具备某项能力；已识别也不意味着资料完整。
隐藏的模型不可选；已有选择被隐藏或断开时，需要重新选择。
更改显示设置不会中断正在进行的执行，后续执行按当前设置选模。
筛选不删除连接模型清单或会话历史，也不代表已验证服务商兼容性。

自定义 `/models` 发现读取以下可选元数据格式：

| 元数据 | 字段，按优先级排列 |
| --- | --- |
| 显示名称 | `display_name`、`displayName`、`name` |
| 上下文上限 | `max_model_len`、`context_length`、`contextWindow`、`top_provider.context_length`；否则使用有效输入与输出上限之和 |
| 输入上限 | `limits.max_input_tokens`、`limits.input`、`inputTokenLimit` |
| 输出上限 | `limits.max_output_tokens`、`limits.output`、`max_output_tokens`、`max_completion_tokens`、`top_provider.max_completion_tokens`、`max_tokens`、`outputTokenLimit` |
| 工具 | 布尔值 `supports_tools`／`supports_tool_calls`、`capabilities.tools`／`capabilities.tool_calls`，或 `metadata` 下的对应布尔值；否则检查 `supported_parameters` 是否包含 `tools`／`tool_choice` |
| 输入输出类型 | `input_modalities`／`output_modalities`（也接受驼峰命名）、`architecture.input_modalities`／`architecture.output_modalities`、`modalities.input`／`modalities.output`；未声明列表时，`supports_vision` 或 `capabilities.vision` 提供文本／图片输入能力 |
| 推理 | 布尔值 `reasoning`、`reasoning.supported` 或 `thinking`，及 `supported_reasoning_levels` 或 `reasoning.effort` 数组；支持顶层、`metadata` 及 `capabilities` 内的声明 |

有效的服务商声明优先于同一模型的目录资料；缺失或格式错误的字段回退目录。
明确的 false 和空推理档位数组会抑制目录中的推理控件，`reasoning: true` 未附档位时保留目录控件。
推理档位限定为 Vista 支持的强度值及所选协议能发送的控件；只有能力标记不会凭空生成档位。
正整数容量会先进行范围检查，各可选字段及模型独立解码。
明确的输入或输出类型列表不包含文本时，该模型不会进入对话模型清单。
用户明确配置的限制还可以进一步收窄上下文、工具及输入类型。
这些派生资料用于输入区、模型选择及会话进程的请求配置，仅保留于内存，不写入连接配置。
发现结果不能替换接口格式、地址、认证或请求头。

发现周期分别实现：自定义／Zen 每分钟、Copilot 每五分钟、本地服务每 30 秒。临时错误保留上次成功清单；编辑连接后，过时发现响应失效。见[自定义发现](../internal/server/custom_models.go)、[Copilot 发现](../internal/server/copilot_models.go)及[本地发现](../internal/server/local_models.go)。

目录缓存使用[仅含模型资料的类型](../internal/modelcatalog/inventory.go)，保存 ID、名称、服务声明的逐模型协议、能力和令牌限制。运行模型由这些资料与当前连接的地址、凭据、代理选择和用户选项组装。修改代理、路由或提示词缓存选项后，新任务立即使用新配置与已有清单，无须等待刷新成功。更换服务或账号访问方式会使原清单失效；访问方式或请求配置改动前已发出的发现请求，其响应仍会被拒绝。保存的逐模型限制只约束对应锚点，不限制新发现的其他模型。已开始的任务保留其取得的网络快照。

缓存能力与传输路由独立选择，多服务商策略和配置见[提示词缓存](./prompt-caching.zh-CN.md)。

## 专用产出连接

models.dev 的输入／输出模态和专用类别独立于对话协议准入。已知专用模型不能仅凭文本输出进入对话候选。设置分别保存生图、生视频和结构化决策的可选绑定。先在模型连接里接入服务商，再在专用模型里选择该连接和模型。只提供媒体的服务商也在同一入口添加。在按产出分类、按已有连接分组的列表中选择模型，由 Vista 决定兼容的适配器。内置连接采用模型目录的类别信息；自定义网关必须在模型目录中声明兼容的媒体接口，对话协议本身不算能力依据。无候选时不要求猜接口或型号；目录或清单加载完成后，已保存但不在列表中的绑定会自动清除；相关数据仍在加载时，选择器显示加载状态，不提前清除。绑定不另存地址或密钥，工具不擅自切换连接或模型。

专用模型的显示名来自服务返回的列表；使用目录的候选则来自 OpenRouter 公开媒体目录（OpenRouter 生图／生视频）及 models.dev。名称缺失或与模型 ID 相同时，继续查下一来源；目录都没有名称就显示模型 ID。适配器声明可以补充候选，但不另外维护显示名。

[媒体传输](../internal/generation)按 OpenClaw `v2026.11.5` 的接口格式实现文生图、文生视频和接口支持的单张私有首帧。要求公开图片链接的输入方式不会发送。ComfyUI 接受带输入和输出节点的 API 工作流，Vista 不编辑工作流。文字决策沿用所选服务的原生接口（System One、OpenAI 或 Gemini Decisions、Levanto Sage），并将结构化结果保留为工具产物。锁定版 OpenClaw 的决策对接包括 Baseten、ClawRouter、Google、Levanto、Liquid AI、本地 ONNX、OpenAI、OpenRouter、SubQ 和 TypeSafe。已保存的 OpenCode Console 连接也会提供它的 System One 模型；OpenCode Go 不会自动转去 Console。公开类别与协议并不等于工作区授权。ClawRouter 核对当前连接的目录；ONNX 列出本地服务实际加载的模型；Microsoft Foundry 生图使用连接里保存的部署名。MAI Image 使用资源地址或 `/mai/v1` 基础地址；Azure GPT Image 使用 Azure OpenAI 资源地址或显式的 `/openai/v1` 基础地址。必须把私人参考图转成公开上传地址的路线只提供文生视频。实际能力和权限由服务商与账号决定；本地协议用例不代表真实服务已验证。

### 本地 ONNX 决策

可选的[环回服务](../scripts/onnx-decision/server.mjs)运行与锁定版 OpenClaw 兼容的 ONNX 分类器，无需启动 OpenClaw；Vista 主程序仍可独立运行。在运行 Vista 的主机安装 Node.js，在 `scripts/onnx-decision/` 下执行 `npm ci --ignore-scripts` 安装独立的 CPU 依赖，再运行 `node server.mjs <模型目录> <模型 ID>`。该服务默认只监听 `127.0.0.1:8189`。连接一次 **ONNX (local)** 后，即可在**分类与评分**中选择已加载的模型。此连接不使用密钥、代理或远程端点。

模型目录下按模型 ID 建立子目录，放置[锁定清单](../scripts/onnx-decision/models.mjs)所列图文件和分词器。文件应来自清单中的源版本，并符合指定文件名、字节数和 SHA-256。本地导出的模型须附匹配的 `model.json` 清单。服务不下载模型、不运行导出工具。可选回归 `npm test` 使用小型合成图，不下载权重。

## 导入连接

在模型连接中，点击加号旁的导入按钮进入 OpenCode 导入弹框。打开弹框不会读取文件，点击**读取配置**后才预览连接。建议在连接列表为空时导入，确认前可选择条目；已连接的相同服务商及地址会跳过，当前默认模型保持不变。

导入器自动识别 OpenCode v1 和 v2。读取全局 `opencode.json` / `opencode.jsonc`，将 `provider` / `npm` / `options` 与 `providers` / `package` / `settings` 归一化后再合并文件层；同一文档中，新格式条目整体替换同名的旧格式条目。遵循 XDG 路径及 `OPENCODE_CONFIG` / `OPENCODE_CONFIG_DIR` 的附加文件层。同时扫描 `auth.json` 和以只读方式打开的 `opencode.db` 中的 `credential` 表；不含该表的 v1 会话数据库会跳过。指定凭据路径后只读取该文件，根据内容识别 JSON／SQLite。数据库内优先选择激活的凭据，再按创建时间及 ID 选择。实际导入结果相同的凭据会去重；不同凭据会按来源列出为互斥选项，初始不选中，由用户确认。配置中的 API Key 优先于登录凭据。

支持 JSONC、服务商级环境变量／文件引用、内置服务商的 canonical 别名、常见 API Key、兼容的 OpenAI Codex／Copilot 凭据及已识别的原生／AI SDK 包。受支持的自定义包映射为 Vista 的五种 API 格式；无法等价转换的传输／请求体／兼容性覆盖及不支持的认证会列出跳过原因。

检测到插件时，范围说明会追加提示：未识别到的连接可以尝试让智能体协助导入。导入器不会加载或执行插件，动态生成的连接需另外检查。仅导入连接，不求值项目／远程／内联配置，也不转移会话、工具和模型偏好。MCP 服务和技能文件夹在各自设置中单独导入。

`POST /api/provider-import` 传入 `source: "opencode"`、`action: "preview"`，可附带 `configPath`／`credentialPath`，返回检测到的路径、插件、指纹及可选／跳过条目，不返回凭据。响应以 `credentialPaths` 列出凭据文件，冲突条目包含 `credentialGroup` 和 `credentialSource`，同组只能选择一个来源。预览不访问服务商、不写入配置。确认时传入 `action: "import"`、指纹及选中的 `ids`；来源变化后须重新预览。选中的连接经过正常校验／发现流程，一次保存模型配置；失败会指出连接并保留已脱敏的上游原因，连接列表不变，并移除新暂存的 Codex 凭据。凭据由 Vista 保存，不修改 OpenCode 文件，后续更改也不同步。

## HTTP 客户端身份

「关于 Vista → 高级设置」提供通用请求的 `User-Agent` 设置，可选 Vista、Codex、OpenCode、OhMyPi、Claude Code、Gemini CLI、Kimi Code、Cline、GitHub Copilot 或自定义。选择后先预览通用请求的完整默认请求头，保存后生效。默认格式为 `vista/<版本> (<操作系统>; <架构>)`，例如 `vista/0.1.0 (Linux; x86_64)`；开发构建使用 `dev`。其它预设采用随 Vista 提供的兼容字符串，不实时探测客户端版本。Gemini CLI 预设仅包含产品名和版本前缀，不附带模型相关信息。自定义值允许单行、最多 512 个可打印 ASCII 字符。

[配置和 HTTP 公用实现](../internal/useragent/useragent.go)在每次发起新的通用请求时读取 `config.json` 的 `userAgent` 分区，常驻 Worker 也会读取最新设置。旧的 `user-agent.json` 仅供启动迁移。可配置的默认值用于普通模型 API、模型发现、目录下载、网络搜索／网页读取及远程 MCP 工具请求；连接中显式配置的请求头优先。外部网页阅读器按配置顺序回退；本地读取失败时，不把 URL 交给外部阅读器。

登录、令牌交换及特殊渠道的身份不受此设置影响。Codex 授权、刷新及账号模型请求共用随 Vista 提供的 `codex_cli_rs` 标识和版本；Copilot 设备授权使用其 OAuth 标识，账号查询、模型发现及请求使用随 Vista 提供的 Copilot CLI 标识及配套的编辑器／集成请求头。AWS Bedrock 保留 SDK UA，除非连接明确覆盖；Vertex 凭据及实例元数据、GitLab／SAP／IBM 令牌交换和 MCP OAuth 保留各自 HTTP 客户端或 SDK 的行为。这些路径不读取通用 UA 设置，因此修改或损坏该配置文件不会替换其身份或阻断令牌交换。浏览器请求及独立启动的命令使用各自的 HTTP 客户端。兼容配置和模拟验证不代表已确认真实服务商接受请求或允许相应账号用法。

`GET /api/user-agent` 返回保存的选项、可用预设及解析后的请求头；`PUT` 校验后原子保存，不修改正在进行的请求。

使用非 `dev` 的 `VERSION` 构建时会先运行[版本同步脚本](../scripts/update_user_agents.mjs)，从八个客户端的官方 npm 包获取 `latest` 元数据，只接受稳定版本，并生成[内置版本常量](../internal/useragent/versions_generated.go)。获取失败、元数据无效、预发布版本或版本倒退时，保留整份现有快照并中止构建。脚本只更新版本号，不修改 UA 格式，也不安装或运行这些客户端。

`make update-ua` 可单独刷新快照；`node scripts/update_user_agents.mjs --check` 只检查上游版本，不写入文件。普通 `dev` 构建复用现有快照，不获取 UA 元数据。要按同一源码提交复现构建，可设置 `UPDATE_UA=0` 复用已提交的快照。生成文件不含时间戳，内容不变时不重写。

## 内置集成

内置入口封装平台特有的端点和认证要求：

- OpenAI API Key 与 OpenAI Codex 是独立入口。Codex 使用 ChatGPT 设备码登录，通过账号实时接口（`/codex/models`）发现模型清单、推理档位与处理层级（缺省元数据由 `models.dev["openai"]` 补齐），并独立管理凭据续期。
- Copilot 提供设备码登录和账号模型发现。
- Azure 区分实际模型身份与请求使用的部署名。
- Bedrock 按凭据来源使用 AWS 签名／Converse 或 Mantle Responses。
- Vertex 使用统一入口，按模型选择 Gemini、Anthropic 或 MaaS；API Key 模式只列出兼容 Gemini 模型。
- Ollama、LM Studio、vLLM 在本地发现模型；服务本身无需认证时可直接连接。

其他原生传输还包括 Mistral 和 Vercel AI Gateway。它们属于内置集成细节，不是自定义连接选择器中的额外格式。共享[凭据解析器](../internal/provider/credential_refresh.go)通过 Server 获取可续期请求凭据，按凭据来源合并交换；显式密钥和短期 token 仍由用户维护。

## 目录归属

| 来源 | 用途 |
| --- | --- |
| models.dev 在线目录 | 模型资料、模态、专用类别及显式推理控制的主要来源 |
| OpenRouter 公开媒体接口 | 补充 OpenRouter 专职生图（`/api/v1/images/models`）和生视频（`/api/v1/videos/models`）模型清单 |
| [服务商路由](../internal/provider/catalog_providers.csv) | Vista 协议包、端点及凭据环境变量 |
| [路由覆盖](../internal/provider/catalog_overrides.csv) | 必需的模型级协议或端点差异 |
| [生成的回归基准](../scripts/provider_matrix/testdata/catalog.csv) | 确定性的路由／配置对照，不是真实请求结果 |

离线协议与路由测试使用录制的[测试夹具](../internal/testcatalog/testdata/model-catalog.json)，构建不会内嵌它。协议路由、端点和认证由 Vista 管理，models.dev 的端点和认证不进入路由；模型级包判别信息仅用于 OpenCode Zen、Bedrock Mantle 等多路由网关。

[推理选择](../internal/provider/reasoning_controls.go)优先用连接实际发布的能力（包括 Copilot 的 `reasoning_effort`、Codex 的 `supported_reasoning_levels` 与自定义连接的 `reasoning_efforts`）；其次使用 models.dev 明确列出的控制（Bedrock 区域前缀缺失控制时回退到同服务商兄弟条目）。自定义连接可以按精确模型 ID 查找档位，不改变已配置的端点或协议。发现结果和目录均没有可用控制时，保留服务商默认。
目录导入会略过不支持的档位名，不因此阻断更新或新增提示。格式错误的元数据仍不能通过校验。

原生档位按服务商声明原样编码，包括明确列出的 `off`；「默认」不附加覆盖。预算以 token 预设显示，受发布范围和适配器限制。仅当协议支持时才显示相应控制；协议开关存在时，重复的 `budget:0` 及重叠的 `none`/`off` 档位会合并到统一的关闭选项中。

Zen、自定义、Copilot、Codex 和本地发现仍决定账号／服务可用性。元数据本身不能证明特定中转的工具、图片、推理或上下文容量，超限处理[独立于目录限制](./context-compaction.zh-CN.md)。

## 下载与安装

Vista 不内置模型目录。首次安装或完整重置后，目录在第一次下载成功前为空；启动时会加载已下载的目录（`model-catalog.json`，不存在时向下兼容从旧版 `omp-models.json` 迁出其中的 `modelsDev` 数据）。目录为空时，依赖该元数据的模型不可用，明确配置的自定义模型与实时发现账号仍可使用。

[models.dev 下载](../internal/provider/models_dev_catalog.go)使用 models.dev、models.opencode.ai 和 Stencil。地址随机排序，每个最多尝试一次，每次下载期限为 15 秒。对有效元数据规范化计算摘要，忽略格式和无关镜像字段；已替代摘要保留三天以拒绝已知旧内容。这是镜像延迟启发式，不是未知摘要较新的证明。

普通新增和小修正可由单一发布方提供。[风险变化](../internal/provider/models_dev_reliability.go)包括删除、API 变化、能力／控制丢失、已有推理控制变化、已知限制大变及大范围修改，需要另一发布方确认受影响服务商／模型的具体字段。models.dev 和 models.opencode.ai 算同一发布方，Stencil 为另一方；无关新增不必一致。未确认变化保留现用目录并列出冲突，镜像返回现用内容不抵消已知分歧。ETag 和旧摘要历史随目录保存。解析结构升级会绕过旧 ETag，也不会把新保留的控制字段计作上游大范围修改。

[OpenRouter 媒体更新](../internal/provider/openrouter_media_catalog.go)随 models.dev 并行刷新并独立容错，OpenRouter 拉取失败时保留原有媒体条目，不阻断主目录更新。暂存目录校验后原子保存到配置根目录的 `model-catalog.json`。models.dev 校验、连接加载或保存失败均保留现用安装。模型移除不算连接错误：账户仍保留，该模型从候选中消失，已保存的选择不会被换成另一个模型。目录或媒体内容变化才推进更新时间，未变化检查不推进。新执行无需重启服务即可使用更新。

[自动计划](../internal/server/model_catalog_updates.go)将结果、下次检查及七天历史独立保存在 `model-catalog-status.json`。成功后 24 小时加最多 15 分钟随机延迟，失败六小时后重试，启动时到期即检查；手动与自动检查互斥。`GET /api/model-catalog` 读取状态和历史，`POST` 发起检查。「关于 Vista」在历史弹框外显示内容更新时间，检查与计划详情放在弹框内。

## 协议与验证边界

适配器保留通用正文／工具配对，处理协议特有回放字段。服务商已执行的托管调用保存 opaque ID，不再作为本地工具执行。超过解析器来源数量上限的引用被忽略，不导致整流失败。HTTP／流处理共用 [model_http.go](../internal/provider/model_http.go) 的错误、取消及缓冲规则；明确超限进入压缩，普通失败不重放工具副作用。

修改模型目录测试夹具或路由后重新生成确定性路由基准：

```sh
GOWORK=off go run ./scripts/provider_matrix > scripts/provider_matrix/testdata/catalog.csv
GOWORK=off go test ./internal/provider ./internal/modelcatalog ./scripts/provider_matrix
```

`configuration_only` 表示配置层面的检查；`unverified_per_model` 和 `unverified` 表示这份基准未记录逐模型的真实服务验证结果。
协议测试使用本地模拟端点，不代表每个账号／模型均已真实兼容。
本地真实服务检查有独立[脚本](../scripts/live_local_chat_smoke.mjs)。
可复用测试入口见[验证](./testing.zh-CN.md)。

## Codex 路由

内置 Codex 保留原生端点、OAuth 凭据和账户请求头。[codex_routing.go](../internal/provider/codex_routing.go) 管理 `session-id`、每个用户回合独立的 `x-client-request-id` 及临时 `x-codex-turn-state`，通用缓存选择与诊断不管理这些请求头。

对于已确认支持 Codex 路由请求头的自定义 Responses 网关，保存的配置与 `POST` / `PUT /api/provider-config` 接受显式的 `responsesRoute: "codex-compatible"`。这是路由能力声明，不是通用的缓存效率设置；`GET /api/model-config` 返回该选择。它保留配置的路径与认证，不启用 OAuth 登录，不探测其他端点。空字符串关闭路由。普通编辑保留选择，更换端点或格式后清除，除非再次显式选择。模型名称或普通客户端标识不会启用它。

旧的 `codex-compatible` 配置继续派生会话缓存键。`promptCaching.key: false` 只关闭缓存键；`promptCaching.format: "none"` 不发送缓存提示，仍保留显式开启的路由。反过来，只开启缓存键支持不会添加 Codex 请求头。

当前用户回合的第一个成功响应提供合法令牌后，Vista 保存该令牌。工具续跑、符合条件的重试及内部完整历史恢复继续使用；实际送达的新用户输入将其重置。归属检查包括会话、连接、模型、凭据、端点、请求头及实际网络配置，因此同 ID 代理被编辑后也会重置路由。迟到响应不能为新归属或新回合写入令牌。标题不携带主对话身份，摘要和子任务使用独立路由状态。令牌仅存在内存，Worker 重启后丢失。静态覆盖会话专有请求头会被拒绝；兼容网关需要保持该生命周期，不能在账户池切换后继续传递前一个服务账户的不透明令牌。

## 处理档位

连接及模型有可用选项时，会话顶栏的「回答选项」显示「处理档位」。「默认」不指定档位，由服务商决定；「标准」在支持的路径上明确请求常规处理。高速档或预留容量可能使用不同的价格或额度。切档后首个请求的缓存复用可能下降；Vista 不为切档修改提示词、缓存键或有效期。

档位绑定到所选模型及下一次执行。同一次执行的工具续跑保持快照；换连接或模型时清除覆盖，标题、压缩及子任务不继承。服务商实际返回的档位可能不同；缺失或含义不明确的档位显示为未确认。Vista 重试时不擅自改档或提高费用。

[服务商策略](../internal/provider/processing_tier.go)按内置端点、模型和协议判断。OpenAI／Codex、Azure、xAI、Gemini、Vertex Gemini、Claude、Bedrock、方舟、DeepInfra、Groq、Mistral、Fireworks、OpenRouter 与 Vercel AI Gateway 的参数及选项各不相同。Codex 通过 HTTP 查询登录账号的模型目录；OpenRouter 按模型端点和可核实的路由限制判断。最终由服务商检查账号权限、额度及容量。不能确定能力的部署（如无法解析的方舟接入点或未核实的 Cerebras 专用端点）不猜测档位。自定义服务商自行处理档位（例如通过模型别名），Vista 不注入档位参数。
