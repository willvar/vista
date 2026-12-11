# 原生窗口与托盘

[English](./desktop.md)

`vista` 可执行文件自带本机服务、WebUI、CLI，以及 Wails 原生窗口和托盘。窗口和浏览器共用配置、会话、HTTP 接口和事件流。网页不能调用 Vista 的原生 Go 方法。

## 构建与安装

`make build` 构建 `bin/vista`（Windows：`bin/vista.exe`）；`make package` 生成一个压缩包。两者都需要 Python 3。交付产物统一使用 `CGO_ENABLED=0`。macOS 包中的可执行文件位于 `Vista.app/Contents/MacOS/vista`。

在 Windows 11 24H2 及以后版本中，从资源管理器打开 Vista 不会新建控制台。较早的 Windows 版本仍可能短暂显示控制台。从终端调用同一个 `vista.exe` 时，命令行用法不变。

`desktop/windows.rc` 将启动图标（`desktop/launcher.ico`）和应用清单合成资源。常规构建直接使用仓库中的对象文件，不需要 LLVM。如需重新生成，在 `desktop/` 中运行：

```sh
set -eu
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
llvm-rc /FO "$tmp/vista.res" windows.rc
llvm-cvtres /MACHINE:X64 /TIMESTAMP:0 /OUT:icon_windows_amd64.syso "$tmp/vista.res"
llvm-cvtres /MACHINE:ARM64 /TIMESTAMP:0 /OUT:icon_windows_arm64.syso "$tmp/vista.res"
```

| 平台 | 原生窗口需要的运行库 |
| --- | --- |
| Windows | WebView2 运行库 |
| Linux | GTK 3 和 WebKitGTK 4.1（Arch：`gtk3`、`webkit2gtk-4.1`） |
| macOS | 系统自带的 WKWebView |

Linux 桌面模式使用 Wails Purego。构建不需要 GTK/WebKitGTK 开发头文件，服务和 CLI 模式也不依赖图形库。Linux 可执行文件仍需要系统 C 运行库。托盘使用桌面环境的 StatusNotifierItem 面板；没有可用托盘时显示窗口。
Linux 服务继承了用户消息总线但没有继承显示变量时，如果该桌面的托盘可用，托盘进程可以复用该登录会话的显示信息。
更换可执行文件后，新托盘等旧桌面实例释放占用，再接管。

## macOS 上的首次启动

如果下载包采用临时签名（ad hoc）且未经 Apple 公证，发布说明会明确标注。首次打开时，macOS 可能拦截应用。仅当你从 Vista 官方发布页下载，并核对压缩包与 `SHA256SUMS` 一致后，再按 [Apple 官方说明](https://support.apple.com/zh-cn/102445)在「系统设置 → 隐私与安全性 → 仍要打开」中单独允许此应用。不需要关闭整机的安全保护。受管理的 Mac 可能没有这一选项。

## 窗口与服务生命周期

在 macOS、Windows 和 Linux Wayland 下，主窗口标题栏与 WebUI 工作区对话框标题栏使用相同的字号、留白和配色。标志与字标字号同步，窗口按钮沿用对话框关闭键的样式和尺寸。对话框遮罩也会压暗标题栏，不改变窗口操作。拖动留白可移动窗口，右侧按钮用于最小化、最大化或还原、关闭。在 Windows 上，最大化按钮接入系统命中检测以支持贴靠布局；WebUI 上报标题栏布局前，仍保留系统标题栏。macOS 保留左侧的原生红黄绿，与 Vista 标志放在同一行。其他窗口和平台保留原有标题栏。

Vista 保存主窗口的普通尺寸和最大化状态，不把最小化或隐藏到托盘记为下次打开的状态。窗口位置由桌面环境管理。托盘菜单和弹窗跟随桌面窗口的 Vista 语言，不受另一个浏览器标签页影响。

不带参数运行 `vista` 打开窗口，`vista web` 打开浏览器。`vista serve` 在前台运行服务，不打开窗口。图形会话支持托盘时，启动本机服务也会显示托盘图标；无图形界面的服务不受影响。`vista status` 只查询状态。

- 托盘表示本机服务正在运行，不表示窗口打开。关闭窗口不会停止服务，可点击托盘重新打开。服务退出时图标消失。
- **重启**和**停止 Vista 服务**需要确认。托盘不控制由其他构建启动的实例。
- 仅桌面应用的 **设置 → 常规 → 启动与运行** 提供 **登录后启动 Vista**（默认关闭）。它启动服务而不打开窗口。Linux 发布归档不安装应用菜单项；启用登录后启动只创建当前用户的自启动条目。

用户点击的站外 HTTP(S) 链接交给系统浏览器，原生窗口的 WebView 仍只显示本机服务。浏览器和 WebView 各自保存本地偏好。「关于 Vista」的「宿主系统」显示运行服务的系统，「运行环境」显示当前客户端。

在 Linux 桌面端，下载会话附件会打开系统保存对话框，不会弹出空白窗口。如果所选文件名已存在，Vista 会给新文件名加上编号，并提示最终保存位置。内联预览照常打开。

Windows 可执行文件和 `Vista.app` 使用 Triad 启动图标。Linux 裸二进制没有可移植的文件图标；桌面包集成可使用 `desktop/vista.png`。托盘使用[独立于启动图标的图形](./brand.zh-CN.md)，并跟随平台外观。

原生包测试和 macOS 签名验收见[验证](./testing.zh-CN.md)。
