# Flutter Intercept

**See, pause, change and mock your Flutter app's HTTP traffic, right inside VS Code.**
Install the extension and press **F5** as usual: every request of your app shows up in a panel. You add no code to your app and
install no certificate.

<!-- FILM: a short film of the panel goes here, above the picture. It is made later. -->

![Traffic panel: live list of requests with a JSON response open](media/screenshots/traffic-dark.png)

## First steps

1. **Install** Flutter Intercept. The Dart extension it needs is installed with it.
2. **Press F5** in your Flutter project, as you always do. The **Flutter Intercept → Traffic** panel opens at the bottom.
3. **Look.** Use your app, then click a request: you see its headers, its body and the line of your code that sent it.
4. **Change an answer.** Click **Mock this**, edit the body, click **Save**, and load the screen again.

To turn it off, click `Intercept: on` in the status bar. If the list stays empty,
click **Why is there no traffic?** in the panel. To look around without an app, click **Try with sample traffic**.

It works with **Dio**, **package:http** and plain **`HttpClient`**, which covers anything built on `dart:io`, and with **gRPC**
calls from grpc-dart. HTTPS works too. Nothing is added to `pubspec.yaml`, and `flutter build` never sees the tool.

## Features

Every feature has step-by-step tutorials in the [guide](../../docs/guide/README.md).

### Answer a request yourself

**Mock this** turns any recorded answer into a rule that you can edit: status, headers, body and delay. **Block this** makes a
request fail. A rule can remove itself after a number of requests or a time, and you can share it with your team in the
repository. [Rules](../../docs/guide/rules.md#mock-a-response)

![“Mock this” creates a rule from the response and opens it for editing](media/screenshots/mock-this-dark.png)

### Pause a request and edit it

**Break on this** holds a request before it reaches the server, or a response before your app gets it. Change it, then let it go.
[Breakpoints](../../docs/guide/rules.md#pause-and-edit-a-request-or-response)

![Paused response with an editable JSON body and Resume/Abort actions](media/screenshots/paused-response-dark.png)

### Find the response that broke the app

**App errors** lists the errors your app didn't catch, each with the request that caused it and the reason, for example "`name` is
null in this response, the app expects String". [App errors](../../docs/guide/errors.md#find-the-response-that-broke-the-app)

![App errors: each error with the line of code and the request that caused it, and why](media/screenshots/app-errors-dark.png)

### Send a request to a colleague

**Copy → Report…** writes a request, its answer and the app error it caused as text for an issue or a chat, without the secrets
that were recognised. [Reports](../../docs/guide/traffic.md#report-a-request)

### Check how the app takes bad answers

**Resilience check** gives your app bad answers on purpose (500, 401, timeout, offline, empty,
null fields, wrong types, broken JSON) and shows which ones
end in an app error. [Resilience check](../../docs/guide/errors.md#check-how-the-app-takes-bad-answers)

![Resilience check: endpoints and bad answers in a table, three of them ended in an app error](media/screenshots/resilience-check-dark.png)

### Work without a test server

Your app gets its answers from a Postman, OpenAPI, Swagger, Insomnia or Bruno file, or from a session that you recorded. The
answers remember what the app creates, changes and deletes, and a sign-in can be simulated.
[Collections](../../docs/guide/collections.md)

![Collections tab: a Postman collection with its requests, the example that answers each, and what it lacks](media/screenshots/collections-dark.png)

### Find requests your app could avoid

**Issues** lists requests that were sent twice, and one request per item of a list (N+1), with the line of code that sends them.
[Duplicate requests and N+1](../../docs/guide/errors.md#find-duplicate-requests-and-n1)

![Issues: 12 stock requests sent one per product, and settings loaded three times, each with its line of code](media/screenshots/issues-dark.png)

### Follow a WebSocket, or answer it without its server

See each message live. Send one yourself, hold and edit it, or let a rule play the server.
[WebSockets](../../docs/guide/web-and-sockets.md#watch-websocket-messages-and-sse-events)

![The WebSocket mock in the rule editor: a first message, replies and a repeated message](media/screenshots/websocket-mock-dark.png)

### See what an upload really sent

Images, SVG, PDF pages and the parts of an uploaded form are shown in the panel, and **Decode** reads a token (JWT).
[Files](../../docs/guide/traffic.md#preview-open-and-save-files)

![An uploaded form: its JSON part, a preview of the attached photo and a PDF file, each with Open and Save](media/screenshots/previews-dark.png)

### And more

| | |
|---|---|
| **[gRPC](../../docs/guide/grpc.md)** | Each message decoded with your app's own generated code or your `.proto` files. Pause, edit, mock, rewrite, script, reroute, resend, record and replay calls like HTTP requests, or copy one as a `grpcurl` command. gRPC-Web calls from Flutter Web work the same way. |
| **[Bad networks](../../docs/guide/errors.md#simulate-a-slow-flaky-or-offline-network)** | Offline, Slow 3G, Flaky or your own numbers, for your app only or for one endpoint. |
| **[Models](../../docs/guide/models.md)** | Fields that would make your `fromJson` throw are marked in your model file. Generate Dart models and fixture tests from traffic. |
| **[Record and replay](../../docs/guide/recordings.md)** | Save a session, run the app against it offline, compare two recordings. Export to OpenAPI, Postman or HAR. |
| **[Flutter Web, SSE, GraphQL](../../docs/guide/web-and-sockets.md)** | Help with CORS errors, event streams message by message, rules for one GraphQL operation. |
| **[Reroute, rewrite, script](../../docs/guide/rules.md#send-requests-to-another-server)** | Send requests to another server, change headers, or run your own JavaScript on them. |
| **[Read, compare, resend](../../docs/guide/traffic.md)** | Filters, timing, two requests side by side, copy as cURL or Dart code, HAR files, several apps at once. |
| **[CI](../../docs/guide/recordings.md#run-integration-tests-through-flutter-intercept-in-ci)** | Run integration tests through the proxy and check the traffic, also as a [GitHub Action](../cli/README.md#github-action). |

There is also a [plugin for Android Studio and IntelliJ IDEA](../intellij/README.md).

## Devices

| Target | Setup | Tested |
|---|---|---|
| **Android emulator** | None | Android 17 |
| **Android phone** (USB) | None, only `adb` must be installed | Android 10 |
| **iOS simulator** | None | iOS 27 |
| <a name="iphone"></a>**iPhone** | [Once](../../docs/guide/devices.md#iphone): signing team, same Wi-Fi as your Mac | iPhone 16 Pro Max with iOS 27, over Wi-Fi |
| **macOS desktop** | None, if the app already has network access | Yes |
| <a name="flutter-web"></a>**Flutter Web** | None: pick **Chrome** and press F5 ([more](../../docs/guide/web-and-sockets.md#flutter-web)) | Yes |
| **Windows and Linux desktop** | None | Only on GitHub's test machines |
| **Dart programs** (`bin/main.dart`) | None | Yes (HTTP requests; gRPC calls aren't intercepted) |

Hot reload, hot restart, flavors and `--profile` keep working. Release launches are never intercepted. Details:
[Devices](../../docs/guide/devices.md)

## Use with AI agents

GitHub Copilot (agent mode), Claude Code, Cursor, Windsurf and other MCP clients can run your app, watch its requests, check what
was sent and fake answers. Ask for example: "Make the products endpoint return 500 and check that the error UI shows up, then
remove the mock."

- <a name="connecting"></a><a name="access-confirmations-and-secrets"></a>**Copilot** has the tools as soon as the extension is installed. For other clients, run **Flutter Intercept: Connect AI Agent**.
- Tools that change something ask you first. `flutterIntercept.agent.access` makes access read-only or turns it off.
- Agents see `[redacted]` instead of passwords, tokens and cookies that were recognised.

All tools and more prompts: [Use with AI agents](../../docs/guide/agents.md)

## Privacy

- <a name="security"></a>**Your traffic stays on your computer.** The proxy runs inside the extension, listens on `127.0.0.1`, and sends requests
  only to the servers your app already calls, or to the one that you name in a rule or as your next proxy. An AI agent sees
  traffic only when you use one.
- **One exception: an iPhone session.** The proxy then also listens on your Mac's private network address, protected by a token and
  for your phone only, until the session ends. Use a Wi-Fi you trust.
- **No certificate is installed on a device**, unless you turn that on for an iOS simulator. The app trusts the proxy only in the
  sessions you start with it, and the real server's certificate is still checked.
- Rules from a repository that could send your traffic elsewhere wait until you approve them.

Details: [Security](../../docs/guide/security.md)

## Limitations

These requests aren't intercepted, or only in part:

- native HTTP clients (`cronet_http`, `cupertino_http`): listed, but not changed, except on Android emulators if you turn it on;
- background isolates in profile mode, and code with its own `HttpOverrides` zone or `connectionFactory` (a warning tells you);
- Flutter Web on the `web-server` device;
- gRPC over TLS: listed without its content, unless the app or the iOS simulator trusts the proxy's certificate;
- servers whose certificate the app checks itself (pinning): some have to be passed through without decryption;
- release builds, and apps that you didn't start from the editor.

All of them: [Limitations](../../docs/guide/limitations.md)

## Requirements

- VS Code 1.90 or newer, with the [Dart extension](https://marketplace.visualstudio.com/items?itemName=Dart-Code.dart-code).
- Flutter 3.10 or newer (tested with Dart 3.0 to 3.13), or a Dart SDK for console apps.
- `adb` for Android phones, Xcode with a signing team for iPhones.

<!-- Old links to sections that are in the guide now land here. -->
<a name="how-it-works"></a><a name="teach-your-agent-the-workflow"></a><a name="example-prompts"></a><a name="tutorials"></a><a name="run-your-app-with-interception"></a><a name="read-the-traffic-list-and-request-details"></a><a name="find-requests-with-filters-and-search"></a><a name="mock-your-app-from-a-postman-collection-or-openapi-file"></a><a name="make-your-mock-remember-what-the-app-sends"></a><a name="save-and-share-a-data-scenario"></a><a name="make-a-fake-backend-from-a-session"></a><a name="keep-a-collection-up-to-date"></a><a name="test-sign-in-and-token-refresh-without-a-server"></a><a name="answer-differently-by-request-body"></a><a name="use-swagger-20-insomnia-or-bruno-files"></a><a name="pause-and-edit-a-request-or-response"></a><a name="mock-a-response"></a><a name="block-a-request"></a><a name="organize-your-rules"></a><a name="make-a-rule-remove-itself"></a><a name="jump-from-a-request-to-the-code-that-sent-it"></a><a name="copy-a-request-as-curl-dart-or-dio"></a><a name="resend-a-request-or-edit-it-and-resend"></a><a name="preview-open-and-save-files"></a><a name="read-a-token-jwt"></a><a name="compare-two-requests"></a>
<a name="find-duplicate-requests-and-n1"></a><a name="simulate-a-slow-flaky-or-offline-network"></a><a name="slow-down-or-break-a-single-endpoint"></a><a name="check-responses-against-your-models"></a><a name="break-a-field-on-purpose"></a><a name="generate-a-dart-model-from-traffic"></a><a name="generate-a-fixture-test"></a><a name="run-a-flutter-web-app-in-chrome"></a><a name="get-past-cors-errors-while-you-develop"></a><a name="watch-websocket-messages-and-sse-events"></a><a name="send-pause-and-edit-websocket-messages"></a><a name="answer-a-websocket-without-its-server"></a><a name="tell-several-running-apps-apart"></a><a name="open-a-har-file"></a><a name="work-with-graphql-operations"></a><a name="see-requests-from-native-clients-and-background-isolates"></a><a name="share-rules-with-your-team"></a><a name="approve-rules-that-came-from-the-repo"></a><a name="keep-a-mock-body-in-a-file"></a><a name="answer-successive-requests-differently"></a><a name="test-token-refresh-with-expire-token"></a><a name="record-traffic-and-replay-it"></a><a name="compare-two-recordings"></a><a name="send-requests-to-another-server"></a><a name="change-headers-status-or-body-text"></a>
<a name="chain-to-charles-burp-or-a-corporate-proxy"></a><a name="open-the-traffic-view-in-its-own-window"></a><a name="see-where-a-requests-time-went"></a><a name="change-requests-and-responses-with-a-script"></a><a name="export-traffic-as-openapi-or-postman"></a><a name="get-notified-when-requests-fail"></a><a name="run-integration-tests-through-flutter-intercept-in-ci"></a><a name="let-pinned-hosts-through-without-decryption"></a><a name="apps-with-their-own-certificate-mtls"></a><a name="route-native-clients-on-an-android-emulator"></a><a name="find-requests-that-bypass-the-proxy"></a><a name="see-grpc-calls-and-their-messages"></a><a name="mock-a-grpc-call"></a><a name="pause-and-edit-grpc-messages"></a><a name="change-fields-in-grpc-responses"></a><a name="record-replay-and-compare-grpc-calls"></a><a name="read-grpc-messages-with-proto-files"></a><a name="fail-slow-down-or-block-grpc-calls"></a><a name="see-inside-grpc-over-tls"></a><a name="change-grpc-metadata-and-trailers"></a><a name="change-grpc-calls-with-a-script"></a><a name="send-grpc-calls-to-another-server"></a><a name="resend-a-grpc-call-or-edit-it-and-resend"></a><a name="see-grpc-web-calls-from-flutter-web"></a>
<a name="copy-a-grpc-call-as-grpcurl"></a><a name="see-tls-grpc-on-the-ios-simulator"></a><a name="run-on-an-android-emulator-or-phone"></a><a name="run-on-the-ios-simulator-or-macos"></a><a name="run-on-a-physical-iphone"></a><a name="call-a-server-on-your-mac-from-the-app"></a><a name="connect-an-ai-agent"></a><a name="teach-your-agent-the-workflow-and-give-it-tasks"></a><a name="control-what-agents-can-see-and-do"></a><a name="let-agents-check-models-and-verify-changes"></a><a name="let-agents-read-sockets-graphql-and-cors"></a><a name="let-agents-record-replay-and-run-scenarios"></a><a name="let-agents-export-time-and-take-screenshots"></a><a name="let-agents-work-with-grpc-calls"></a><a name="let-agents-mock-from-a-collection"></a><a name="settings-and-commands"></a>

## Guide

| Page | What it covers |
|---|---|
| [Getting started](../../docs/guide/getting-started.md) | Install, the first run, how it works, requirements, troubleshooting |
| [Look at your traffic](../../docs/guide/traffic.md) | Filters, details, timing, source code of a request, files, tokens, compare, copy, resend, HAR files, several apps |
| [Change what your app sends and receives](../../docs/guide/rules.md) | Breakpoints, mocks, blocks, sequences, expired tokens, another server, rewrites, scripts, rules for the team |
| [Work without a test server](../../docs/guide/collections.md) | Mocks from Postman, OpenAPI, Swagger, Insomnia and Bruno files, remembered data, a fake backend from a session, sign-in |
| [Find what breaks your app](../../docs/guide/errors.md) | App errors, resilience check, slow and offline networks, duplicate requests and N+1 |
| [Your models and the real API](../../docs/guide/models.md) | Model check, a broken field on purpose, generated Dart models and fixture tests |
| [Flutter Web, WebSockets, SSE and GraphQL](../../docs/guide/web-and-sockets.md) | Chrome, CORS, WebSocket messages and mocks, event streams, GraphQL operations |
| [Recordings, exports and CI](../../docs/guide/recordings.md) | Record and replay, compare recordings, export to OpenAPI, Postman and HAR, integration tests in CI |
| [Certificates, other proxies and native clients](../../docs/guide/certificates.md) | Pinned hosts, client certificates (mTLS), Charles and other proxies, native clients, requests that bypass the proxy |
| [gRPC](../../docs/guide/grpc.md) | Messages, mocks, breakpoints, `.proto` files, TLS, metadata, scripts, grpcurl, gRPC-Web |
| [Devices](../../docs/guide/devices.md) | Android, iOS simulator, macOS, iPhone, a server on your Mac |
| [Use with AI agents](../../docs/guide/agents.md) | Copilot, Claude Code, Cursor and other clients: connecting, tools, access, example prompts |
| [Settings and commands](../../docs/guide/settings.md) | Every setting and every command |
| [Limitations](../../docs/guide/limitations.md) | What isn't intercepted, or works differently |
| [Security](../../docs/guide/security.md) | What protects your traffic, your computer and your device |

What's new: [Changelog](CHANGELOG.md). Questions and bugs: [GitHub issues](https://github.com/abdelrahman-abied/flutter-intercept/issues).
