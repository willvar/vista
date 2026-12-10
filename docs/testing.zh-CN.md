# 验证入口

[English](./testing.md)

测试按检查内容在 [Makefile](../Makefile) 中分组，下文说明入口、依赖和运行环境。

## Make 目标

在仓库根目录运行，需要 Go 1.26+、支持直接运行 TypeScript 的 Node.js、npm 和 Make。竞态检查另需受支持的 C 编译工具链；直接执行 Go 命令时设置 `GOWORK=off`。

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

| 目标 | 当前检查 |
| --- | --- |
| `test`（不带其他目标） | Go／前端检查、固定浏览器核心流程，以及受影响模块和消费者 |
| `go` | Go 单测、`go vet`、`go test -race` |
| `frontend` | Node 单测、UA 版本同步脚本检查、Vue／TypeScript 检查、国际化校验及内嵌资源构建 |
| `e2e` | 桌面执行全部 Playwright 场景；手机竖屏／横屏覆盖响应式、触控和滚动 |
| `integration` | CLI／Server／Worker 原生应用测试，以及持久化、工具、队列、压缩、冲突和故障 smoke 脚本 |
| `mcp` | SDK stdio／HTTP fixture 及锁定版本的上游 Filesystem／Everything 服务 |
| `memory` | 20 个打开会话，同一常驻 Worker 追加 200 轮及内存回归检查 |
| `capacity` | stdio／HTTP MCP、shell 和子任务混合负载，Chat／Responses 长输出、慢 SSE 及八种图片适配器 |
| `all` | 顺序执行全部七项目标，首次失败即停止 |

指定目标时只执行对应检查，例如 `make test frontend memory`；共享前置步骤只执行一次。按需安装锁定 npm 依赖；浏览器检查从 `PATH` 查找 Chrome／Chromium，也可设置 `VISTA_CHROME`。集成脚本需要 `sqlite3`，缺少依赖时明确失败；安装上游 MCP 依赖可能需要网络。

Make 在 `.vista/test-state/bin` 构建隔离测试产物，使用独立配置和端口，不替换 `bin/vista` 或重启用户实例。浏览器状态、trace、截图和 HTML 报告位于 `web/.vista/test-state/`，见[前端检查](../web/README.zh-CN.md)。

可用 `E2E_ARGS` 向 Playwright 传递选项，保留默认项目，例如 `make test e2e E2E_ARGS='--max-failures=1 --workers=2'`。
同一 spec 文件内的独立用例可以并行执行。
本地默认最多四个工作进程，并受可用 CPU 并行度限制；CI 使用两个，均可通过 `--workers` 覆盖。
每项用例保留独立浏览器上下文和可变 fixture 状态，原生 Vista 实例的配置、数据库及端口也各自隔离。
共享浏览器 fixture 构建及两项源码模块故障注入例外见[前端检查](../web/README.zh-CN.md#浏览器-fixture)。
失败用例再执行一次用于诊断；即使重跑通过，门禁仍不通过。Playwright 记录首轮，只在失败时保留 trace。固定冒烟和视口 CI 任务都会收集首次失败的诊断附件。

`make test` 默认比较暂存、未暂存和未跟踪源码与 `HEAD` 的差异。
用 `TEST_BASE=<commit>` 纳入上次验证之后已经提交的改动。
[`e2e-coverage.ts`](../web/scripts/e2e-coverage.ts) 中的选择器为已知模块追加浏览器消费者，始终保留 `@smoke` 核心流程。
公共组件、全局样式、fixture、构建／配置改动及未归类源码会选择完整浏览器覆盖。
前端生成产物跟随对应源码的选择范围；只有产物变化时选择完整覆盖。
确认仅改文档时不运行产品检查。只改单元测试时保留冒烟，不追加无关浏览器场景。CI 和构建变更选择保守覆盖。
选择范围、结果、源码标识、二进制 SHA-256 和浏览器耗时记录在 `.vista/acceptance/local-checks/` 下。
自定义文件／grep 筛选使用 `make test e2e`；本地选择器拒绝可能静默移除核心流程或消费者的过滤参数。

桌面保持完整浏览器基线。
手机项目使用明确的响应式覆盖清单，包括多语言布局、触控、拖动、滚动、原生会话滚动与历史分页和弹框几何；与视口无关的持久化及协议恢复只在桌面执行一次。
控件、页面契约、引用回复和后台进程等混合测试文件用 `@responsive` 标记依赖视口的用例，不再整文件重复到手机项目。
数值规则、键盘行为和请求内容保留桌面浏览器断言；专门的触摸用例及布局检查继续在手机横竖屏执行。
本地和 CI 使用同一套分类。
语言识别、偏好保存、本地化控件和请求语言注入保留桌面流程；另有按语言参数化的检查负责页面整体布局、确认明暗主题生效，并在三视口记录二级弹框。
纯状态／协议检查同时通过 Node 和 Go 测试验证，不仅依靠浏览器重复执行。

## GitHub 构建与发布

[`validate.yml`](../.github/workflows/validate.yml) 在推送 `main` 时自动反馈 Go／前端和浏览器冒烟结果。
PR 还对实际受测的合并结果验证受影响的浏览器场景和原生目标。
差异不可用时保守选测；确认仅改文档时不运行产品任务。
`Merge gate` 要求已选任务通过；`Fast CI` 不能单独作为合入或发布证据。
用 `@mobile-only`、`@desktop-only` 在选测前声明适用视口；必测跳过、缺失或重试通过都不算通过。

推送 `build/windows/vMAJOR.MINOR.PATCH` 分支会运行 Windows x86-64 原生检查，无需提交完整发行候选。iOS 真机包和模拟器检查使用 `build/ios/vMAJOR.MINOR.PATCH`；两种分支都不发布版本。

候选验证精确 SHA 和版本，不触发发布。它要求 Go、前端和竞态检查、四个浏览器分片、五个桌面包（Linux x86-64 和 ARM64、Windows x86-64、macOS Intel 和 Apple Silicon）、两份分架构 Android 待签名包和一个待自签 iOS 真机 IPA。移动任务使用同一提交、同一次运行生成的前端。未签名真机 IPA 构建后即可取回用于侧载测试；候选仍须通过模拟器检查并另行完成真机验收。
浏览器分片使用 Linux amd64 候选包解出的可执行文件，不重新构建。
正式候选的 macOS arm64 作业还会构建 iPhoneOS 包并运行 iOS 模拟器检查，不额外申请第二台 Apple Silicon runner。独立 iOS 预览沿用同一组步骤。
Linux 服务检查先于桌面准备执行；托盘和窗口仍需真实桌面验收。
确认是环境预检失败才补跑未完成任务；产品断言失败必须修复，不能靠重跑抹掉。

也可使用独立的 Linux amd64 构建机。在隔离环境准备与工作流一致的 Go 和 Node 版本、JDK 21+、Android 平台 36、Build Tools 37.0.0 和 NDK 28.2.13676358，然后在干净的检出目录执行：

```sh
python3 -B scripts/prepared_inputs.py build --version "$version" --source "$(git rev-parse HEAD)" --archive /path/outside/checkout/inputs.zip
```

把 ZIP 放到已批准的私有中转位置，将短期、只读、无需跳转的 HTTPS 下载地址保存为仓库 secret `VISTA_BUILD_INPUTS_URL`，并在下方触发命令追加 `-f prepared_sha256=<打印的清单 SHA-256>`。不要把地址或签名身份放进触发参数。原生 runner 解包 Linux 和 Windows 产物后执行原有检查；浏览器使用同一份 Linux amd64 可执行文件，Android 校验两份未签名 APK。接收时对比云端独立构建的前端，认证时再逐项与固定清单比对每份文件的哈希。选择外部构建后不会回退为重编。Apple 构建、Android 本地签名、真机验收要求不变；中转 ZIP 不等于已认证发行包。

提交候选，运行通过后保存 `candidate-bundle`：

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

`--sign-mobile` 只在受控本地环境执行，要求 Android Build Tools 37.0.0、支持 ML-DSA 的 JDK，以及含正式密钥库、公开指纹和两份签名沿革的私有目录。口令通过交互或私有标准输入提供，不放在命令行。签名前先核对独立的 Actions 清单、源码提交签名和 APK 输入；正式密钥不进入 CI。发布前保管人需确认加密密钥库、沿革及单独保存的口令可以离机恢复。

`--accept-mobile` 接收 JSON：`source`、`version`、字符串 `run`、布尔值 `offlineRecoveryConfirmed` 和 `targets`。每个目标记录提供给测试者的原文件 `sha256`（IPA 指自签前的下载文件）、`environment`，以及实际完成的 `passed` 项目（名称见 `scripts/ci_mobile.py` 的 `DEVICE_CHECKS`）。不要写入私人设备标识。ARM64 APK 和 IPA 需要真机验收；amd64 APK 需要 Android 11 与 17 模拟器验收。签名发布说明须包含 `The iOS IPA requires your own signing identity.`。仅有 CI 待签名产物不能直接发布。

把 `Vista-Candidate-SHA256: <输出的哈希>` 作为签名注释标签的最后一段，再推标签并发布保存的原包：

```sh
python3 scripts/ci_release.py --publish willvar/vista --source "$source" --version "$version" --output "$bundle"
```

发布核对标签、源码、继承关系和哈希，不构建、不测试、不访问 Actions。
九个附件校验完才公开草稿；中断后可续传同一草稿，不覆盖附件。

## 目标平台应用检查

为目标操作系统构建应用，并在该平台运行应用测试：

```sh
VISTA_TEST_BINARY=/absolute/path/to/vista GOWORK=off go test ./internal/launch -run '^TestNative(Application|ResetPort|WindowsDesktopLauncher)$' -count=1
```

Windows 在 PowerShell 设置对应环境变量，路径使用 `.exe`。也可运行交叉编译的 `go test -c` 测试程序，无需在目标机器安装 Go。测试使用临时配置和模拟模型，覆盖实际应用 Worker、shell／后台工作、取消、启停、重置及崩溃恢复。Windows 桌面启动测试使用独立的 Explorer 同名父进程及浏览器替身，验证启动、再次打开和原生启动错误对话框，不打开用户的浏览器。平台专用测试另行覆盖进程归属和清理。

在 Windows 上，`ci_native.py` 还会测试解包后的桌面和服务程序。`desktop/build.py --test --output <文件>` 构建原生托盘测试。在运行资源管理器的交互式会话中设置 `VISTA_TEST_DESKTOP` 指向独立的桌面可执行文件，再运行该测试。测试覆盖单一图标、隐藏及重新打开同一窗口、原生状态、重启和停止。

交叉编译只证明可编译，模拟端点只证明请求／流行为，不代表真实账号授权或服务商兼容性。

## 容量工具

| 脚本 | 用途 |
| --- | --- |
| [capacity_smoke.mjs](../scripts/capacity_smoke.mjs) | 打开会话与重复轮次的内存回归 |
| [mixed_capacity_smoke.mjs](../scripts/mixed_capacity_smoke.mjs) | shell／MCP／子任务混合，stdio 或 HTTP |
| [slow_sse_capacity_smoke.mjs](../scripts/slow_sse_capacity_smoke.mjs) | 慢事件读取和长回复 |
| [long_output_smoke.mjs](../scripts/long_output_smoke.mjs) | 模型长正文的持久化与读取 |
| [image_capacity_smoke.mjs](../scripts/image_capacity_smoke.mjs) | 并发和重复图片输入，检查历史图片不被自动重发 |
| [image_guard_smoke.mjs](../scripts/image_guard_smoke.mjs) | 50 MiB 原件、Worker 内存中断、原件保留与无重放的文本恢复 |
| [evaluate_mixed_capacity.py](../scripts/evaluate_mixed_capacity.py) | 按明确 cgroup、负载和内存增长条件评估混合负载报告 |

直接运行脚本需要绝对路径的 `VISTA_BIN` 和隔离的 `VISTA_TEST_TMPDIR`；混合／MCP 负载还需要 `VISTA_MCP_FIXTURE`，具体参数见脚本。20 会话负载脚本在隔离配置中显式设置 8 GiB 准入预算和 20 个同时执行，不依赖产品默认值。评估器要求报告对应其指定的 8 GiB cgroup 和负载，不是通用报告校验器。普通 `make test memory`／`capacity` 不创建受限 cgroup，也不证明长期容量保证。

记录二进制 SHA-256／源码提交、平台工具链、参数、失败、Worker 身份、空闲 heap／RSS 及 cgroup 峰值／OOM。比较预热后多个空闲检查点；实测内存准入与 Go 软限制不是系统强制内存上限。浏览器内存单独测量，缓存边界测试本身不能证明浏览器长稳表现。

## 真实模型评测

使用 `make benchmark tb` 运行三个固定的 Terminal-Bench 样本，使用 `make benchmark gaia` 运行 GAIA 验证集任务。单独运行 `make benchmark` 列出可选套件。两者均使用 Harbor 和真实的 Vista 会话 API，独立于 `make test all`，可能产生模型及搜索服务费用。

环境准备、模型凭据、运行命令和结果解读见[评测文档](./benchmarks.zh-CN.md)。
已记录的成绩与分析分别维护在 [Terminal-Bench](./benchmarks/tb.zh-CN.md) 和 [GAIA](./benchmarks/gaia.zh-CN.md) 文档中。
维护的适配器位于 [`benchmarks/harbor/`](../benchmarks/harbor/) 和 [`benchmarks/gaia/`](../benchmarks/gaia/)。

## 专用模型协议

运行 `GOWORK=off go test ./internal/generation ./internal/modelcatalog ./internal/server` 检查生图、生视频和决策接口。
[协议基准](../internal/generation/protocol_fixture_test.go)独立指定模型 ID、路径、查询参数、鉴权头和完整请求体。不符合契约的请求会被拒绝，不会收到预设成功回包；异步任务还检查请求顺序和次数。新增服务商或不同请求格式的模型时补充基准，并更新不支持的输入方式及终态失败用例。[浏览器检查](../web/e2e/generation-tools.spec.ts)在隔离实例中验证连接绑定、运行时提交和原始资源。

这些检查不使用真实凭据。目录元数据和通过的协议用例不代表当前账号有权限、服务可用或能在远端成功推理。

## 生成的服务商基准

[服务商矩阵基准](../scripts/provider_matrix/testdata/catalog.csv)是确定性的目录／路由数据，不是真实服务商报告。生成方式及证据边界见[服务商](./providers.zh-CN.md#协议与验证边界)。

通过前台 `shell` 工具运行测试时，将测试程序的诊断超时设为小于 shell 超时。
例如，用 `timeoutSeconds: 180` 执行 `GOWORK=off go test -timeout=120s ./internal/agent`，让 Go 在 shell 清理进程前打印超时堆栈。
测试套件可能超过前台超时时，使用受管后台工作并读取保存的输出，不增加或移除 shell 的最长时限。

运行 `sh scripts/ci_linux_desktop.sh --target linux/amd64 --version dev`，在隔离的 KDE Wayland 会话验收解包产物（目标架构须匹配本机）。Windows 验收使用 Explorer 托盘。macOS 在 GitHub 的 Aqua 会话运行 `python3 scripts/ci_native.py --target darwin/arm64`（或 Intel 目标）。同一个无 CGO 解包程序必须通过 CLI、服务/Worker、端口恢复和原生桌面检查。

macOS runner 解包后验证应用签名，并经 Launch Services 打开窗口。没有发布凭据时使用临时签名（ad hoc），并用 `syspolicy_check` 确认产物缺少分发信任。带正式版本号的任务若已配置 Developer ID Application 和公证凭据，则验证公证票据。系统策略评估不是对带下载隔离标记的应用点击「仍要打开」；原生检查也不模拟这一操作、菜单栏实操或实际重新登录。
