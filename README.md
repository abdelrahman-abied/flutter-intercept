<p align="center">
  <img src="packages/extension/media/icon.png" width="96" alt="Flutter Intercept icon">
</p>

<h1 align="center">Flutter Intercept</h1>

<p align="center">
  <b>Inspect, pause, edit, block and mock your Flutter app's HTTP traffic, right inside VS Code.</b><br>
  No code in your app. No certificate to install. Just press <b>F5</b>.
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=abdulrahman-obaid.flutter-intercept"><img src="https://img.shields.io/visual-studio-marketplace/v/abdulrahman-obaid.flutter-intercept?label=VS%20Marketplace" alt="VS Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=abdulrahman-obaid.flutter-intercept"><img src="https://img.shields.io/visual-studio-marketplace/i/abdulrahman-obaid.flutter-intercept" alt="Installs"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://github.com/abdelrahman-abied/flutter-intercept/actions/workflows/ci.yml"><img src="https://github.com/abdelrahman-abied/flutter-intercept/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

![Flutter Intercept traffic panel in VS Code](packages/extension/media/screenshots/traffic-dark.png)

## Why Flutter Intercept?

Debugging a Flutter app's network calls usually means a desktop proxy like Charles or Proxyman: configure the
device's proxy, install and trust a certificate, and redo it for every emulator, simulator and phone. Flutter
Intercept skips all of that:

- **Zero setup.** Install the extension and press F5. The traffic panel opens with your requests in it.
- **HTTPS works too.** Nothing to install on the device, simulator or Mac.
- **Your app stays untouched.** No package to add, no code to change. `flutter build` and CI never see it.
- **Works with what you already use:** **Dio**, **package:http** and plain `HttpClient`, so anything built on
  `dart:io`, plus **gRPC** calls from grpc-dart.
- **Every target you debug on:** Android emulators and phones, the iOS simulator, physical iPhones, macOS desktop,
  Flutter Web in Chrome and plain Dart programs.

<table>
  <tr>
    <td width="50%"><img src="packages/extension/media/screenshots/paused-response-dark.png" alt="A paused response with an editable JSON body"><br><sub>Pause a response and edit its JSON before your app sees it.</sub></td>
    <td width="50%"><img src="packages/extension/media/screenshots/mock-this-dark.png" alt="Mock this turns a recorded response into a rule"><br><sub><b>Mock this</b> turns any response into an editable mock.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="packages/extension/media/screenshots/previews-dark.png" alt="An uploaded form with its JSON part, a photo preview and a PDF file"><br><sub>See what an upload really sent: fields, images and files.</sub></td>
    <td width="50%"><img src="packages/extension/media/screenshots/issues-dark.png" alt="Issues lists duplicate requests and N+1 with the line of code"><br><sub><b>Issues</b> finds requests your app could avoid, and the code that sends them.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="packages/extension/media/screenshots/app-errors-dark.png" alt="App errors, each with the request that caused it and the reason"><br><sub><b>App errors</b> says which response broke the app, and why.</sub></td>
    <td width="50%"><img src="packages/extension/media/screenshots/resilience-check-dark.png" alt="Resilience check: which bad answers ended in an app error"><br><sub><b>Resilience check</b> tries bad answers and shows which ones the app can't take.</sub></td>
  </tr>
</table>

It also mocks your app from a Postman or OpenAPI file, plays the server of a WebSocket, shows gRPC calls, slows the network down,
records and replays sessions, checks answers against your models, and runs in CI.

All features, devices, privacy and limits in short: [README of the extension](packages/extension/README.md).
Everything in detail, with a tutorial for each feature: **[Guide](docs/guide/README.md)**.

## Install

| Where | How |
| --- | --- |
| **VS Code** | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=abdulrahman-obaid.flutter-intercept), or `code --install-extension abdulrahman-obaid.flutter-intercept` |
| **Cursor, Windsurf, VSCodium** | [Open VSX](https://open-vsx.org/extension/abdulrahman-obaid/flutter-intercept) |
| **Android Studio 2026.2+, IntelliJ IDEA 2026.2+** (preview) | **Settings → Plugins → Marketplace**, search for **Flutter Intercept**. It needs the Flutter plugin and **Node.js 18+**. The same traffic view, rules, recordings and agent tools: [README of the plugin](packages/intellij/README.md) |
| **CI** | GitHub Action or command line: [README of the CLI](packages/cli/README.md) |

In VS Code it needs the [Dart extension](https://marketplace.visualstudio.com/items?itemName=Dart-Code.dart-code), which VS
Code installs for you.

## Quick start

1. Open your Flutter project in VS Code.
2. Pick a device and press **F5**, as usual.
3. The **Flutter Intercept → Traffic** panel opens at the bottom, and requests appear as your app makes them.
4. Select a request to see its headers and body, then:
   - **Mock this** to answer with your own response;
   - **Block this** to make it fail;
   - **Break on this** to pause matching requests so you can edit them.
5. Click `Intercept: on` in the status bar to turn interception off for your next sessions.

A physical iPhone needs a [one-time setup](docs/guide/devices.md#iphone). No traffic? See
[Troubleshooting](docs/guide/getting-started.md#troubleshooting). AI coding agents can do all this too: GitHub Copilot (agent mode)
picks up the tools by itself, Claude Code, Cursor and other MCP clients connect with **Flutter Intercept: Connect AI Agent**
([more](docs/guide/agents.md)).

## How it works

When you start a debug session, Flutter Intercept launches your app through a small generated entry point
instead of `lib/main.dart`. That entry routes `HttpClient` (and grpc-dart's connections) through a proxy running
inside VS Code, makes the app trust that proxy's certificate, and then calls your real `main()`.

```text
F5 ─► generated entry (.dart_tool/flutter_intercept/) ─► your main()
                │
                └─ HttpClient ─► local proxy in VS Code ─► rules ─► Traffic panel
                                        │
                                        └─► the real server
```

- **Nothing in your project changes.** The entry lives in `.dart_tool/`, which Flutter already ignores in git.
- **The app keeps working if the proxy is unreachable.** Requests go direct, with normal TLS verification.
- **Your traffic stays on your machine.** The proxy listens on `127.0.0.1`, and in a physical iPhone session also on your Mac's
  private network address, protected by a token. See [Security](docs/guide/security.md) and [Limitations](docs/guide/limitations.md).
  To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Documentation

- **[Guide](docs/guide/README.md):** every feature by subject, devices, settings and commands, limitations, security.
- **[Changelog](packages/extension/CHANGELOG.md)**
- **[Development guide](docs/DEVELOPMENT.md):** build, test, repo layout and design docs.

Questions and bugs: [open an issue](https://github.com/abdelrahman-abied/flutter-intercept/issues/new/choose).

## Contributing

Bug reports, device reports and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and
the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © Abdulrahman Obaid
