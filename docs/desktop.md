# Native window and tray

[简体中文](./desktop.zh-CN.md)

The `vista` executable includes the local service, WebUI, CLI, and Wails desktop window and tray. The window and browser share the same configuration, conversations, HTTP API and event stream. The page cannot call Vista's native Go methods.

## Build and install

`make build` builds `bin/vista` (Windows: `bin/vista.exe`); `make package` creates one archive. Both use Python 3. The desktop executables use `CGO_ENABLED=0`. macOS packages place the executable at `Vista.app/Contents/MacOS/vista`.

On Windows 11 24H2 and later, opening Vista from Explorer does not allocate a console. Earlier Windows versions may briefly show one. The same `vista.exe` still works as a console application when invoked from a terminal.

`desktop/windows.rc` combines the launcher icon (`desktop/launcher.ico`) and application manifest. Normal builds use the checked-in resource objects without LLVM. To regenerate both objects from `desktop/`:

```sh
set -eu
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
llvm-rc /FO "$tmp/vista.res" windows.rc
llvm-cvtres /MACHINE:X64 /TIMESTAMP:0 /OUT:icon_windows_amd64.syso "$tmp/vista.res"
llvm-cvtres /MACHINE:ARM64 /TIMESTAMP:0 /OUT:icon_windows_arm64.syso "$tmp/vista.res"
```

| Platform | Runtime for a native window |
| --- | --- |
| Windows | WebView2 Runtime |
| Linux | GTK 3 and WebKitGTK 4.1 (Arch: `gtk3`, `webkit2gtk-4.1`) |
| macOS | System WKWebView |

Linux desktop mode uses Wails Purego. Building does not need GTK/WebKitGTK headers; service and CLI modes do not require the graphical libraries. The Linux executable still needs the system C runtime. Linux uses the desktop environment's StatusNotifierItem host and shows the window if no tray is usable.
If the Linux service inherits the session bus but not its display, the tray can reuse the login session's display and session type when that session has a tray host. The desktop chooses its display backend at launch unless the caller explicitly sets `GDK_BACKEND`.
After the executable changes, the new tray waits for the old desktop instance to release ownership.

## First launch on macOS

A locally built `Vista.app` is not notarized by Apple. If macOS blocks it on first launch, confirm that you built it from source you trust, then follow [Apple’s instructions to allow this app](https://support.apple.com/en-us/102445) in **System Settings → Privacy & Security → Open Anyway**. Do not change the system-wide security policy. Managed Macs may not offer this option.

## Window and service lifetime

On macOS, Windows, and Linux (Wayland, XWayland, and X11), the main window’s title bar follows the WebUI’s workspace dialog style. Drag an empty part of the title bar to move the window. Windows and Linux place the window controls on the right; macOS keeps the system traffic lights on the left. On Windows, the maximize button supports Snap Layouts, and the system title bar remains available until the WebUI supplies its caption layout. On Linux, GTK draws the title bar and handles window gestures. Other windows keep their existing decorations.

Vista remembers the main window’s normal size and maximized state. Minimized or hidden windows reopen like normal windows, and the window manager places them. The tray menu and its dialogs follow the language selected in the desktop window, not a separate browser tab.

Open `vista` without a command to show the window, or `vista web` to open the browser. `vista serve` runs the service in the foreground without opening a window. In a graphical session with tray support, starting the local service also creates a tray icon; a headless service is unaffected. `vista status` only reads the service state.

- The tray represents the running local service, not the window. Closing the window does not stop the service. Click the icon to reopen the window; the icon goes away when the service exits.
- **Restart** and **Stop Vista Service** require confirmation. The tray does not control an instance built from another executable.
- In the desktop app only, **Settings → General → Startup and running** contains **Launch Vista at login** (off by default). It starts the service without opening a window. Linux archives do not install an application-menu entry; enabling login startup creates a user-owned autostart entry only.

Clicked external HTTP(S) links open in the system browser. The native window keeps the local service in its own WebView. Browser and WebView preferences remain separate. The **Host OS** in About describes the service's system, while **Runtime environment** describes the current client.

The desktop window renders ordinary and interactive HTML replies inside the conversation. Partial interactive replies show a static preview until the reply is complete. If a reply preview cannot load, its text remains readable.

On Linux, conversation attachments open the system save dialog without opening an empty window. If the chosen filename already exists, Vista saves the new file under a numbered name and reports where it was saved. Inline previews still open normally.

The Windows executable and `Vista.app` use the Triad launcher icon. A bare Linux executable has no portable file icon; desktop package integrations can use `desktop/vista.png`. Tray icons are [separate from the launcher icon](./brand.md) and follow the desktop app’s appearance setting.

See [verification](./testing.md) for native archive tests and macOS signing checks.
