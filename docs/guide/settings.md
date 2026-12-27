# Settings and commands

Every setting with its default value, and every command of the Command Palette.

**On this page**

- [Settings](#settings)
- [Commands](#commands)

## Settings

| Setting | Default | Description |
|---|---|---|
| `flutterIntercept.enabled` | `true` | Route the HTTP traffic of Dart/Flutter debug sessions through Flutter Intercept. When off, sessions launch untouched. |
| `flutterIntercept.port` | `8899` | Port of the local proxy. If it's busy, the next free port up to 8999 is used. A change applies at the next launch when no intercepted session is running. |
| `flutterIntercept.agent.access` | `readWrite` | What AI agents may do: `readWrite`, `readOnly` or `off`. See [Use with AI agents](agents.md). |
| `flutterIntercept.agent.redactSecrets` | `true` | Show secrets (auth headers, cookies, tokens, passwords) to agents as `[redacted]`. |
| `flutterIntercept.agent.screenshots` | `true` | Let agents take screenshots of the running app (`take_screenshot`); each one asks for your confirmation. |
| `flutterIntercept.captureSource` | `true` | Record which line of your code made each request (see [Where a request came from](traffic.md#jump-from-a-request-to-the-code-that-sent-it)). Applies at the next launch. Flutter sessions only: plain Dart programs can't take the setting (the Dart VM rejects `--dart-define`) and always record. |
| `flutterIntercept.web.enabled` | `true` | Intercept Flutter Web apps launched in Chrome from VS Code. |
| `flutterIntercept.nativeClients` | `profile` | List requests of native HTTP clients (cupertino_http, cronet_http) read-only from the app's HTTP profile; `proxy` (user settings only) also routes them through Flutter Intercept on Android emulators; or `off`. |
| `flutterIntercept.backgroundIsolates` | `intercept` | Requests from background isolates (`compute`, `Isolate.run`, `Isolate.spawn`) go through Flutter Intercept too, in debug sessions. `warn` only tells you about them. |
| `flutterIntercept.notifications` | `errors` | Notify when the app's requests fail while the panel is hidden: `errors` (network errors, 5xx), `all` (also 4xx) or `off`. |
| `flutterIntercept.contractCheck` | `true` | Check JSON responses against your json_serializable / freezed models and show fields that would make `fromJson` throw. |
| `flutterIntercept.collectionDrift` | `true` | Compare the real server's JSON answers with the examples of linked collections (including ones turned off for you) and flag out-of-date examples. Only field names and types are kept, never values. |
| `flutterIntercept.appErrors` | `true` | Show the app's uncaught errors, each with the response that caused it when there is evidence for that. They are read from the debug console and the Dart VM service and kept in memory only. Off: nothing is read. The resilience check needs it. |
| `flutterIntercept.rewriteLocalhost` | `true` | Requests to `10.0.2.2` / `10.0.3.2` (the emulator's names for your Mac) go to your Mac's `localhost`. Never applies to iPhones. |
| `flutterIntercept.agent.mcpPort` | `47823` | Port of the local MCP server for agents. If it's busy, the next free port is used. |
| `flutterIntercept.upstreamProxy` | empty | Send intercepted traffic on through another HTTP proxy, such as Charles or Burp at `http://127.0.0.1:8888`, or a corporate proxy. Empty = connect to servers directly. Requests to `localhost` and the emulator aliases always go direct. |
| `flutterIntercept.tlsPassthrough` | `[]` | Hosts (globs, e.g. `*.bank.example`) whose HTTPS is passed through without decryption, for apps that pin certificates. Listed as tunnels. |
| `flutterIntercept.autoPassthrough` | `true` | Pass a server through without decryption when it needs the app's own client certificate or the app pins its certificate. Off: those requests keep failing until you add the certificate, and Flutter Intercept never tries the server on its own. |
| `flutterIntercept.grpc.enabled` | `true` | Intercept the app's gRPC calls (grpc-dart, connectrpc over h2c). Off: they connect directly, and no protobuf schema is read (generated `*.pb*.dart` or `.proto` files). Applies at the next launch. |
| `flutterIntercept.grpc.decryptHosts` | `[]` | Hosts (globs, e.g. `*.staging.example`) whose gRPC over TLS is decrypted. Only for apps that trust the Flutter Intercept CA in debug builds; other TLS gRPC is listed as an undecrypted tunnel. |
| `flutterIntercept.grpc.trustOnSimulator` | `false` | Make an **iOS simulator** trust the Flutter Intercept CA while an intercepted session runs on it, so TLS gRPC with default credentials is decrypted. Only that certificate is added and later removed; physical devices are never changed. User settings only. See [See TLS gRPC on the iOS simulator](grpc.md#see-tls-grpc-on-the-ios-simulator). |
| `flutterIntercept.clientCertificates` | `[]` | Client certificates for servers that require mTLS: `{host, pfx}` or `{host, cert, key}` (paths). User settings only; passphrases via the command [below](#commands). |
| `flutterIntercept.upstreamProxyIgnoreCertErrors` | `false` | Accept any certificate from servers reached through the upstream proxy. Only for a proxy that decrypts HTTPS itself (Charles, Burp). The panel shows "certificate checks OFF" while it's on. |

`flutterIntercept.upstreamProxy`, `flutterIntercept.upstreamProxyIgnoreCertErrors`,
`flutterIntercept.clientCertificates`, `flutterIntercept.grpc.trustOnSimulator`, `flutterIntercept.notifications`, the value `proxy` of
`flutterIntercept.nativeClients` and the `flutterIntercept.agent.*` settings are read from your **user**
settings only. A workspace's `.vscode/settings.json` can't set them, so a
cloned project can't reroute your traffic or widen agent access.

## Commands

| Command | What it does |
|---|---|
| **Flutter Intercept: Open Traffic Panel** | Shows the Traffic panel. It also opens by itself on the first intercepted session. |
| **Flutter Intercept: Why Is There No Traffic?** | Looks for the reason when no request shows up, and offers what helps. |
| **Flutter Intercept: Try with Sample Traffic** | Shows made-up requests, to look around without an app. |
| **Flutter Intercept: Open Traffic in Editor** | Opens the traffic view as an editor tab. |
| **Flutter Intercept: Open Traffic in New Window** | Opens the traffic view in a window of its own (VS Code 1.85+). |
| **Flutter Intercept: Mock from a Collection…** | Links a Postman, OpenAPI 3, Swagger 2.0, Insomnia or Bruno collection so matching requests are answered locally. |
| **Flutter Intercept: Make a Fake Backend from This Session…** | Builds a sanitised, remembering collection from the real server's answers in this session. |
| **Flutter Intercept: Open HAR File…** | Shows a HAR file next to your live traffic. |
| **Flutter Intercept: Export Traffic as OpenAPI** / **as Postman Collection** | Writes the recorded traffic to an OpenAPI 3.1 file or a Postman collection. |
| **Flutter Intercept: Add Client Certificate…** | Adds the app's own certificate for a server that asks for it (mTLS). |
| **Flutter Intercept: Set Client Certificate Passphrase…** | Stores (or clears) the passphrase of a client certificate in VS Code's secret storage. |
| **Flutter Intercept: Save CA Certificate…** | Saves the public CA certificate, for example to trust it in an app's debug network security config. |
| **Flutter Intercept: Trust the CA on this iOS Simulator** / **Remove the CA from this iOS Simulator** | Adds Flutter Intercept's CA to the trusted roots of the running session's iOS simulator until the session ends, or removes it now (only the certificate Flutter Intercept added). |
| **Flutter Intercept: Toggle Interception** | Same as clicking `Intercept: on/off` in the status bar. |
| **Flutter Intercept: Clear Traffic** | Clears the list. Requests still in flight stay. |
| **Flutter Intercept: Debug with Intercept** | Starts an intercepted debug session directly. A fallback if F5 isn't picked up. |
| **Flutter Intercept: Connect AI Agent** | Copies the setup for Claude Code, Cursor, Windsurf, Gemini CLI or another MCP client to the clipboard. |
| **Flutter Intercept: Add AI Agent Instructions** | Adds or updates the Flutter Intercept section in `AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md`. |

[Back to the guide](README.md)
