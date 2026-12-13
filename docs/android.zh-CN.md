# Android 上的 Vista

[English](./android.md)

打开应用即在本机启动 Vista，并显示既有的 WebUI。允许通知后，可从通知栏返回 Vista 或停止服务。离开界面不会停止服务；Android 仍可能结束应用，重新打开即可启动服务。会话与设置保存在应用私有目录。应用不导入其他实例的数据，也不内置模型。

Vista 使用设备上的 Android System WebView，不内置浏览器引擎。最低系统为 Android 11，但出厂的 WebView 可能太旧，无法显示 Vista。如收到提示，请通过设备的应用商店或系统更新，更新或启用 WebView，然后重新打开 Vista。无需卸载 Vista 或清除数据。

## 构建

在 Linux x86-64 构建主机上安装[常规 Vista 构建依赖](../README.zh-CN.md#从源码构建)、Python 3、JDK（17 或以上）、Android SDK Platform 36、Build Tools 37.0.0 和 NDK 28.2.13676358。将 `ANDROID_HOME` 指向 SDK 根目录。

```sh
make android-apk
```

大多数手机和平板安装发布页的 `android_arm64.apk`；只有 x86-64 设备或模拟器选 `android_amd64.apk`。两者都是独立安装包，最低 Android 11，使用相同应用标识 `cn.willvar.vista` 和正式签名身份。旧 `io.github.willvar.vista` 预览属于不同应用，安装新版不会迁移或删除旧数据。不要在同一设备上同时启动二者的本地服务。

源码构建时，`make android-apk` 在 `.vista/android/dev/` 生成两份开发签名包。指定版本（例如 `make android-apk VERSION=v0.0.2`）只在 `.vista/android/unsigned/` 输出已对齐的**待签名输入**。正式包另外用 v2、v3 和 v3.2 签名；Android 11–16 做经典验签，Android 17 及以上支持混合签名。请用 `SHA256SUMS` 和[公开证书指纹](../scripts/ci_mobile.py)核对下载。开发签名安装不能用正式密钥直接覆盖升级。

## 运行边界

- 原生启动界面跟随系统外观。WebUI 挂载并可以绘制后才切换，不等待模型可用。首屏加载失败时可点「重试」。

- 原生 Android Activity 使用系统 WebView 显示界面。WebView 将当前页面绘制到透明系统栏下方。原生宿主避让键盘，把尚未避让的系统栏和屏幕缺口安全区交给 WebUI，避免控件重复留白。
- 前台服务启动从 APK 安装的、使用 NDK 构建的 Go 可执行文件。它用私有 stdin 管道通知退出，从 stdout 读取监听端口与会话令牌。
- Android 构建通过 Bionic 使用项目已有的 C SQLite 依赖，保留 FTS5 和同一套数据库结构；桌面仍用纯 Go 驱动。
- 应用固定监听 `127.0.0.1:5186`，每次启动生成新令牌。WebView 沿用现有的 HTTP/SSE 接口，并通过 HttpOnly Cookie 认证。它仅加载该地址的资源；用户主动打开的外部链接交给其他应用。
- Android 管理服务生命周期。应用不提供端口设置或桌面式重启入口。端口被占用时，请释放端口后点「重试」；Vista 不会改用其他端口。可从通知栏停止正在运行的服务。
- Android 分享入口按文件提供方声明的长度核验内容；没有声明长度的流保留 50 MiB 安全上限。分享文本还受系统进程间通信限制。
- WebUI 的文件输入使用 Android 系统选择器，仅能读取用户选中的文件。从其他应用分享文字、链接、图片或 PDF 可加入 Vista 草稿，不会自动发送；若有当前会话，可选择加入哪个草稿。预览里的「下载原件」会打开系统保存界面。Shell 和本地扩展受 Android 应用权限与可执行文件的限制。
