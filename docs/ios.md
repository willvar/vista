# Vista on iOS

[简体中文](./ios.zh-CN.md)

Vista runs its WebUI and Go service inside the iOS app. Conversations and settings are stored in the app's private directory. iOS can suspend or terminate the app in the background; do not rely on it for unattended execution. Local shell commands, desktop helper processes, and MCP extensions (including remote HTTP MCP servers) are not available in this app.

## Build and test

On a Mac with Xcode and the [usual build prerequisites](../README.md#build-from-source), run:

```sh
make ios-app IOS_SMOKE=1
bash ios/smoke.sh
make ios-app IOS_SDK=iphoneos
```

`make ios-app IOS_SDK=iphoneos` builds `.vista/ios/iphoneos/vista_dev_ios_arm64.ipa` for iPhone and iPad on iOS 17.4 or later, containing `Payload/Vista.app`. Record the full Git commit used to build it. Its bundle ID is `cn.willvar.vista`; the older preview has a different app identity and its private data does not transfer automatically.

The IPA has no Apple distribution signature or provisioning profile. Check it against the SHA-256 printed at build time before importing it into a sideloading tool such as AltStore Classic or Sideloadly. Sign it for your device with your own Apple Account. Keep the same team and effective bundle ID for updates; a free Personal Team normally requires refreshing the signature every seven days. Do not send credentials to the project.

## Runtime boundaries

- The native startup view follows the system appearance. It stays visible until the mounted WebUI can draw, without waiting for model availability. If the first page fails to load, tap **Retry**.

- UIKit hosts WKWebView edge to edge, with the WebUI keeping controls in the safe area and UIKit resizing the view for the docked keyboard.
- The Go service and Workers run in the app process. Workers preserve the existing protocol and Profile storage scope, but do not have independent process memory limits. The app uses iOS memory headroom for admission.
- The WebView accesses the embedded frontend and existing HTTP/SSE API at the fixed `127.0.0.1:5186` loopback address. The native host installs the private HttpOnly cookie before navigation. The app has no public listener, port setting, or desktop restart control.
- On backgrounding, the app closes the listener and its HTTP connections without shutting down the Go service. On foreground activation, it rebinds the same address and installs a fresh cookie before the WebUI resumes; the page stays open if rebinding succeeds. If the port is in use, free it and tap **Retry**; Vista does not choose a different port.
- Scheduled tasks may miss their planned time while the device is locked or Vista is suspended. Catch-up follows the existing schedule rules and does not wake the app. Use a Vista service that stays running for unattended work.
- To connect to a model or storage service on your local network, keep Vista in the foreground and allow access when iOS asks. If you previously denied it, turn on Local Network for Vista under Settings → Privacy & Security, then try the connection again.
- Download original in the WebUI preview saves through the system Files picker.
