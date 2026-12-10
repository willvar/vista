# Vista on iOS

[简体中文](./ios.zh-CN.md)

Vista runs its WebUI and Go service inside the iOS app. Conversations and settings are stored in the app's private directory. iOS can suspend or terminate the app in the background; do not rely on it for unattended execution. Local shell commands, desktop helper processes, and MCP extensions are not available in this app.

## Build and test

On a Mac with Xcode and the [usual build prerequisites](../README.md#build-from-source), run:

```sh
make ios-app IOS_SMOKE=1
bash ios/smoke.sh
make ios-app IOS_SDK=iphoneos
```

For a versioned device build, pass e.g. `VERSION=v0.0.2 IOS_SDK=iphoneos` to `make ios-app`. The `.vista/ios/iphoneos/vista_v0.0.2_ios_arm64.ipa` contains `Payload/Vista.app` for iPhone and iPad (iOS 17.4 or later). Its bundle ID is `cn.willvar.vista`; the earlier preview has a different app identity and its private data is not automatically transferred.

The IPA has no Apple distribution signature or provisioning profile. Verify the downloaded file against `SHA256SUMS` before importing it into a sideloading tool such as AltStore Classic or Sideloadly. Sign on your own computer for your device using your own Apple Account. For updates, use the same signing team and effective bundle ID; a free Personal Team normally requires refreshing every seven days. Do not send credentials to the project.

GitHub macOS CI builds the device package and runs the separate simulator smoke and XCUITest checks against the same source. A simulator pass does not establish physical-device installation, suspension, keyboard handling, or saving through an external Files provider.

## Runtime boundaries

- The native startup view follows the system appearance. It stays visible until the mounted WebUI can draw, without waiting for model availability. If the first page fails to load, tap **Retry**.

- UIKit hosts WKWebView edge to edge, with the WebUI keeping controls in the safe area and UIKit resizing the view for the docked keyboard.
- The Go service and Workers run in the app process. Workers preserve the existing protocol and Profile storage scope, but do not have independent process memory limits. The app uses iOS memory headroom for admission.
- The WebView accesses the embedded frontend and existing HTTP/SSE API at the fixed `127.0.0.1:5186` loopback address. The native host installs the private HttpOnly cookie before navigation. The app has no public listener, port setting, or desktop restart control.
- On backgrounding, the app closes the listener and its HTTP connections without shutting down the Go service. On foreground activation, it rebinds the same address and installs a fresh cookie before the WebUI resumes; the page stays open if rebinding succeeds. If the port is in use, free it and tap **Retry**; Vista does not choose a different port.
- Download original in the WebUI preview saves through the system Files picker.
