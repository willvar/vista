# Vista on Android (preview)

[简体中文](./android.zh-CN.md)

Open the app to start Vista on the device and show its existing WebUI. Allow notifications to return to Vista or stop it from the notification shade. Leaving the app does not stop the service. Android can still terminate the app; open it again to restart the service. Conversations and settings are stored in the app's private files. This preview does not import another installation's data or bundle a model.

## Build

On a Linux x86-64 build host, install the [usual Vista build prerequisites](../README.md#build-from-source), Python 3, a JDK (17 or later), Android SDK Platform 36, Build Tools 36.0.0, and NDK 28.2.13676358. Set `ANDROID_HOME` to the SDK root.

```sh
make android-apk
```

The installable preview is `.vista/android/Vista-Android-preview.apk` (Android 11 or later, ARM64 or x86-64). It is signed with a local preview key stored alongside it; keep `preview.p12` private and reuse it for local updates. This target does not change the desktop build or publish a release.

## Runtime boundaries

- The native startup view follows the system appearance. It stays visible until the mounted WebUI can draw, without waiting for model availability. If the first page fails to load, tap **Retry**.

- A native Android Activity hosts the system WebView. The WebView draws each page behind the transparent system bars. The host resizes for the keyboard and passes the remaining system bar and cutout insets to the WebUI so controls avoid them only once.
- The foreground service launches the NDK-built Go executable installed from the APK. Its private stdin pipe signals shutdown; it reads the bound port and session token from stdout.
- The Android build uses the existing C SQLite dependency through Bionic, with FTS5 and the same database schema. Desktop builds still use the pure-Go driver.
- The app always binds `127.0.0.1:5186`, with a fresh token on each start. The WebView uses the existing HTTP/SSE API and authenticates with an HttpOnly cookie. It only loads resources on that origin; user-initiated external links open outside it.
- Android owns the service lifecycle. The app has no port setting or desktop-style restart control. If the port is in use, free it and tap **Retry**; Vista does not choose a different port. To stop a running service, use its notification.
- WebUI file inputs use Android's system picker and read only the selected files. Sharing text, a link, images, or a PDF from another app adds it to a Vista draft without sending it; a current conversation offers a choice of draft. Download original in the preview opens the system save picker. Host shell and local extensions are limited to the Android app's permissions and executables.
