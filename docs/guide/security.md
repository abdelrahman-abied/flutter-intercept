# Security

What protects your traffic, your computer and your device while Flutter Intercept runs.

**On this page**

- [Your traffic and the network](#your-traffic-and-the-network)
- [AI agents](#ai-agents)
- [Certificates](#certificates)
- [gRPC](#grpc)
- [Rules, recordings and files](#rules-recordings-and-files)

## Your traffic and the network

- **Your traffic stays on your machine.** The proxy only forwards requests to the servers your app was already calling. Nothing goes
  to any other service, unless you set it up yourself: a **Map remote** rule, another proxy behind this one, or an AI agent that you
  use.
- **Loopback only, except during iPhone sessions.** The proxy listens on `127.0.0.1`. Only while a physical
  iPhone session runs does it also listen on your Mac's private LAN address. That listener requires the session's
  secret token, locks to the first device that connects with it, and refuses requests aimed at the Mac itself.
  It closes when the session ends or the network changes (see [iPhone](devices.md#iphone)).
  - **Use it on a trusted Wi-Fi.** On shared or public Wi-Fi, others may observe the token.
  - **The token reaches disk.** It is a build define, so `flutter_tools` writes it into
    `ios/Flutter/Generated.xcconfig` and `ios/Flutter/flutter_export_environment.sh` (both gitignored by default)
    and into the debug app. It is only usable while that session's listener is open, and only from the device it
    locked to.
- **Only sessions you launch from VS Code** while interception is on.
  - It doesn't attach to running apps.
  - It leaves test runs alone. Flutter Web is intercepted only on the Chrome and Edge devices, through the
    browser that `flutter` starts with its own temporary profile. The `web-server` device and launches that
    open Chrome on your own profile (`--user-data-dir`) are left alone.
  - It never intercepts release launches.
- **Routing settings are yours.** The upstream proxy and agent settings are read from user settings only, and AI
  agents can only map requests to local servers.

## AI agents

- **AI agent access is local and gated.** The MCP server for agents listens on `127.0.0.1` only.
  - Every request must carry a secret token, which is kept in VS Code's secret storage. Requests from browsers
    (an `Origin` header or a foreign `Host`) are refused.
  - Changes need your confirmation, and `flutterIntercept.agent.access` can make access read-only or turn it off.
  - Secrets are redacted in everything agents read. See [Use with AI agents](agents.md).

## Certificates

- **iOS simulator trust is opt-in, scoped and undone.** Only `flutterIntercept.grpc.trustOnSimulator` in your user
  settings, or the **Trust** command, adds the CA, and agents can't do either.
  - Only booted iOS simulators listed by `simctl` are touched. Physical devices, Android and macOS never are.
  - Exactly one certificate is added (never the key). Exactly that one is removed: at session end, when the setting is
    turned off, when the proxy stops, or after a crash at the next start. Other certificates stay, and the keychain
    is never reset. A CA you trusted yourself before is left alone.
  - While it's there, every app on that simulator trusts the CA.
  - Records live in VS Code's storage (the CLI's in `~/Library/Caches/flutter-intercept`, never in the project). The
    trust store's path always comes from `simctl`, never from a record.
- **The app trusts one certificate authority.** It doesn't accept arbitrary certificates.
  - On first use the extension creates a CA unique to your installation. It's stored in VS Code's extension
    storage on your computer, readable only by your user. On Windows, where files have no such mode, what protects it is the
    access list of your user profile.
  - The generated launcher makes the app trust that CA in intercepted sessions. Nothing is installed in any
    system trust store, except an iOS simulator's while you opt in (above).
  - If the proxy isn't reachable, the `DIRECT` fallback keeps normal TLS verification.
- **Your own pinning:**
  - While the proxy is up, pinning via `badCertificateCallback` or `SecurityContext(withTrustedRoots: false)`
    doesn't block interception.
  - With the proxy down, your pinning behaves exactly as without the tool.
  - Dio `validateCertificate` pinning still fails while intercepting (see [Limitations](limitations.md)).
- **The real server's certificate is still verified.** By default the proxy checks it, so a bad certificate
  upstream still fails, and the app gets a `502` that carries the error.
- **Client certificates are used for your app's traffic.** The proxy presents a configured certificate only to
  matching hosts (`*` never crosses a dot except a leading `*.`), never to requests from other web pages in the debug
  Chrome. Other programs on your Mac that use the proxy port directly could still use it, as with any local proxy;
  configure certificates only on machines you control.
- **TLS passthrough hosts get the app's bytes untouched**, including the opaque per-session `x-fi-id` request tag
  used for "where did this request come from" (it identifies nothing else).

## gRPC

- **gRPC goes through the same proxy and checks.** grpc-dart's connections reach the proxy through a CONNECT that is
  never answered (a "silent" tunnel). It gets the same checks as any other connection (in iPhone sessions, the token
  and the phone lock), and its marker header never reaches a server. Every other socket the app opens goes direct,
  as without Flutter Intercept.
- **gRPC over TLS stays encrypted unless your app already trusts the CA, or you opt in on a simulator.**
  `flutterIntercept.grpc.decryptHosts` (a workspace can set it) only decrypts apps that accept Flutter Intercept's CA
  in debug builds; for any other app, a listed host just fails its TLS handshake.
- **The gRPC-Web reader is bounded.** Bodies a server or web page chooses are read with limits on frames, decoded
  bytes and trailers, so a hostile response can't stall or exhaust the extension. A shared gRPC mock that sets
  cookies or CORS headers waits for your approval, like an HTTP mock.
- **grpcurl snippets never disable certificate checks** (`-insecure`): they call the real server with real
  credentials. Agents get them redacted.
- **Held gRPC data is bounded.** Breakpoints and Mutate JSON hold whole messages of up to 4 MB, all held gRPC data
  shares one 64 MB budget, decoding for Mutate JSON is limited per call, and a pause ends with its call.
  `.proto` files from the workspace are parsed with size, name-length and time limits.
- **gRPC rewrites, scripts, Map Remote and resend keep the HTTP safeguards.** Rewrites can't touch protocol metadata
  (`grpc-status`, `grpc-timeout`, `content-type` …), and `-bin` values must be base64. Shared rules that change
  request metadata or map to another server, and every shared script, wait for your approval. Script hooks are
  limited per call (200 ms per hook, 1 MB per message, 1000 messages). Map Remote and resend go through the same
  iPhone LAN checks and client-certificate rules as the app's calls. A resent call is capped (100 messages, 16 MB,
  60 s by default), and agents can resend only to the call's own server, with write access and your confirmation.

## Rules, recordings and files

- **Rules from a repository can't silently reroute your app.** Shared rules in `.vscode/flutter-intercept.json`
  that send requests to another server, change request headers or bodies, redirect, serve HTML or JavaScript, or
  set cookies or CORS headers are held until you approve them; a changed rule is held again. Sharing refuses
  rules and mock body files that look like they hold real credentials.
- **Recordings stay on your machine.** They're saved in `.dart_tool/flutter_intercept/recordings/`; an
  unredacted recording is refused where git would track it. Redacted recordings never contain gRPC messages as
  captured (they're redacted with the schema, or zeroed) nor a hash of them, and gRPC replay answers only the origin
  a call was recorded from.
- **Files from traffic are treated as hostile.** File names are reduced to a plain, safe name, and the save dialog always
  asks where to write. **Open** goes by the file's first bytes, never by its name or declared type, so a web page or a
  program can't be opened as an image. Opened files are copies in `.dart_tool/flutter_intercept/preview/` (at most 20,
  readable only by you), deleted when you clear the traffic and when VS Code closes or starts. SVG images are drawn where
  scripts and links to other servers don't run.
- **Comparing requests hides secrets**: the diff editor shows only whether two secret values differ. For agents, not even
  that when an agent or a rule had a part in one of the requests.

[Back to the guide](README.md)
