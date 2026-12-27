# gRPC

How you see, mock, pause, change, record and resend the gRPC calls of your app, also over TLS and from Flutter Web.

**On this page**

- [At a glance](#at-a-glance)
- [See gRPC calls and their messages](#see-grpc-calls-and-their-messages)
- [Mock a gRPC call](#mock-a-grpc-call)
- [Pause and edit gRPC messages](#pause-and-edit-grpc-messages)
- [Change fields in gRPC responses](#change-fields-in-grpc-responses)
- [Record, replay and compare gRPC calls](#record-replay-and-compare-grpc-calls)
- [Read gRPC messages with .proto files](#read-grpc-messages-with-proto-files)
- [Fail, slow down or block gRPC calls](#fail-slow-down-or-block-grpc-calls)
- [See inside gRPC over TLS](#see-inside-grpc-over-tls)
- [See TLS gRPC on the iOS simulator](#see-tls-grpc-on-the-ios-simulator)
- [Change gRPC metadata and trailers](#change-grpc-metadata-and-trailers)
- [Change gRPC calls with a script](#change-grpc-calls-with-a-script)
- [Send gRPC calls to another server](#send-grpc-calls-to-another-server)
- [Resend a gRPC call, or edit it and resend](#resend-a-grpc-call-or-edit-it-and-resend)
- [Copy a gRPC call as grpcurl](#copy-a-grpc-call-as-grpcurl)
- [See gRPC-Web calls from Flutter Web](#see-grpc-web-calls-from-flutter-web)

## At a glance

- Calls from grpc-dart (and connectrpc's HTTP/2 transport over plain-text h2c) are listed with no app code: the
  method (`/shop.v1.CartService/AddItem`), the gRPC status (`OK`, `14 UNAVAILABLE`…), trailers, streaming and
  message counts.
- A **Messages** tab shows every message both ways, decoded to JSON with your app's own generated `*.pb.dart` code
  or the `.proto` files in your workspace, or as raw field numbers without either.
- **gRPC mock** rules answer a method with your messages and status; **Mock this** on a call starts from its real
  response. Block, fault, throttle, network profiles and sequences work on gRPC calls too.
- **Breakpoints** pause each message both ways and the end of the call (status and trailers): edit the message as
  JSON, drop it, change the final status, or abort the call. **Mutate JSON** rules change fields in real response
  messages.
- **Recordings** save gRPC calls with their messages; replay answers them without the server, and a diff compares
  their status, message counts and response shape.
- **Rewrite** rules change a call's metadata and trailers, **Script (JS)** rules run `onGrpcMessage` /
  `onGrpcStatus` on its messages and status, **Map remote** sends it to another server, and **Resend** / **Edit and
  resend** send it again with its recorded or edited messages. **More rules…** on a call starts any of these rules for
  its method.
- **gRPC-Web** calls from Flutter Web (`GrpcWebClientChannel`) are shown as gRPC calls, with their messages, status
  and trailers. Mock, pause, edit, script and resend them like any gRPC call.
- **Copy as grpcurl** turns a gRPC call into a `grpcurl` command that calls the real server.
- gRPC over TLS is listed as an undecrypted connection, unless your app trusts Flutter Intercept's CA in debug builds
  and you list the host in `flutterIntercept.grpc.decryptHosts`. On an **iOS simulator**, the opt-in
  `flutterIntercept.grpc.trustOnSimulator` makes the simulator trust the CA for the session, with no app change.
- gRPC calls are intercepted on the same [devices](devices.md) as HTTP requests, except in plain Dart programs (verified on the Android
  emulator, the iOS simulator and macOS).

## See gRPC calls and their messages

You'll watch your app's gRPC calls, with every message decoded.

1. Use grpc-dart as usual, for example a `ClientChannel` with `ChannelCredentials.insecure()` to a server on
   `localhost:50051`. Nothing to add to the app.
2. Press **F5** and make the app call the server.
3. Each call is one row: a **gRPC** badge, the method as the path (`/shop.v1.CartService/AddItem`), the gRPC status
   in the status column (`OK` in green, others in red), a **stream** badge for streaming calls, and the message
   counts (`↑1 ↓3`).
4. Select it. The top of the details shows the status (`14 UNAVAILABLE — …`), the deadline and the compression.
   **Response** has the headers and the **Trailers** (`grpc-status`, `grpc-message` and the server's metadata).
5. Open **Messages (N)**: every message, both ways, with its time. Switch between **JSON**, **Text**, **Hex** and
   **Base64**.

**You should see:** each message as JSON with your field names, for example `{"itemId": "42", "quantity": 2}`, when
the app's protoc-generated Dart code is in the workspace or one of its packages; otherwise **Raw fields** with field
numbers.

**Tip:** no `.proto` files are needed. The schema comes from your generated `*.pbgrpc.dart`, `*.pb.dart` and
`*.pbenum.dart` files (and from `.proto` files in the workspace, see
[Read gRPC messages with .proto files](#read-grpc-messages-with-proto-files)) and is reloaded when they change; the
status line says what was found (`gRPC: 12 methods`).
JSON follows proto3 rules: int64 as strings, enums by name, bytes as base64, unknown fields as `"#<number>"`. Filter
with `kind:grpc` or `grpc:error` (any status but OK). Compressed messages are shown decompressed (**gz**); each
message keeps up to 64 KB. gRPC over TLS is listed as "gRPC over TLS — not decrypted" instead: see
[See inside gRPC over TLS](#see-inside-grpc-over-tls).

## Mock a gRPC call

You'll make a gRPC method answer with messages and a status you choose, without calling the server.

1. Select a gRPC call and click **Mock this**. **Rules** opens with a **gRPC mock** that answers with this call's
   response messages and status.
2. Change **Status** (for example `14 UNAVAILABLE`) and **Message** (the `grpc-message` the app sees), or edit the
   **Response messages**. **Delay (ms)** waits before answering; **Gap (ms)** spaces the messages of a stream.
3. **Save** and make the app call the method again.

**You should see:** the row marked as mocked, with your messages and status. The server isn't contacted.

**Tip:** to start from scratch, **Add rule** with a URL such as `*/shop.v1.CartService/AddItem`, pick **gRPC mock**,
click **+ Add message** and then **Skeleton**: it fills in an example of the response type with every field. JSON
messages are encoded with your app's generated code; without it, use **Base64 protobuf**. A non-OK status with no
messages is sent trailers-only, like a real server error. **Extra headers** and **Extra trailers** add metadata. HTTP
**Mock response** rules never match gRPC calls. A gRPC mock also answers Flutter Web's gRPC-Web calls, in gRPC-Web
format. A gRPC mock can also be a step of a
[sequence](rules.md#answer-successive-requests-differently), for example `UNAVAILABLE` twice, then the real server.

## Pause and edit gRPC messages

You'll hold a gRPC call's messages and its final status, and change them before they arrive.

1. Select a gRPC call and click **Break on this**. The rule pauses the server's side: each response message, then the
   end of the call (status and trailers). In **Rules**, **Pause request** pauses each message the app sends instead,
   and **Both** does both.
2. Make the app call the method again.
3. The row shows as paused, and the details open on the held message, for example "Paused on message 1 the server
   sends — before it reaches the app."
4. Edit it as **JSON (encoded with the app's schema)**, or as **Base64 protobuf** when the schema doesn't decode it.
   Then click **Resume with edit**, **Resume unchanged**, **Drop message** (it is never delivered; the call goes on)
   or **Abort** (the call is cancelled both ways and the app sees `CANCELLED`).
5. After the last response message, the call pauses once more at its end. Change **Status**, **Message** (the
   `grpc-message`) or the **Trailers**, then resume.

**You should see:** your app receive the edited message and status. In **Messages**, an edited message has an
**edited** badge and a dropped one a **dropped** badge.

**Tip:** a call has one pause at a time. Messages behind a held one wait, in order, while the other direction keeps
flowing. Each pause resumes unchanged after 5 minutes, unless the app's deadline fires first (the call is then marked
aborted). A trailers-only error (a status with no messages) pauses as the end of the call. An edited message is sent
uncompressed, an unedited one exactly as it arrived. A message over 4 MB isn't paused, and neither is anything beyond
64 MB of gRPC data held across calls; a note on the call says so.

## Change fields in gRPC responses

You'll let real gRPC responses through with one field changed, to see how your app copes.

1. Select a gRPC call, open **Messages** and pick a message the server sent, in the **JSON** view.
2. Right-click a field and pick **Make null in next responses**, **Remove from next responses** or
   **Change value…**, as for [JSON responses](models.md#break-a-field-on-purpose).
3. Make the app call the method again.

**You should see:** a "Rule added: …" notice with **Undo**, and every response message of that method arriving with
the change, marked **edited** in **Messages**.

**Tip:** it's a **Mutate JSON** rule whose paths apply to each response message, decoded with your app's schema. The
JSON follows proto3 rules: int64 values are strings (`"42"`), enums go by name, and a null or removed field reaches the
app as its default value. It needs the schema: without one, or when a change doesn't fit the field's type, the
message goes through unchanged and the call notes why. Messages over 1 MB aren't changed, and a call stops being
changed after 50 MB or 2 seconds of decoding. Request messages aren't changed; use a breakpoint for those.

## Record, replay and compare gRPC calls

You'll save gRPC calls with the rest of the traffic, answer them from the recording, and compare two runs.

1. Run the flow, then **Recordings** → **Save current traffic**. The count includes the gRPC calls (for example
   "3 gRPC calls"). Every call that ended with a status is saved with its messages, status and trailers.
2. **Replay…** the recording as in [Record traffic and replay it](recordings.md#record-traffic-and-replay-it).
3. To compare, save another recording after a change, tick both and click **Diff selected**.

**You should see:** replayed gRPC rows marked "Replayed from …": the recorded response messages, with their recorded
gaps (up to 5 s each), then the recorded status and trailers. The server isn't contacted. In the diff, each method is
a route such as `gRPC /shop.v1.CartService/AddItem`, with status changes (`gRPC OK → UNAVAILABLE`), call and message
counts per direction, slower responses and, when your schema decodes it on both sides, JSON shape changes of the
first response message.

**Tip:** a recorded call answers only calls to the same origin (scheme, host and port) and method. Several calls to
one method are told apart by their first request message; a redacted recording keeps no hash of that message, so its
calls are answered in recorded order instead. A call whose response message was cut when it was recorded (over 64 KB)
is saved as incomplete and isn't replayed: it follows **Requests not in the recording**, like calls that aren't in the
recording at all (**Fail like offline** answers `14 UNAVAILABLE`). Redacting decodes each message with your schema,
replaces secrets with `[redacted]` and re-encodes it; without a schema, a message becomes zeros of the same size.
Fields the schema doesn't know are redacted by value only (JWTs, long tokens). Dropped messages aren't saved; edited
ones are saved as delivered. Recordings with gRPC calls use file format 3, which versions before 0.11 refuse.

## Read gRPC messages with .proto files

You'll get named fields for gRPC messages when the app's generated Dart code isn't in the workspace or its packages.

1. Put the service's `.proto` files, with the files they import, anywhere in a workspace folder, for example
   `protos/shop/v1/cart.proto`.
2. Flutter Intercept reads them with the generated code and reloads them when they change.
3. Make the app call the service and open **Messages**.

**You should see:** JSON with your field names instead of raw field numbers. **Skeleton** in gRPC mocks, JSON edits
at breakpoints and **Mutate JSON** rules work as with generated code.

**Tip:** when both the generated Dart and a `.proto` file define a message or method, the generated Dart wins: it's
what the app runs. Supported: proto2, proto3 and editions files with packages, imports, nested messages and enums,
maps, oneofs, `json_name` and services with streaming methods; options are ignored, and `extensions` and groups are
skipped with a problem. Imports resolve among the loaded `.proto` files by path suffix, and `google/protobuf/*` types
are built in. The search skips `node_modules`, `build`, `.dart_tool`, `Pods` and `.git`, and reads up to 2000 `.proto`
files of up to 2 MB each, with a time budget per file; a name longer than 512 characters skips its file. Problems are
reported by `get_status` and `get_grpc_schema`.

## Fail, slow down or block gRPC calls

You'll check how your app handles gRPC errors, deadlines and slow streams.

1. **Block this** on a gRPC call: the rule answers `14 UNAVAILABLE` ("Blocked by Flutter Intercept"). Pick
   **Connection reset** in the rule to reset the stream instead.
2. Or add a **Fault** rule for the method: **Connection reset** (the stream is reset), **Timeout (never answered)**
   (the app's deadline fires), **Truncated response** (headers and the first message, then a reset) or
   **DNS failure (host lookup)** (`14 UNAVAILABLE`).
3. Or slow it down: a **Throttle** rule or the **Network** picker adds latency before the first response bytes,
   limits bandwidth both ways, and fails the **Fail (%)** share of calls with `14 UNAVAILABLE`. **Offline** answers
   every gRPC call with `14 UNAVAILABLE`.

**You should see:** the row with the status your app received, marked blocked or simulated, and your app's error
handling run.

**Tip:** only **CORS** and HTTP **Mock response** rules don't apply to gRPC (use a **gRPC mock**): such a rule never
matches a gRPC call (the next rule is tried), and the rule editor says so. gRPC over TLS that isn't decrypted can only be
blocked or failed: the connection is then held without an answer, so the app's deadline fires and nothing reaches the
server.

## See inside gRPC over TLS

You'll see the calls of a channel that uses TLS (`ChannelCredentials.secure()`).

By default such a channel trusts only the system's root certificates, never Flutter Intercept's CA, and Flutter
Intercept installs nothing on your devices to change that. So the connection is passed through: listed with a lock
as "gRPC over TLS — not decrypted", with its timing and encrypted byte counts. On an **iOS simulator**, the simplest
way in is to let the simulator trust the CA for the session: see
[See TLS gRPC on the iOS simulator](#see-tls-grpc-on-the-ios-simulator). Elsewhere, if your **debug** builds can trust
Flutter Intercept's CA:

1. Let the channel accept certificates issued by Flutter Intercept, in debug builds only:

   ```dart
   import 'package:flutter/foundation.dart' show kDebugMode;
   import 'package:grpc/grpc.dart';

   final channel = ClientChannel(
     'api.example.com',
     options: ChannelOptions(
       credentials: ChannelCredentials.secure(
         // Debug builds only. Called only when the normal certificate check fails.
         onBadCertificate: kDebugMode
             ? (cert, host) => cert.issuer.contains('Flutter Intercept')
             : null,
       ),
     ),
   );
   ```

2. Add the host to `flutterIntercept.grpc.decryptHosts`, for example `["api.example.com"]` (globs such as
   `*.staging.example` work too).
3. Restart the app: an open channel keeps its connection.

**You should see:** that host's calls as normal gRPC rows with their messages, instead of a tunnel.

**Tip:** never ship this callback in a release build: it accepts any certificate whose issuer names Flutter
Intercept. When the proxy is off, the real server's certificate passes the normal check and the callback isn't used.
Instead of the callback you can pin the CA in debug builds: save it with **Flutter Intercept: Save CA Certificate…**
and pass its bytes as `ChannelCredentials.secure(certificates: …)`; that channel then fails while interception is
off. Listing a host whose app doesn't trust the CA makes its TLS handshake fail: when gRPC connections to a host keep
closing, the app connects to it directly for 30 s and a warning says so. A host in `flutterIntercept.tlsPassthrough`
is never decrypted.

## See TLS gRPC on the iOS simulator

You'll see the calls of a TLS channel with default credentials (`ChannelCredentials.secure()`) on the iOS simulator,
without changing the app.

1. Open your **user** settings (**Preferences: Open User Settings**) and turn on
   `flutterIntercept.grpc.trustOnSimulator`. Workspace, folder and launch.json values are ignored.
2. Pick an iOS simulator and press **F5** (debug or profile). Before the app is built, Flutter Intercept adds its CA
   certificate to that simulator's trusted roots.
3. Make the app call the server.

**You should see:** the status line say "iPhone 17 trusts the Flutter Intercept CA until the session ends ·
decrypting all TLS gRPC", and the TLS calls listed as normal gRPC rows with their messages instead of
"gRPC over TLS — not decrypted".

**Tip:** without the setting, **Flutter Intercept: Trust the CA on this iOS Simulator** does the same for the running
session's simulator (only `flutterIntercept.grpc.decryptHosts` hosts are then decrypted), and **Flutter Intercept:
Remove the CA from this iOS Simulator** takes it away early. What changes and how it's undone:

- Only one certificate is added: Flutter Intercept's CA (never its key), to that simulator only. While it's there,
  every app and Safari on that simulator trust it.
- Only that certificate is removed, never the simulator's other certificates (the keychain is never reset). That
  happens when the last session on that simulator ends, when you turn the setting off, or when the proxy stops.
  After a crash, it happens at the next start. A CA you had already trusted yourself is left in place.
- TLS gRPC to every host (except `flutterIntercept.tlsPassthrough` hosts) is decrypted only while every running
  intercepted session is on a trusting simulator. If one runs elsewhere, only the `grpc.decryptHosts` hosts are.
- An app that pins its own certificate rejects the proxy's. After a TLS alert, or two rejected handshakes within a
  minute, that host is passed through undecrypted for 10 minutes, with a note "… pins its certificate; passed
  through undecrypted". The app sees one or two failed connects and retries as usual. `grpc.decryptHosts` hosts
  are never passed through this way.
- Physical iPhones, Android emulators and phones, and macOS desktop are never changed. The simulator must be booted.
  If its trust store doesn't look as expected, nothing is added and the panel says why.
- Once a call is decrypted, the proxy connects to the server itself and checks the server's certificate the normal
  way. A development server with a **self-signed** certificate (one your app accepts with `onBadCertificate`) then
  fails with gRPC status 14 "… self signed certificate". Keep such a host out of decryption by adding it to
  `flutterIntercept.tlsPassthrough`, or give the server a certificate from a CA the machine trusts.
- Android Studio / IntelliJ: tick **Make iOS simulators trust the Flutter Intercept CA during a session** under
  **Settings → Tools → Flutter Intercept → gRPC**. CLI: `--trust-simulator`.

## Change gRPC metadata and trailers

You'll add, change or remove a gRPC call's metadata and trailers while the real server answers.

1. Select a gRPC call and pick **More rules…** → **Rewrite this…**. The rule editor opens, unsaved, with a
   **Rewrite** rule for exactly this method.
2. Under **Request**, **Set headers** / **Remove headers** change the metadata the server receives, for example
   `x-feature-flags: new-cart`. Under **Response**, they change the response headers the app sees.
3. **Set trailers** / **Remove trailers** (marked **gRPC only**) change the trailers that end the call, for example
   remove `x-debug-info`. Then **Add rule**.

**You should see:** the call answered by the real server, with a "Rewritten: metadata" note and your changes in its
request headers, response headers and **Trailers**.

**Tip:** only custom metadata can change. Pseudo headers (`:path`, `:authority` …), `content-type`, `te`,
`grpc-encoding`, `grpc-accept-encoding`, `grpc-status`, `grpc-message`, `grpc-timeout` and
`grpc-status-details-bin` are refused, and so are names that aren't valid header names, connection headers in
trailers (`connection`, `host`, `content-length` …) and values with line breaks. The panel, the rules file and agents
apply the same checks. Binary metadata (names ending in `-bin`)
takes base64 values. **Replace in body** and **Status** don't apply to gRPC (the body is protobuf): such a rule still
changes the metadata, and the editor and the call say so. To change the status, use a
[breakpoint](#pause-and-edit-grpc-messages) or a [script](#change-grpc-calls-with-a-script); to change fields, use
[Mutate JSON](#change-fields-in-grpc-responses). Trailers are ignored for HTTP requests. A shared rule that changes
request metadata waits for your approval, like an HTTP header rewrite.

## Change gRPC calls with a script

You'll run your own JavaScript on each message of a gRPC call and on its final status.

1. Select a gRPC call and pick **More rules…** → **Script for this…** (or **Add rule**, a URL such as
   `*/shop.v1.CartService/AddItem` and **Script (JS)**).
2. Write the gRPC hooks, or click **Start from the template**:

   ```js
   // Each message of a matching call, both ways.
   // message: { path, dir: 'send' (app → server) | 'receive', index, json?, base64, size }
   function onGrpcMessage(message, context) {
     if (message.dir === 'receive' && message.json) {
       context.log('message', message.index, 'of', message.path);
       return { json: { ...message.json, quantity: 3 } };
     }
     return undefined; // unchanged
   }

   // The end of the call, before the app gets it.
   // status: { path, code, message?, trailers }
   function onGrpcStatus(status, context) {
     if (status.path.endsWith('/AddItem')) return { code: 14, message: 'backend down' };
     return undefined;
   }
   ```

3. Click **Add rule** and make the app call the method.

**You should see:** the edited messages (badged **edited** in **Messages**, dropped ones **dropped**), the status you
returned, and the script's lines in the call's **Script log**.

**Tip:** `json` is the message decoded with your app's schema (absent without one); `onGrpcMessage` may return
`undefined` (unchanged), `{ json }` (encoded with the schema), `{ base64 }` or `{ drop: true }`. `onGrpcStatus` may
return `{ code, message, trailers }` (code 0–16; trailers are custom metadata, as at a breakpoint). `onRequest` /
`onResponse` are never called for gRPC calls, and the gRPC hooks never for HTTP: a script without `onGrpcMessage` or
`onGrpcStatus` lets gRPC calls through unchanged, at full speed. Each hook call gets 200 ms. Messages over 1 MB
aren't passed to the script, and at most 1000 messages per call are; the rest go through unchanged, with a note. If
a hook throws, times out, returns something invalid or JSON that doesn't fit the schema, the original message or
status goes on and the error is in the **Script log** (unlike HTTP, where the app gets a 502). Edited messages are
sent uncompressed.

## Send gRPC calls to another server

You'll point a gRPC service at staging or a local build of it without changing the app's channel.

1. Select a gRPC call and pick **More rules…** → **Map this to another server…** (or **Add rule**, a URL such as
   `*/shop.v1.CartService/*` and **Map remote**).
2. In **Forward to**, enter the server's origin: `http://localhost:9090` for a plain-text (h2c) server, or
   `https://grpc.staging.example.com` for one with TLS. A URL prefix works as for HTTP.
3. Tick **Keep the original Host header** only if the target needs the app's `:authority`, then **Add rule**.

**You should see:** the calls answered by the target, with a "Mapped to …" note, while the row keeps the app's URL.

**Tip:** `http://` targets get HTTP/2 over plain text, `https://` targets TLS with HTTP/2; the target's certificate is
checked as usual, and a client certificate configured for the new host is presented. `:authority` becomes the
target's host unless you keep the original. Calls keep their metadata, tokens included, so map only to servers you
trust. A shared rule mapping to a non-local server waits for your approval, and AI agents can only map to local
servers. It works for every call the proxy can read (plain text, and hosts in `flutterIntercept.grpc.decryptHosts`);
gRPC over TLS that isn't decrypted can't be mapped.

## Resend a gRPC call, or edit it and resend

You'll send a gRPC call again without the app, unchanged or with other messages.

1. Select a finished gRPC call (it ended with a status).
2. Click **Resend** to send its recorded request messages and metadata again.
3. Or click **Edit and resend**: change the method in the URL (`…/shop.v1.CartService/AddItem`), the metadata under
   **Headers**, and the **Request messages**, as **JSON (encoded with the app's schema)** or **Base64 protobuf**.
   **+ Add message** adds one. Click **Send** (**Ctrl/Cmd+Enter**).

**You should see:** a new row marked **resent**, with a link back to the original, every response message, the
status and the trailers.

**Tip:** the proxy opens its own HTTP/2 call to the server in the URL, sends the messages uncompressed and
half-closes. Unary and server-streaming calls behave as from the app; client-streaming and bidi calls send all their
messages first, then half-close. Up to 100 messages, 4 MB each and 16 MB in total. The deadline is 60 s unless you add a
`grpc-timeout` header; after it the call is cancelled. `content-type`, `te`, `grpc-encoding` and pseudo headers are
set by the proxy. Rules, the network profile and replay apply to a resent gRPC call, as they do to the app's calls.
**Resend** is disabled when a request message was too large to record in full (64 KB); use **Edit and resend**. A
call recorded from a physical iPhone is resent only while that session's LAN mode is on, and only to servers it
allows.

## Copy a gRPC call as grpcurl

You'll turn a recorded gRPC call into a `grpcurl` command that calls the real server again.

1. Select a gRPC call (HTTP/2 or gRPC-Web) and open **Copy as…** in the detail pane (or right-click the row).
2. Pick **Copy as grpcurl** and paste it into a terminal:

   ```sh
   # Without -proto, the server must support gRPC reflection (this method's schema isn't from a .proto file in the workspace).
   grpcurl \
     -plaintext \
     -H 'x-tenant: acme' \
     -d '{"itemId":"42","quantity":2}' \
     localhost:50051 shop.v1.CartService/AddItem
   ```

**You should see:** the server's answer as JSON, printed by grpcurl.

**Tip:** `-plaintext` is added for `http://` (h2c) calls. TLS calls are verified as usual: the snippet never adds
`-insecure`, because it talks to the real server, not to Flutter Intercept. `-d` is the request message as JSON when
your schema decodes it (a client-streaming call: every request message, in grpcurl's format); without a schema, or
for a message cut at 64 KB, a comment says so and you add `-d` yourself. When the method comes from a `.proto` file
in the workspace, the snippet adds `-import-path` and `-proto` (run it from the workspace folder); otherwise the
server must offer gRPC reflection. Protocol headers (`content-type`, `te`, `grpc-timeout` …) and the browser's
headers are left out; the rest, auth tokens included, are kept, so check the command before sharing it. The host is
the one the app used (for example `10.0.2.2` from an Android emulator). A gRPC-Web call is copied as native gRPC, so
the server (or its gateway) must accept native gRPC. Agents get the same with `get_request` `snippet: "grpcurl"`,
redacted.

## See gRPC-Web calls from Flutter Web

You'll see the gRPC-Web calls of a Flutter Web app as gRPC calls, with their messages, and change them like any gRPC call.

1. Use grpc-dart's `GrpcWebClientChannel` as usual, for example
   `GrpcWebClientChannel.xhr(Uri.parse('https://api.example.com'))`. Nothing to add to the app.
2. Pick **Chrome** and press **F5** (see [Run a Flutter Web app in Chrome](web-and-sockets.md#run-a-flutter-web-app-in-chrome)).
3. Each call is one row with a **gRPC-Web** badge (**gRPC-Web (text)** for `grpc-web-text`), the method as the path,
   the gRPC status and the message counts. Filter them with `grpc:web`.
4. Select one. As for any gRPC call, the details show the status, the **Trailers** and, in **Messages**, every message
   decoded with your app's schema. They also show the HTTP side: the request's CORS preflight and an **HTTP body
   (gRPC-Web frames)** summary.
5. **Mock this** creates a gRPC mock from the call; **Block this** makes it fail with `14 UNAVAILABLE`.

**You should see:** the mocked call answered in gRPC-Web format (HTTP 200, the messages, then the trailer frame), and
your app receive your messages and status. The server isn't contacted.

**Tip:** breakpoints hold single messages and the end of the call, as in
[Pause and edit gRPC messages](#pause-and-edit-grpc-messages); **Mutate JSON**, the gRPC script hooks and **Resend** /
**Edit and resend** work too. Rewrite (headers), Map Remote, throttle, faults, CORS (dev only) and the network profile apply
as to any HTTP request. A gRPC mock's **Gap (ms)** doesn't apply
(gRPC-Web sends one body). Mock answers carry CORS headers when the browser sent an `Origin` and expose
`grpc-status` / `grpc-message`; a matching mock also answers the browser's preflight. Long and streamed responses
are read as they arrive, with the same caps as gRPC (64 KB kept per message).

[Back to the guide](README.md)
