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

The **iOS preview** check in **Vista validation** runs these checks on affected pull requests. It exercises the simulator without Apple signing secrets, including scroll ownership and jump-to-latest in a WKWebView with XCUITest gestures, and packages the unsigned ARM64 app as a workflow artifact. This is not an App Store release or an installable IPA.

The device build is `.vista/ios/iphoneos/Vista.app` and targets iOS 17.4 or later. Running it on an iPhone requires Apple development signing and a provisioning profile for this bundle and device, or a signed distribution build. Do not include signing material in the repository. Simulator checks cannot verify a physical device's keyboard, document picker, suspension, or memory limits.

## Runtime boundaries

- The native startup view follows the system appearance. It stays visible until the mounted WebUI can draw, without waiting for model availability. If the first page fails to load, tap **Retry**.

- UIKit hosts WKWebView edge to edge, with the WebUI keeping controls in the safe area and UIKit resizing the view for the docked keyboard.
- The Go service and Workers run in the app process. Workers preserve the existing protocol and Profile storage scope, but do not have independent process memory limits. The app uses iOS memory headroom for admission.
- The WebView accesses the embedded frontend and existing HTTP/SSE API at the fixed `127.0.0.1:5186` loopback address. The native host installs the private HttpOnly cookie before navigation. The app has no public listener, port setting, or desktop restart control.
- On backgrounding, the app closes the listener and its HTTP connections without shutting down the Go service. On foreground activation, it rebinds the same address and installs a fresh cookie before the WebUI resumes; the page stays open if rebinding succeeds. If the port is in use, free it and tap **Retry**; Vista does not choose a different port.
- Download original in the WebUI preview saves through the system Files picker.
