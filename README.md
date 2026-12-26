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
- **HTTPS just works.** Nothing to install on the device, simulator or Mac.
- **Your app stays untouched.** No package to add, no code to change. `flutter build` and CI never see it.
- **Works with what you already use:** **Dio**, **package:http** and plain `HttpClient`, so anything built on
  `dart:io`, plus **gRPC** calls from grpc-dart.
- **Every target you debug on:** Android emulators and phones, the iOS simulator, physical iPhones, macOS desktop
  and plain Dart programs.

## Features

| | |
| --- | --- |
| **Live traffic** | Method, status, host, path, timing, size. Filter by URL, method, status class or paused only. |
| **Request and response details** | Headers and bodies, with gzip/deflate/br decoded and a collapsible JSON tree. Previews for images, SVG, PDF pages and uploaded forms; open or save any body. **Decode** reads a JWT. |
| **Breakpoints** | Pause a request before it's sent or a response before your app gets it. Edit it, then resume or abort. |
| **Mock** | Answer a request with your own status, headers, body and delay, without calling the server. |
| **Mock from a collection** | No test server? Point it at a Postman collection, OpenAPI 3 or Swagger 2.0 file (JSON or YAML), Insomnia (v4 / v5) or a Bruno folder (`bruno.json`) and requests are answered from saved examples, chosen by query or request body, with `{{$random…}}` made-up values. Pick which example answers; your changes stay yours until you save them for the team. |
| **Collections that remember** | `POST` adds, `GET` lists and reads, `PUT` / `PATCH` change and `DELETE` removes — found automatically for REST resources. Inspect or edit records in **Data**, **Reset data**, or save named snapshots in the repo (secrets blanked) to share a scenario. |
| **Fake backend from traffic** | One click turns a session or a recording into a working, remembering collection (credentials removed, personal data replaced by default). Real traffic is also checked against linked collections so out-of-date examples offer **Update example** with a diff preview. |
| **Sign-in simulation** | Turn on **Sign-in** on a collection with a login request: any login is accepted (no password read or kept), fresh expiring tokens are issued, protected requests answer `401` without one, refresh and logout work, and **Sign everyone out** tests token refresh. |
| **Block** | Fail a request with a connection reset or an error status. |
| **One-click rules** | **Mock this**, **Block this** and **Break on this** on any recorded request. |
| **Where did it come from?** | Each request shows the line of your code that made it. **Open source** jumps there. |
| **Find waste** | **Issues** lists duplicate requests and N+1 (one request per item of a list), what they cost and the line of code that sends them. |
| **App errors** | The errors your app didn't catch, each with the response that caused it: "`name` is null in this response, the app expects String". |
| **Resilience check** | Gives the app bad answers on purpose (500, 401, offline, empty, null fields) and shows which ones it can't take. |
| **Compare** | Two requests side by side in the editor's diff, secrets hidden. |
| **Open HAR files** | Traffic from Chrome, Charles or a teammate in the same view: filter, compare with live requests, mock. |
| **Copy and resend** | Copy as cURL, Dart http or Dio (gRPC calls: grpcurl). Resend a request, or edit it first. |
| **Bad networks** | Offline, Slow 3G, Flaky or custom, for your app only. Throttle and fault rules per endpoint. |
| **Search** | `m:POST s:4xx body:"token" src:login_page.dart` and friends. |
| **Model check** | Each JSON response is checked against your json_serializable / freezed models; fields that would crash `fromJson` are flagged in your model file. |
| **Break a field** | Make a field null, remove it or change it in real responses to reproduce crashes. |
| **Generate code** | Dart models and fixture tests from recorded traffic. |
| **gRPC** | grpc-dart calls with their method, gRPC status, trailers and every message, decoded with your app's own generated `*.pb.dart` code (no `.proto` needed, but `.proto` files in the workspace are read too). Pause and edit each message and the final status, change fields in responses, rewrite metadata and trailers, script them, send them to another server, resend them (edited or not), mock, block, fail or slow them down, and record, replay and diff them. Copy any call as a `grpcurl` command. Flutter Web's gRPC-Web calls show as gRPC calls too. gRPC over TLS is listed undecrypted unless the app trusts the CA in debug builds, or you let an iOS simulator trust it for the session (opt-in). |
| **Web, WebSockets, SSE, GraphQL** | Flutter Web on Chrome (with CORS help), WebSocket messages (send, pause, edit, drop), SSE events, GraphQL operation names. |
| **Native clients** | cupertino_http / cronet_http requests listed read-only; a warning for background isolates. |
| **Team rules & scenarios** | Rules shared through the repo (with an approval gate), sequences like "500 then 200", expire-token tests, auth-flow timelines. |
| **Record & replay** | Save traffic, replay it as mocks (offline demos), diff two recordings; Map Remote, rewrites, upstream proxy. |
| **Rules** | Glob or `/regex/` URL matching plus method. First match wins. Saved per workspace. |
| **Theme-aware** | Follows your VS Code theme: light, dark and high contrast. |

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

## Install

Install **Flutter Intercept** from the
[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=abdulrahman-obaid.flutter-intercept),
or from the command line:

```bash
code --install-extension abdulrahman-obaid.flutter-intercept
```

It needs the [Dart extension](https://marketplace.visualstudio.com/items?itemName=Dart-Code.dart-code), which VS
Code installs for you.

### Android Studio and IntelliJ IDEA (preview)

A plugin for Android Studio 2026.2+ and IntelliJ IDEA with the Flutter plugin brings the same traffic view, rules,
recordings and agent tools. It needs **Node.js 18+** on your machine. Build it from this repository for now
([packages/intellij](packages/intellij/README.md)); JetBrains Marketplace publishing comes with the first release.

## Quick start

1. Open your Flutter project in VS Code.
2. Pick a device and press **F5**, as usual.
3. The **Flutter Intercept → Traffic** panel opens at the bottom, and requests appear as your app makes them.
4. Select a request to see its headers and body, then:
   - **Mock this** to answer with your own response;
   - **Block this** to make it fail;
   - **Break on this** to pause matching requests so you can edit them.
5. Click `Intercept: on` in the status bar to turn interception off for your next sessions.

For a step-by-step walkthrough of every feature, see the
[tutorials](packages/extension/README.md#tutorials).

## Works with AI agents

AI coding agents can drive Flutter Intercept too: GitHub Copilot (agent mode), Claude Code, Cursor, or any MCP
client. They can:
- launch your app and wait for a request, then check exactly what was sent;
- mock a 500, an empty list or a slow response to test error states;
- pause and edit live traffic;
- clean up the rules they added.

Copilot picks up the tools automatically. Other clients connect with **Flutter Intercept: Connect AI Agent**.

You stay in control:
- changes need your confirmation;
- access can be made read-only or turned off;
- secrets are redacted in everything agents read.

See [Use with AI agents](packages/extension/README.md#use-with-ai-agents).

## Supported targets

| Target | Setup |
| --- | --- |
| Android emulator | None. |
| Android phone (adb) | None. Flutter Intercept runs `adb reverse` for you and removes it afterwards. |
| iOS simulator | None. |
| macOS desktop | None, if your app already has the network client entitlement. |
| Plain Dart programs | None. |
| Physical iPhone | One-time setup: signing team, same Wi-Fi as your Mac. See the [iPhone guide](packages/extension/README.md#iphone). |
| Flutter web | None for Chrome started by the debug session. See [Flutter Web](packages/extension/README.md#flutter-web). |

Hot reload, hot restart, flavors and profile mode keep working. Release launches are never intercepted.

gRPC calls are intercepted on the same targets, except plain Dart programs (verified on the Android emulator, the
iOS simulator and macOS). On Flutter Web, gRPC-Web calls are shown as gRPC calls.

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

## Privacy and security

- **Your traffic stays on your machine.** The proxy listens on `127.0.0.1` and only forwards requests to the
  servers your app was already calling. Nothing goes to any other service.
- **The only exception is a physical iPhone session.** The proxy then also listens on your Mac's private network
  address. That listener needs a secret token for each session, accepts only your phone, refuses requests aimed
  at your Mac, and closes when the session ends.
- **No certificate is installed anywhere** unless you opt in for an iOS simulator. Your app trusts one certificate
  authority, created for your installation alone, and only during intercepted debug sessions.
- **Opt-in iOS simulator trust is scoped and undone.** With `flutterIntercept.grpc.trustOnSimulator` (user settings
  only), the simulator trusts that one certificate while your session runs. Exactly that certificate is removed when
  the session ends or the setting goes off (after a crash, at the next start). Physical devices, Android and macOS
  are never changed.
- **The real server's certificate is still checked.** A bad certificate upstream still fails.
- **gRPC over TLS isn't decrypted by default.** It's listed as an encrypted connection; only hosts you list in
  `flutterIntercept.grpc.decryptHosts`, for apps that already trust the CA in debug builds, are decrypted, or every
  host while all sessions run on simulators that trust the CA (hosts the app pins are passed through).

Read the full [security notes](packages/extension/README.md#security). To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## Limitations

These aren't intercepted:

- Flutter web on the `web-server` device (Chrome started by the debug session works).
- Native HTTP stacks such as `cronet_http` and `cupertino_http`: listed read-only, and routed through the proxy only
  on Android emulators with `flutterIntercept.nativeClients: "proxy"`.
- Background isolates in profile mode and `Isolate.spawnUri` (debug-mode `compute` / `Isolate.run` /
  `Isolate.spawn` are intercepted) — a warning tells you.
- Apps that wrap their code in their own `HttpOverrides` zone or use a custom `connectionFactory` — a warning names
  the host.
- gRPC from obfuscated (`--obfuscate` / `--split-debug-info`) builds, apps that replace `IOOverrides.global`,
  connectrpc over TLS and custom gRPC transport connectors.
- The contents of gRPC over TLS, unless the app trusts the CA in debug builds or runs on an iOS simulator that trusts
  it (listed as an encrypted connection).

gRPC-Web calls are shown as gRPC and can be mocked or blocked, but message-level breakpoints, Mutate JSON, gRPC
script hooks and resend don't apply to them yet.

Servers that need the app's own client certificate (mTLS), and apps that reject the proxy's certificate, keep working:
after one failed request that server is passed through without decryption. To see those requests, add the certificate
from the panel (**Add client certificate…**). Pinning checked after the response (Dio's `validateCertificate`) still
needs `flutterIntercept.tlsPassthrough`. See the full
[limitations](packages/extension/README.md#limitations).

## Requirements

- VS Code 1.90 or newer, with the Dart extension.
- Flutter 3.10 or newer (Dart 3.0 to 3.13 tested), or a Dart SDK for console apps.
- Android phones: `adb` from the Android SDK platform-tools.
- Physical iPhones: a Mac with Xcode and a signing team.

## Troubleshooting

- **No traffic appears.** Check that the status bar says `Intercept: on`, and that your app doesn't use one of
  the [native HTTP stacks](#limitations) listed above.
- **F5 isn't intercepted.** Run **Flutter Intercept: Debug with Intercept** from the Command Palette.
- **The port is busy.** Flutter Intercept tries the next free port up to 8999. To choose another, set
  `flutterIntercept.port`.
- **A paused request "gave up".** Your app's own timeout fired while it was paused. Raise the timeout in debug
  builds if you need long pauses.
- **iPhone issues.** Read the [iPhone guide](packages/extension/README.md#iphone).

Still stuck? [Open an issue](https://github.com/abdelrahman-abied/flutter-intercept/issues/new/choose).

## Documentation

- **[User guide](packages/extension/README.md):** features, devices, iPhone setup, settings and commands,
  limitations, security.
- **[Changelog](packages/extension/CHANGELOG.md)**
- **[Development guide](docs/DEVELOPMENT.md):** build, test, repo layout and design docs.

## Contributing

Bug reports, device reports and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and
the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © Abdulrahman Obaid
