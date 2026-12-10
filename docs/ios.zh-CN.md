# Vista iOS 应用

[English](./ios.md)

Vista 在 iOS 应用内运行 WebUI 和 Go 服务。会话与设置保存在应用的私有目录中。iOS 可能在后台挂起或终止应用，不应依赖它无人值守运行。这个应用不支持本机 Shell 命令、桌面辅助进程或 MCP 扩展。

## 构建和验证

在安装了 Xcode 和[常规构建依赖](../README.zh-CN.md#从源码构建)的 Mac 上执行：

```sh
make ios-app IOS_SMOKE=1
bash ios/smoke.sh
make ios-app IOS_SDK=iphoneos
```

构建指定版本的真机包时，可向 `make ios-app` 传入 `VERSION=v0.0.2 IOS_SDK=iphoneos`。生成的 `.vista/ios/iphoneos/vista_v0.0.2_ios_arm64.ipa` 内含 `Payload/Vista.app`，适用于 iOS 17.4 及以上的 iPhone 和 iPad。应用标识为 `cn.willvar.vista`；先前预览版属于另一应用，其私有数据不会自动迁移。

IPA 不带 Apple 分发签名或描述文件。先用 `SHA256SUMS` 核对下载的原件，再将它导入 AltStore Classic、Sideloadly 等侧载工具，在自己的电脑上用自己的 Apple 账号为设备签名。后续更新请保持相同的签名团队和实际应用标识；免费个人团队通常每七天需要刷新一次。不要向项目提供账号凭据。

GitHub macOS CI 构建真机包，并用同一份源码单独做模拟器启动和 XCUITest 验证。模拟器通过不等于真机安装、后台挂起、键盘或向外部「文件」提供方保存已经通过。

## 运行边界

- 原生启动界面跟随系统外观。WebUI 挂载并可以绘制后才切换，不等待模型可用。首屏加载失败时可点「重试」。

- UIKit 使用 WKWebView 边到边绘制。WebUI 让控件避开安全区，UIKit 在停靠式键盘出现时调整视图高度。
- Go 服务和 Worker 共用应用进程。Worker 保留已有协议和 Profile 数据隔离，但没有独立的进程内存限制；应用按 iOS 提供的内存余量决定是否接受新工作。
- WebView 通过固定的回环地址 `127.0.0.1:5186` 访问内置界面和原有 HTTP/SSE 接口。原生壳在导航前设置私有 HttpOnly Cookie。应用不开放公共监听，也不提供端口设置或桌面式重启入口。
- 退到后台时关闭本机监听及 HTTP 连接，不关闭 Go 服务。回到前台时在同一地址重开监听，成功后设置新的 Cookie 并恢复 WebUI 事件流，保留当前页面。端口被占用时，请释放端口后点「Retry（重试）」；Vista 不会改用其他端口。
- WebUI 预览中的「下载原件」通过系统「文件」界面保存。
