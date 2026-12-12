# Vista

[简体中文](./README.zh-CN.md)

<img src="./web/src/brand/mark-light.svg" alt="Vista" width="80" height="80">

![Vista desktop interface comparing Samsung Galaxy S26 Ultra, OnePlus 15, and iPhone Pro Max for gaming in the US](./docs/assets/vista-hero.png)

Vista is a general-purpose AI agent with a web interface. Describe a goal and give it relevant files or links. It works with a model you connect and can use tools to search the web, work with files, and deliver results. Conversation history is stored where Vista runs.

## Getting started

Check [GitHub Releases](https://github.com/willvar/vista/releases) for downloads and known limitations for your version.

- **Desktop:** Choose the download that matches your system: Linux or Windows (x64 or ARM64), or macOS (Intel or Apple silicon).
- **Mobile:** See the [Android APK](./docs/android.md) and [iOS app package](./docs/ios.md) instructions. The iOS package requires signing before installation. App capabilities differ by platform.

If no matching download is available, see [building from source](#build-from-source).

Each desktop archive contains one Vista executable with the service, WebUI, CLI, native window and tray. Double-click `vista` (`vista.exe` on Windows, `Vista.app` on macOS) to open the [desktop window](./docs/desktop.md). With a tray available, closing the window hides it and leaves the service running.

If the release notes say the macOS app is not notarized, see [first launch on macOS](./docs/desktop.md#first-launch-on-macos).

| Command | What it does |
| --- | --- |
| `vista` | Start or reuse the service and open the desktop |
| `vista web` | Start or reuse the service and open the default browser |
| `vista serve` | Run the service in the foreground without opening an interface |
| `vista status` | Show the service state without starting it |
| `vista stop` / `vista restart` | Stop or restart the desktop service, keeping history |
| `vista --help` | Show command help |

On macOS, the command-line executable is `Vista.app/Contents/MacOS/vista`. If opening the browser fails, `vista web` still prints the address. Desktop and browser launches bind a new service to loopback by default; reusing a service keeps its listener. Standalone `vista serve` listens on all IPv4 interfaces by default; set `VISTA_HOST` to restrict the bind address. For network access, configure access control and HTTPS in your deployment or reverse proxy.

Replacing the desktop executable does not delete the configuration or history. Follow the [upgrade and backup instructions](./docs/process-lifecycle.md#upgrading-and-restoring-an-older-version) before changing versions.

Connect a model provider in Settings before sending the first message. Supported models depend on the connected service and account.

Closing the browser does not stop work. Closing a conversation stops its Worker and managed background work, while retaining its history; deleting it also removes its associated data. Restarting Vista records unfinished operations as interrupted and does not replay their side effects.

About Vista provides service restart and port settings. Restart keeps conversations and the current port, and resumes eligible agent tasks from saved context. Managed background processes stop. See [service controls](./docs/product.md#about-vista-and-service-controls) for details.

## Build from source

Building requires Go 1.26.1 or later, Node.js with native TypeScript support, npm, Python 3, and Make. From the repository root:

```sh
make build
./bin/vista web
```

`make build` builds and embeds the frontend with version `dev`; use `make build VERSION=v0.1.0` for a release version. Development rules are in [AGENTS.md](./AGENTS.md); build checks and test commands are in [verification](./docs/testing.md).

See the [desktop runtime requirements](./docs/desktop.md#build-and-install) for opening the native window.

## Configuration and state directories

Settings manages service connections, model web access, MCP, global instructions, skills, and resource storage.

On desktop hosts, configuration and conversations use these directories, with runtime data in `state/`. The Android and iOS apps keep their configuration and conversations in app-private storage.

| Platform | Configuration root |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/vista`, or `~/.config/vista` when unset |
| Windows | `%APPDATA%/vista` |
| macOS | `~/Library/Application Support/vista` |

The directory includes settings, plaintext credentials, global `AGENTS.md` instructions, and skills. Keep it private. See [configuration editing](./docs/product.md#configuration-editing) for file formats and upgrades, and [configuration storage](./docs/architecture.md#unified-configuration-storage) for technical contracts.

## Conversations and resources

Conversations have no fixed working directory. Provide relevant paths in the task. Different conversations share the real filesystem: editing or withdrawing a message rolls back conversation context only, keeping file changes and other tool side effects.

Closing a conversation keeps its attachments. After deleting the last conversation that uses an attachment, its original file becomes eligible for manual cleanup in Settings. See [resources](./docs/resources.md).

Vista can compact long conversations automatically after a model reports a context limit, or manually while idle. See [context compaction](./docs/context-compaction.md).

## Documentation

- [Product scope and audience](./docs/product.md)
- [Brand assets](./docs/brand.md)
- [Architecture and runtime contracts](./docs/architecture.md)
- [Provider routing and model metadata](./docs/providers.md)
- Advanced configuration: [network and proxies](./docs/network.md), [prompt caching](./docs/prompt-caching.md)
- [Worker and background process lifecycle](./docs/process-lifecycle.md)
- [Test goals and capacity measurement](./docs/testing.md)
- [Benchmarks: setup and results](./docs/benchmarks.md)
- [Frontend, internationalization, and browser checks](./web/README.md)
- [Context compaction](./docs/context-compaction.md), [resources](./docs/resources.md), and [conversation rollback](./docs/message-revert.md)

## License

Vista's original code and documentation are licensed under the [MIT License](./LICENSE). Third-party components retain their own licenses and copyrights; the complete [license and attribution notices](./licenses/NOTICE) are included in distribution archives and available at `/licenses` on the running service.
