# Native window and tray

[简体中文](./desktop.zh-CN.md)

The `vista` executable includes the local service, WebUI, CLI, and Wails desktop window and tray. The window and browser share the same configuration, conversations, HTTP API and event stream. The page cannot call Vista's native Go methods.

## Build and install

`make build` builds `bin/vista` (Windows: `bin/vista.exe`); `make package` creates one archive. Both use Python 3. All delivery builds use `CGO_ENABLED=0`. macOS packages place the executable at `Vista.app/Contents/MacOS/vista`.

| Platform | Runtime for a native window |
| --- | --- |
| Windows | WebView2 Runtime |
| Linux | GTK 3 and WebKitGTK 4.1 (Arch: `gtk3`, `webkit2gtk-4.1`) |
| macOS | System WKWebView |

Linux desktop mode uses Wails Purego. Building does not need GTK/WebKitGTK headers; service and CLI modes do not require the graphical libraries. The Linux executable still needs the system C runtime. Linux uses the desktop environment's StatusNotifierItem host and shows the window if no tray is usable.
If the Linux service inherits the session bus but not its display, the tray can reuse the login session's display information when that session has a tray host.
After the executable changes, the new tray waits for the old desktop instance to release ownership.

## First launch on macOS

Release notes identify downloads that are signed ad hoc and not notarized by Apple. macOS may block these apps on first launch. If you downloaded Vista from its official release page and verified the archive against `SHA256SUMS`, follow [Apple's instructions to allow this app](https://support.apple.com/en-us/102445) in **System Settings → Privacy & Security → Open Anyway**. Do not change the system-wide security policy. Managed Macs may not offer this option.

## Window and service lifetime

On macOS, Windows, and Linux Wayland, the main window uses the same title size, padding, and colors as the WebUI workspace dialog header. The mark is sized with the title text, and the window buttons match the dialog close button. Modal backdrops dim the title bar without changing window controls. Drag the empty part to move the window; use the buttons on the right to minimize, maximize or restore, and close. On Windows, the maximize button is a native non-client target for Snap Layouts, and the system title bar remains available until the WebUI reports its caption layout. On macOS the system traffic lights remain on the left, in the same row as the Vista mark. Other windows and platforms retain their existing decorations.

Vista remembers the main window’s normal size and maximized state. Minimized or hidden windows reopen like normal windows, and the window manager places them. The tray menu and its dialogs follow the language selected in the desktop window, not a separate browser tab.

Open `vista` without a command to show the window, or `vista web` to open the browser. `vista serve` runs the service in the foreground without opening a window. In a graphical session with tray support, starting the local service also creates a tray icon; a headless service is unaffected. `vista status` only reads the service state.

- The tray represents the running local service, not the window. Closing the window does not stop the service. Click the icon to reopen the window; the icon goes away when the service exits.
- **Restart** and **Stop Vista Service** require confirmation. The tray does not control an instance built from another executable.
- In the desktop app only, **Settings → General → Startup and running** contains **Launch Vista at login** (off by default). It starts the service without opening a window. Linux release archives do not install an application-menu entry; enabling login startup creates a user-owned autostart entry only.

Clicked external HTTP(S) links open in the system browser. The native window keeps the local service in its own WebView. Browser and WebView preferences remain separate. The **Host OS** in About describes the service's system, while **Runtime environment** describes the current client.

On Linux, conversation attachments open the system save dialog without opening an empty window. If the chosen filename already exists, Vista saves the new file under a numbered name and reports where it was saved. Inline previews still open normally.

The Windows executable and `Vista.app` use the Triad launcher icon. The macOS bundle and Linux package integrations use `desktop/vista.png`; a bare Linux binary has no portable file icon. For the Windows icon resource, render `web/src/brand/mark-light.svg` at 64, 48, 32 and 24 px, and `small-light.svg` at 16 px. Combine the PNGs into one ICO with ImageMagick, then use `llvm-rc` with one `ICON` entry and `llvm-cvtres` for X64 and ARM64. The tray has [separate appearance-aware icons](brand.md).

See [verification](./testing.md) for native archive tests and macOS signing checks.
