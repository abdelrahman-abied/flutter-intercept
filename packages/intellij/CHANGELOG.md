# Changelog

## 0.20.0 (preview)

- **Android Studio 2025.3 and 2026.1**, and IntelliJ IDEA 2025.3, can install the plugin too.
- **Why is there no traffic?** in the empty panel looks for the reason, says whether it found it or only suspects it, and most
  reasons have a button that helps, for example **Start app**.
- **Try with sample traffic** fills the panel with made-up requests, so you can look around without an app.
- **Copy → Report…** writes a request, its answer and the app error it caused as text for a colleague, without the secrets that
  are recognised.
- **Resilience check**: two more bad answers, **wrong types** and **broken JSON**.
- **Agents (MCP)**: `why_no_traffic`, a report with `get_request`, and secrets are recognised in more places.
- **Fixed**
  - An app that calls `http://user:password@host/` got an error while it was intercepted.
  - A request changed at a breakpoint was reported as going around the proxy.

## 0.19.0 (preview)

- **WebSocket mock**: a rule that answers a WebSocket in place of its server, written by hand or made with **Mock this** from a
  recorded connection.
- **Resilience check: Restart the app between tests** now works here too, for what the app loads when it starts (debug mode).
  Agents can use `hot_restart`.
- **Several apps at once**: a button for each app in the filter row, `app:shop` in the filter box, and the app's name on
  restarts and app errors.
- **gRPC-Web**: breakpoints on single messages, **Mutate JSON**, scripts and **Resend** work as for gRPC.
- **Collections**: `PATCH` with a JSON Patch changes remembered data; Bruno's YAML format (`opencollection.yml`) can be linked.
- **Agents (MCP)**: `add_ws_mock`, `send_ws_message`, `run_resilience_check` and `get_resilience_check`.
- **Fixed**
  - Fields of the rule editor ran out of the pane when it was narrow.

## 0.18.0 (preview)

- **App errors**: the errors your app didn't catch, each with the request that caused it and why, the line of code, and
  **Mock this**. Turn it off in the settings.
- **Resilience check** gives the app bad answers on purpose for the endpoints you pick (500, 401, no answer, offline, empty, null
  fields) and shows which ones end in an app error.
- **Screens and restarts**: the screen that was open for each request, and a line where the app was restarted.
- **WebSocket messages**: send one to the server or the app; pause, change or drop messages with a breakpoint on a `wss://` address.
- **Open file…** shows a HAR file or a saved recording in the traffic view. **Show pages** shows PDF files.
- **Lighter**: long bodies stay out of the view until you look at them.
- **Agents (MCP)**: `list_app_errors`, and `screen` / `sinceRestart` for `list_requests`.
- **Fixed**
  - A generated entry is never written through a link in the project, which could have led outside of it.
  - When a launch can't be prepared, the app starts without interception and a message says why.
  - A wrong passphrase of a client certificate was sometimes reported as an unknown decoder problem.
  - Colours of status codes, badges and error texts are easier to read in light themes.

## 0.17.0 (preview)

- **A calmer traffic view**, the same as in the VS Code extension 0.17.0: more room for the requests, warnings in one line
  (**Show all** opens them), grouped actions, and a layout that also works in a narrow tool window. No control was removed.
- **See files and tokens**: the parts of uploaded forms, SVG and PDF; **Open** images and PDF files, **Save…** any body;
  **Decode** a JWT (its signature isn't checked).
- **Issues** counts duplicate requests and N+1, with the line of code that sends them.
- **Compare** two requests in the IDE's diff viewer, secrets hidden.
- **Faster**: far fewer messages to the view in busy sessions, and no gRPC hook in apps without a gRPC package.
- **Agents (MCP)**: `list_requests` with `issue`, `get_request` with `compareWith`; redaction hides secrets in more places
  (URLs inside headers and JSON values, sign-in codes, XML and plain text).
- **Fixed**
  - Opening the traffic view for the first time in Android Studio froze the whole IDE for 2 to 4 seconds. The embedded
    browser now starts in the background.
  - Requests from background isolates (`compute`, `Isolate.run`, `Isolate.spawn`) could be missing for a whole session,
    without a warning.
  - Pressing **Run** while the same app ran in **Debug** (or the other way round), or while it was still starting,
    started a second app whose traffic was not intercepted. Now a message asks you to stop the first one.
  - Turning interception on or off while the app ran, then pressing **Run** or **Debug** again, started a second app next to
    the first. Now the new one replaces it.
  - The file and line next to **Called from** open the code when you click them.
  - When the IDE was force quit or crashed during a session on an Android phone, the phone kept our `adb reverse` port link.
  - gRPC without TLS could fail with "Protocol error" behind an upstream proxy, most often on Linux.
  - Bundled libraries with known security advisories are updated (`ws`, `zod`, `hono`, `semver`, `fast-uri`).

## 0.16.1 (preview)

- No longer uses IntelliJ Platform APIs that are deprecated or scheduled for removal (`BrowserUtil.browse(File)` when
  opening the browser view, `FileEditorManager.openFile(VirtualFile, boolean)` when opening untitled files), so the
  plugin stays compatible with IntelliJ IDEA 2026.3 and later. No change in behavior.

## 0.16.0 (preview)

- **Collections that remember**, the same as in the VS Code extension 0.16.0: REST resources in a collection are found
  automatically and remember what the app sends (`POST`, `GET`, `PUT`, `PATCH`, `DELETE`) in memory, while examples
  decide status, headers, fields and list wrappers and ids keep their type. A chosen example still wins. Expand a
  collection and switch to **Data** to inspect or edit records, **Reset data**, or save and load named repo snapshots
  (**Snapshots ▾**, secrets blanked).
- **A fake backend from your real traffic** and **Out-of-date collections**: click **Make a fake backend from this
  session** (Collections tab) or **Make a fake backend** (Recordings tab) to turn real traffic into a working,
  remembering collection (credentials removed, personal data replaced by default; review before committing). Linked
  collections also flag **Out of date** examples against real server answers, with a before/after preview for
  **Update example**, **Add as a new example** and **Ignore**. The out-of-date check can be turned off in **Settings → Tools → Flutter Intercept** (**Compare real server JSON answers with linked collection examples**).
- **Sign-in that works**, **Examples chosen by the request body** and **Made-up values**: optional **Sign-in** switch
  in **Data** (any login accepted, no password read or kept, expiring tokens, refresh, `401` without a token, **Sign
  everyone out**); automatic example matching by request body; `{{$randomUUID}}` and friends (**New every time**,
  **Same every run** or **Fixed**).
- **More sources** and **Faster with big collections**: Swagger 2.0 (JSON or YAML), Insomnia (v4 JSON / v5 YAML) and
  Bruno folders (`bruno.json`), plus indexed rule matching for large collections.
- **Agents (MCP)**: `get_store`, `set_store`, `store_snapshot`, `mock_from_traffic`, `update_collection_example`
  (returns the diff only — never writes the team file), and `expire_token` signs everyone out on a collection with
  sign-in on.

## 0.15.0 (preview)

- **Mock from a collection**, the same as in the VS Code extension 0.15.0: a Postman collection (v2.0 / v2.1, with an
  environment file) or an OpenAPI 3 document (JSON or YAML) answers your app's requests from its saved examples — no
  test server needed. **Mock from a Collection…** in the Tools menu and the Collections tab.
- Pick which example answers (for you only until **Save for the team**), see the requests the collection lacks, and
  approve once before answers that redirect, set cookies or serve HTML are sent in full.

## 0.14.1 (preview)

- The **Add client certificate** popup explains what the server sees (the same certificate, from a connection that
  looks a little different from the app's), and a passed-through request says the server may have logged one refused
  attempt.
- New checkbox in **Settings → Tools → Flutter Intercept**: **Pass servers that need the app's own certificate, or
  that the app pins, through automatically** (on by default). Off: those requests keep failing until you add the
  certificate, and Flutter Intercept never tries the server on its own.
- **Add client certificate…** is offered on such requests even when nothing was passed through. Agents:
  `autoPassthrough` in `get_status`, `needsClientCertificate` on requests.
- **Fix**: after you remove or change a client certificate, the server no longer sees the old one (connections and TLS
  sessions opened with it are dropped).

## 0.14.0 (preview)

- **Apps with their own certificate (mTLS)**, the same as in the VS Code extension 0.14.0:
  - A server that asks for the app's own client certificate (or an app that rejects the proxy's certificate) is
    passed through without decryption after one failed request, so the app keeps working with its own certificate.
  - **Add client certificate…** on such a request or in the **Client certificates** list of the traffic view: the
    IDE's file chooser (PKCS#12, or PEM certificate and key), then the passphrase. The location goes to the plugin
    settings, the passphrase to the IDE's password safe; the certificate is never uploaded anywhere. Remove
    certificates and retry passed-through servers from the same list.
  - Agents: `learnedPassthrough` in `get_status`, `list_requests` and `get_request`.
- **Fix**: decoding a gRPC message on demand in the traffic view works again.
- **Settings**: pressing OK or Apply in Settings → Tools → Flutter Intercept no longer drops a certificate added from
  the traffic view meanwhile. Removing a certificate is confirmed by the IDE.
- **Performance, quality, security**: docs/PERF-2.md, docs/QUALITY-2.md, docs/REVIEW-14.md (all findings fixed).

## 0.13.0 (preview)

- **gRPC-Web, grpcurl and TLS gRPC on the iOS simulator**, the same as in the VS Code extension 0.13.0:
  - Flutter Web's gRPC-Web calls show as gRPC calls with their messages, status and trailers (filter `grpc:web`).
    gRPC mock and block rules answer them in gRPC-Web format. Message-level breakpoints, Mutate JSON, gRPC script
    hooks and resend don't apply to them yet.
  - **Copy as grpcurl** on gRPC calls (TLS verified, never `-insecure`; `-proto` when the method comes from a
    `.proto` file in the project).
  - New checkbox in **Settings → Tools → Flutter Intercept → gRPC**: **Make iOS simulators trust the Flutter Intercept
    CA during a session (decrypts TLS gRPC)**, off by default. Only that certificate is added, and only it is removed
    when the run ends, when the setting goes off, or after a crash at the next start. Physical devices, Android and
    macOS are never changed.
  - Agents: `get_request` `snippet: "grpcurl"`, `grpc.web` on gRPC-Web calls, `grpc.simulatorTrust` in `get_status`,
    and `notes` on exchanges.
- **Behaviour changes**: one set of rule checks everywhere. Map Remote targets with a `?query` are refused, sequences
  have at most 50 steps, and gRPC metadata names are checked more strictly. Shared gRPC mocks that set cookies or CORS
  headers need approval.
- **Performance**: proxy gRPC CPU per call −11%, streaming +14%, HTTPS small responses −25% (docs/PERF-1.md).
- **Quality**: the proxy is split into modules, and the gRPC metadata rules and limits are shared
  (docs/QUALITY-1.md).
- **Security**: independent review docs/REVIEW-13.md.

## 0.12.0 (preview)

- **gRPC tools complete**, the same as in the VS Code extension 0.12.0: rewrite rules change gRPC metadata and
  trailers; scripts run `onGrpcMessage` / `onGrpcStatus` on each message and on the end of the call; Map Remote sends
  gRPC calls to another server (h2c or TLS); **Resend** and **Edit and resend** work on gRPC calls (messages as JSON
  or base64). **More rules…** on a call starts a rewrite, script or Map Remote rule for it. Agents:
  `resend_request` with `grpc`, `add_rewrite` with trailers, `add_map_remote` on gRPC calls.
- **Security**: independent review docs/REVIEW-12.md.

## 0.11.0 (preview)

- **gRPC parity**, the same as in the VS Code extension 0.11.0: breakpoints on gRPC messages and on the end of the
  call (edit as JSON or base64, drop, change the status and trailers, abort); Mutate JSON on decoded response
  messages; recordings, replay and diff with gRPC calls; `.proto` files in the project as a schema source (the
  generated Dart wins). Agents: `resume_request` with `grpc`, `grpcPause` in `list_paused` / `get_request`, and
  `add_breakpoint`, `add_mutation` and the recording tools on gRPC calls.
- **Security**: fixes from the independent review docs/REVIEW-11.md (one budget for held gRPC data, pauses end with
  their call, same-origin gRPC replay, no request hash in redacted recordings, bounded `.proto` parsing).

## 0.10.0 (preview)

- **gRPC**: grpc-dart calls (and connectrpc over h2c) are intercepted with no app code, the same as in the VS Code
  extension 0.10.0: one row per call with its method, gRPC status, trailers and every message decoded with the app's
  generated `*.pb.dart` code; gRPC mock rules; block, faults, throttling, network profiles and sequences; the agent
  tools `add_grpc_mock` and `get_grpc_schema`.
- New **gRPC** group in **Settings → Tools → Flutter Intercept**: **Intercept gRPC calls** (on by default) and
  **Decrypt TLS gRPC for hosts** (for apps that trust the Flutter Intercept CA in debug builds; other gRPC over TLS
  is listed as an undecrypted tunnel).
- **Security**: fixes from the independent review docs/REVIEW-10.md (held TLS gRPC tunnels, bounded decompression,
  no absolute paths for agents, `list_rules` redaction).

## 0.9.2 (preview)

- Fixed an empty Flutter Intercept tool window ("Nothing to show") when it was opened after an app had already been
  run with interception.

## 0.9.1 (preview)

- Fixed the plugin icon on the JetBrains Marketplace and in the Plugins settings (it showed as a small square).

## 0.9.0 (preview)

- First version for Android Studio 2026.2+ and IntelliJ IDEA with the Flutter plugin: the traffic view, rules,
  breakpoints, mocks, network profiles, recordings, model checks, code generation, exports and the MCP agent tools
  of the VS Code extension 0.8.0.
- Run and debug Flutter configurations as usual: a copy of the configuration runs with Flutter Intercept's entry
  point and defines; release builds and your saved configurations are never changed.
- Android Studio opens the traffic view in your browser through single-use links (it has no embedded browser).
