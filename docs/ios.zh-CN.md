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

受影响的 PR 会运行 **Vista validation** 工作流中的 **iOS preview** 检查。它不需要 Apple 签名凭据即可跑模拟器，用 XCUITest 手势在 WKWebView 中检查滚动接管和回到最新，并把未签名的 ARM64 应用保存为工作流产物；这不是 App Store 发布，也不是可直接安装的 IPA。

真机包位于 `.vista/ios/iphoneos/Vista.app`，最低系统为 iOS 17.4。要装到 iPhone 上，需要与应用和设备匹配的 Apple 开发签名及描述文件，或已签名的分发包。不要把签名凭据放入仓库。模拟器不能验证真机上的键盘、文件选择、后台挂起或内存限制。

## 运行边界

- 原生启动界面跟随系统外观。WebUI 挂载并可以绘制后才切换，不等待模型可用。首屏加载失败时可点「重试」。

- UIKit 使用 WKWebView 边到边绘制。WebUI 让控件避开安全区，UIKit 在停靠式键盘出现时调整视图高度。
- Go 服务和 Worker 共用应用进程。Worker 保留已有协议和 Profile 数据隔离，但没有独立的进程内存限制；应用按 iOS 提供的内存余量决定是否接受新工作。
- WebView 通过固定的回环地址 `127.0.0.1:5186` 访问内置界面和原有 HTTP/SSE 接口。原生壳在导航前设置私有 HttpOnly Cookie。应用不开放公共监听，也不提供端口设置或桌面式重启入口。
- 退到后台时关闭本机监听及 HTTP 连接，不关闭 Go 服务。回到前台时在同一地址重开监听，成功后设置新的 Cookie 并恢复 WebUI 事件流，保留当前页面。端口被占用时，请释放端口后点「Retry（重试）」；Vista 不会改用其他端口。
- WebUI 预览中的「下载原件」通过系统「文件」界面保存。
