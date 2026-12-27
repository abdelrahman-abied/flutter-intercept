# Limitations

What isn't intercepted, or behaves differently while intercepting.

**On this page**

- [Requests and certificates](#requests-and-certificates)
- [gRPC](#grpc)
- [Rules, recordings and scripts](#rules-recordings-and-scripts)
- [The panel](#the-panel)

## Requests and certificates

- **Flutter web**: only on Chrome launched from VS Code. For the `web-server` device, a notice offers a command
  that starts a separate Chrome with the right flags. If the proxy stops, the page goes direct; after the proxy
  returns, Chrome can take about 5 minutes to use it again.
- **Native HTTP stacks**: `cronet_http`, `cupertino_http`, `native_dio_adapter` bypass `dart:io`. Their requests
  are listed read-only (from the app's HTTP profile). On Android emulators they can be routed through the proxy
  (`nativeClients: proxy`, HTTPS needs the app's debug network security config); not on phones or iOS simulators.
- **Background isolates**: intercepted in debug sessions only. In profile mode, and for isolates started with
  `Isolate.spawnUri`, their requests go direct and a warning tells you. Requests from very short-lived isolates may
  have no source line.
- **Apps that install their own `HttpOverrides` zone** (`HttpOverrides.runWithHttpOverrides` or `runZoned`
  around their code): the inner zone wins.
  - Setting `HttpOverrides.global` is fine: your overrides still apply underneath.
  - Setting `findProxy` on a client is also fine: Flutter Intercept ignores the assignment and prints a note.
- **Dio `validateCertificate` pinning**: Dio checks the certificate it receives, which is the proxy's. Add those
  hosts to `flutterIntercept.tlsPassthrough`: they're then passed through undecrypted (listed, not readable).
- **mTLS**: client certificates come from `flutterIntercept.clientCertificates`, not from the app's own code.
- **A custom `connectionFactory`** that ignores the proxy host and port bypasses the proxy (a warning names the host).

## gRPC

- Contents are shown for plain-text (h2c) channels, for `flutterIntercept.grpc.decryptHosts`, and on an iOS
  simulator that trusts the CA (`flutterIntercept.grpc.trustOnSimulator`). Other gRPC over TLS is listed as an
  undecrypted tunnel (timing and byte counts) that can only be blocked or failed. Physical iPhones, Android and
  macOS have no simulator-trust option. A host whose app pins its certificate is passed through for 10 minutes
  after it rejects the proxy's certificate.
- Recognised by grpc-dart's (and connectrpc's) code on the call stack, so builds with `--obfuscate` or
  `--split-debug-info` connect directly.
- An app that replaces `IOOverrides.global` (or runs its code in its own `IOOverrides` zone) loses gRPC
  interception; its HTTP traffic is unaffected. Layering `IOOverrides.runZoned(createFile: …)` is fine.
- Not intercepted: connectrpc over TLS, custom `ClientTransportConnector`s.
- gRPC-Web (Flutter Web's `GrpcWebClientChannel`) works like gRPC. A breakpoint or script acts on its messages
  and its end, not on the whole HTTP body.
- **Copy as grpcurl** renders gRPC-Web calls as native gRPC, and verifies TLS (no `-insecure`).
- CORS rules and HTTP **Mock response** rules don't apply to gRPC calls (use a gRPC mock); every other rule does.
  Rewrites change metadata and trailers only, not the body or the status. HAR exports and recordings include
  gRPC calls; OpenAPI, Postman, the cURL / Dart / Dio snippets (gRPC calls copy as grpcurl) and the model and
  fixture generators skip them.
- Script hooks see messages up to 1 MB, at most 1000 per call; the rest go through unchanged.
- Client-streaming and bidi calls are resent with all their
  messages first, then a half-close; up to 100 messages (16 MB) and a 60 s deadline by default.
- Breakpoints and Mutate JSON work on whole messages up to 4 MB, with 64 MB of gRPC data held at most across
  calls; Mutate JSON changes response messages up to 1 MB and needs the app's schema. Larger messages go through
  unchanged, with a note.
- Replay answers a recorded gRPC call only on the same origin; calls with a response message over 64 KB are saved
  as incomplete and not replayed.
- HTTP/2 traffic that isn't gRPC uses the proxy's built-in HTTP/2 passthrough: plain-text (h2c) servers can't be
  reached that way (502), and trailers-only answers lose their trailers.
- If gRPC connections to a host keep closing (3 within 2 s), the app connects to that host directly for 30 s;
  a warning says so, and rules and network simulation don't apply to those calls meanwhile.
- Plain Dart (non-Flutter) sessions: gRPC isn't intercepted (the Dart VM takes no defines, so the hook has no proxy
  address), and `flutterIntercept.grpc.enabled` doesn't apply there.
- Background isolates: gRPC calls are intercepted in debug sessions like HTTP requests, not in CI runs.

## Rules, recordings and scripts

- **WebSockets**: WebSocket mocks, block, fault, throttle and map remote rules apply, and a breakpoint on a `ws://` or `wss://`
  address holds messages. Other breakpoints, HTTP mocks, mutations and scripts pass sockets through.
- **Long breakpoints and client timeouts**: if your app's own timeout fires while a request is paused (for
  example Dio's `receiveTimeout`, or a gRPC deadline), the app gives up. The exchange is then marked "gave up" (a
  gRPC call: aborted) and can't be resumed. Raise the timeout in debug builds if you need long pauses.
- **Recordings** hold finished HTTP, WebSocket and SSE exchanges and gRPC calls; native-client traffic and tunnels
  aren't saved. WebSocket replay follows the order of the app's messages, not their content.
- **Rewrite** body replacements are plain text (no regexes, up to 20 per body); binary bodies are left untouched.
- **Shared rules** that could redirect or alter your traffic, and every shared script, don't run on a machine until
  they're approved there.
- **Rule checks are the same everywhere** (panel, rules file, agents, proxy) since 0.13.0. A Map Remote target with a
  `?query` is refused (an earlier rules file may now show it as invalid), sequences have at most 50 steps, and gRPC
  metadata names are checked more strictly.
- **Scripts** are synchronous, get 200 ms per call and no timers, network, files or modules. Bodies over 1 MB or
  binary bodies reach them as omitted. They don't apply to WebSockets.

## The panel

- **Screenshots** capture Flutter's own content (not the status bar or native dialogs) when taken through the debug
  connection; Flutter Web uses the debug Chrome, physical iPhones `devicectl` when the debug connection can't.
- **Previews**: a body cut at the 5 MB limit can be saved (as far as it was kept) but not previewed or opened. Only PNG,
  JPEG, GIF, WebP, BMP, ICO and PDF files can be opened, judged by their content. **Show pages** draws a PDF's pages in the
  panel, without its forms, comments and links. A token's signature is never checked.
- **Issues** are judged from the traffic alone: polling the same URL quickly on purpose looks like a duplicate. Hide it.
- **What the panel keeps**: bodies are shown up to 5 MB, after which they're marked truncated. Recorded traffic
  is cleared when the window reloads; rules are kept.

[Back to the guide](README.md)
