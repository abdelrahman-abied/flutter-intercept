# Changelog

## 0.20.0

### When no request shows up

- **Why is there no traffic?** in the empty panel looks for the reason, for example an app that was started before Flutter
  Intercept, a lost USB connection, a native HTTP client, or filters that hide everything. It says whether it found the reason
  or only suspects it, and most reasons have a button that helps.

### First steps

- **Try with sample traffic** fills the panel with made-up requests, so you can look around without an app. It closes when your
  app starts.
- A walkthrough in four steps: run the app, look at a request, answer it yourself, find what broke the app.

### Tell a colleague about a request

- **Copy → Report…** writes a request, its answer and the app error it caused as text for an issue or a chat. Secrets that are
  recognised are removed; read it before you send it.

### Resilience check

- Two more bad answers: **wrong types** (a text where the app expects a number, and so on) and **broken JSON**.

### Windows and Linux

- Tested in VS Code on both for the first time, on GitHub's machines. Rules, recordings and source links now work with the way
  Windows writes paths.

### AI agents

- New tool `why_no_traffic`, and `get_request` can give the report of a request.
- Secrets are recognised in more places: GraphQL variables, addresses inside addresses, name and value pairs, private keys.

### Fixes

- An app that calls `http://user:password@host/` got an error while it was intercepted.
- A request changed at a breakpoint was reported as going around the proxy.
- A compressed event stream of more than 64 MB could stay "pending" for ever.

### README

- One page now. Everything else moved to the [guide](../../docs/guide/README.md).

## 0.19.0

### WebSockets without a server

- **WebSocket mock**: a rule that answers a socket in place of its server. Messages when the connection opens, replies to what
  the app sends (with its `id` in them), a message every second, a close after a time.
- **Mock this** on a recorded WebSocket makes such a rule from what the server said.

### Several apps at once

- Run two apps, or one app on two devices: each has a button in the filter row, `app:shop` filters too, and restarts, app
  errors and request details name the app.
- An app error is only linked to requests of its own app, and the resilience check asks which app to test.

### gRPC-Web like gRPC

- Breakpoints on single messages, **Mutate JSON**, scripts and **Resend** now work on gRPC-Web calls from Flutter Web.

### Collections

- `PATCH` with a JSON Patch (`application/json-patch+json`) changes remembered data, all steps or none.
- Bruno collections in the newer YAML format (`opencollection.yml`) can be linked like those with a `bruno.json`.

### App errors in CI

- The command line tool and the GitHub Action list the app errors of a test run, each with its likely request.
  `--app-errors fail` turns one into a failed run.

### AI agents

- New tools `add_ws_mock`, `send_ws_message`, `run_resilience_check` and `get_resilience_check`. The two that change something in
  the running app, and the mock, need your confirmation, and a check an agent started shows the same bar with **Stop**.
- With several apps running, `list_requests`, `get_status` and `list_app_errors` name the app.

### Fixes

- The resilience check could not restart the app when a session in profile mode ran next to the one in debug mode.
- On replayed WebSockets the proxy kept a copy of everything it had sent.
- A gRPC-Web call whose page was closed stayed "pending" in the list.
- Event streams and cut-off answers: a header value with letters like "é" reached the app encoded twice.
- Fields of the rule editor ran out of the pane when it was narrow.

## 0.18.0

### Which response broke the app?

- **App errors** lists the errors your app didn't catch, each with the request that caused it and the reason in words: *"`name` is
  null in this response, the app expects String"*. Click the line of code, look at the request, or press **Mock this** to try
  the fix. When the evidence is weak it says "possibly related".
- **Resilience check** gives your app bad answers on purpose for the endpoints you pick (500, 401, no answer, offline, empty,
  null fields) and shows which ones end in an app error. Only GET requests, and it never changes what your server gets.
- **Screens and restarts**: each request shows the screen that was open (filter with `screen:/cart`), and a line in the list
  marks where the app was restarted. **Since last restart** hides what came before.

### WebSocket messages

- **Send a message…** to the server, or to the app as if the server had sent it.
- **Pause and edit messages**: a breakpoint on a `ws://` or `wss://` address holds each message, or only those that contain a
  text. Change it, let it go or drop it.

### Files

- **Open file…** shows a HAR file from Chrome, Charles, Proxyman or a teammate in the same view: filter, compare it with live
  requests, generate a model, or **Mock this**. Saved recordings open the same way.
- **PDF pages** are shown in the panel with **Show pages**.

### Lighter

- Loading the extension takes almost 40 % less time, because the MCP server is loaded later and only when agents have access.
- Long bodies stay out of the panel until you look at them: for 1000 answers of 100 KB, 2.4 MB of memory instead of 105 MB.

### AI agents

- New tool `list_app_errors`; `get_request` shows the errors a response caused and its screen, and `list_requests` filters
  by `screen` and `sinceRestart`.
- With redaction on, error texts are redacted like bodies. Once a rule has answered something, agents see less of them, so
  that an error can't confirm a guess about a hidden value.

### Security and fixes

- A generated entry is never written through a link in the project, which could have led outside of it.
- A redacted HAR file could still show a whole redirect address.
- A wrong passphrase of a client certificate was sometimes reported as an unknown decoder problem.
- When a launch can't be prepared, the app starts without interception and a message says why.
- Colours of status codes, badges and error texts are easier to read in light themes.
- In dark themes an empty round button looked like the chosen one, for example in the rule editor.
- Reviewed independently before the release: docs/REVIEW-18.md.

## 0.17.0

### A calmer panel

- **More room for your requests.** The tabs and session controls are one row, the filters another, and warnings share one
  line (**Show all** opens them in full). In a 480 px high panel with an approval and three warnings, the list starts at
  93 px instead of 237 px and shows 15 requests instead of 9.
- **Nothing was removed.** Every control of 0.16.0 is still there; the request's buttons are grouped (rules, resend, copy
  and generate) and their labels are shorter in small panes.
- Clearer states, focus and colours in dark, light, high contrast and Android Studio themes, and a layout that works next
  to your code as well as below it.

### See files and tokens

- **Uploaded forms** show each part: fields, images and files. **SVG** images get a preview and their source, **PDF**
  files a card.
- **Open** shows an image or PDF in its viewer, and **Save…** writes any body, or one part of an upload, to a file.
- **Decode** reads a JWT in an `Authorization` header or in JSON: its claims, and whether it had expired when it was sent.
  Its signature isn't checked.

### Find requests your app could avoid

- **Issues** in the filter row counts duplicate requests and N+1 (one request per item of a list), with what they cost
  and the line of code that sends them. **Show requests** lists only those; **Hide** the ones that are on purpose.

### Compare two requests

- **Select for compare**, then **Compare with…** (right-click a row), or **Compare with original** on a resent request,
  opens both in the diff editor. Secrets are hidden; the diff only says whether they differ.

### Faster

- Busy sessions send the panel far fewer messages once 1000 requests are recorded, and the panel filters the list once per
  change.
- Apps without a gRPC package start without the gRPC hook.
- The log says how long a launch took to prepare, step by step, and when the app's first request came.
- Launches on the desktop and on iOS simulators no longer wait for `adb`.
- Measured in docs/PERF-7.md.

### Agents

- `list_requests` takes `issue` (`duplicate`, `n+1` or `any`), `get_status` counts them, and `get_request` takes
  `compareWith` for a diff of two requests.

- Redaction hides more: secrets in URLs inside headers and JSON values, sign-in codes (`?code=…`), `;jsessionid=…`, JSON
  inside a JSON string, and named fields in XML, HTML and plain text.

### Fixed

- With two traffic views open, one of them could miss an update of the **Auth** tab.
- When the debugger doesn't answer a `hot_restart`, the agent is told so after 45 s. Before, it saw only its own client's
  time-out.
- The file and line next to **Called from** looked like a link but did nothing. A click now opens the code.
- Background isolates stay intercepted when another debugger resumes one of them first.
- Saving an export over a symbolic link replaces the link; it no longer writes to the file behind it.
- gRPC without TLS could fail with "Protocol error" behind an upstream proxy, most often on Linux.
- Bundled libraries with known security advisories are updated (`ws`, `zod`, `hono`, `semver`, `fast-uri`).

## 0.16.0

### Collections that remember

- **Your collection now remembers what the app sends.** `POST` adds a record, `GET` lists and reads the current data,
  `PUT` and `PATCH` change it, and `DELETE` removes it — all in memory while your app keeps calling its real URLs.
- **Found automatically.** REST list and item routes (such as `/todos` and `/todos/:id`, including nested ones like
  `/users/:userId/orders`) are detected from the collection and start from its saved examples (or generated bodies
  when an OpenAPI file has no written example).
- **Your examples stay in charge.** Examples decide the status code, headers, server-made fields on create, and list
  wrappers (with total counts recomputed and paging, sorting and exact-match filters respected when the collection uses
  them). IDs keep their type (integers stay integers, UUIDs stay UUIDs, strings stay strings) so Dart `fromJson`
  doesn't break.
- **A chosen example still wins.** Picking an example like "Wrong password" or a `404` still answers with that static
  example; **Reset** brings remembered data back. Your own rules still run first.
- **Data view and Reset data.** Expand a collection and switch between **Requests** and **Data** to see the remembered
  records in a table or as JSON, filter them, edit, add or delete records, turn remembering on or off per resource, or
  fix an id field (for you only until **Save for the team**). **Reset data** puts everything back to how it started.
- **Snapshots to share a scenario.** **Snapshots ▾ → Save…** writes the current data to
  `.vscode/flutter-intercept/snapshots/<collection>/<name>.json`, ready to commit for the team, with secret-looking
  fields and token-like values blanked automatically. **Load ›** jumps straight to a snapshot, and a collection can
  start from one instead of its examples.

### A fake backend from your real traffic

- **One click from a session or a recording.** Open **Collections → Make a fake backend from this session** (or
  **More → Make a fake backend from this session**, **Flutter Intercept: Make a Fake Backend from This Session…**, or
  **Recordings → Make a fake backend**) to turn what the real server answered into a working, remembering collection.
- Pick which servers to include (your app's JSON APIs are preselected), name it, and choose whether unrecorded requests
  fall back to the real server or fail as if offline.
- **Sanitised by default.** Credentials, auth headers, cookies and signed URL tokens are always removed; personal data
  (e-mails, phone numbers, addresses, coordinates) is replaced by default (with a switch in the dialog). Example bodies
  still hold real data from the server — the file opens so you can review it before committing.

### Out-of-date collections

- While your app talks to the real server, Flutter Intercept compares real JSON answers against your linked
  collections' examples (including collections turned off for you) and shows one quiet line when a collection is out of
  date (new, removed, retyped or newly nullable fields, or a status with no example).
- Click the **Out of date** line (or an endpoint's **out of date** badge) to see what changed, then choose **Update
  example** (opens a diff preview and asks before editing the team file, or copies the updated JSON for YAML /
  generated examples), **Add as a new example**, or **Ignore** until the server changes again. Turn off with
  `flutterIntercept.collectionDrift`.

### Sign-in that works

- Collections with a login request gain an optional **Sign-in** switch in the **Data** view (off by default, so a
  collection never starts rejecting requests on its own).
- **Light simulation, never passwords.** Any login request is accepted — no password is ever read, stored or kept — and
  answers with fresh tokens shaped like your login example (JWT-shaped when the example uses a JWT).
- Tokens expire after a configurable lifetime (60–86 400 s, default 3 600 s); refresh requests trade a known refresh
  token for a new pair, logout ends the session, and protected requests without a valid token answer `401`.
- Choose whether only requests the collection marks or **all** (except login, signup, refresh and logout) need a token,
  and click **Sign everyone out** to expire every access token at once while keeping refresh tokens so you can test
  token refresh.

### Examples chosen by the request body

- When an endpoint has examples with different saved request bodies (Postman `originalRequest`, OpenAPI paired request
  and response `examples`, or Bruno request bodies), Flutter Intercept picks the matching example automatically — for
  instance returning **Wrong password** when the request sends that body.
- The **Requests** view notes which request fields trigger each example; picking an example by hand still wins.

### Made-up values

- Dynamic placeholders in example bodies and headers (`{{$randomUUID}}`, `{{$guid}}`, `{{$isoTimestamp}}`,
  `{{$randomEmail}}`, `{{$randomFullName}}`, `{{$randomInt}}` and friends) are filled in at answer time.
- Pick per collection in **Data → Made-up values**: **New every time** (default in the IDE), **Same every run**
  (reproducible for tests, default in the CLI), or **Fixed**.

### More sources

- **Swagger 2.0** (JSON or YAML), **Insomnia** (v4 JSON and v5 YAML, including embedded specs and mock routes) and
  **Bruno** folders (pick `bruno.json`; watched for edits; scripts, tests, secret variables and `.env` are never read).
  Each collection carries a badge for its source format.

### Faster with big collections

- Matching requests against collections uses a method, host and path index instead of scanning every rule one by one,
  keeping non-matching requests fast even with thousands of endpoints.

### Agents

- New tools: `get_store`, `set_store`, `store_snapshot`, `mock_from_traffic` (supports `dryRun`) and
  `update_collection_example` (returns the diff only — agents never change the team's collection file).
- `expire_token` signs everyone out on a collection with sign-in turned on (expiring access tokens while keeping
  refresh tokens) instead of adding a temporary 401 rule.
- `list_collections` and `get_collection` report out-of-date findings (field paths and types only, never values).

### Also

- CLI: `--collection-snapshot`, `--no-collection-store`, `--collection-seed`, `--collection-dynamic`,
  `--collection-auth`, `--collection-auth-ttl` and `--record-collection`,
  plus Swagger 2.0, Insomnia and Bruno collections.
- The Android Studio / IntelliJ plugin gets the same 0.16.0 collection features in the same panel.
- The extension is about 287 KB larger (the remembered data, the new readers and the traffic tools).

## 0.15.0

### Mock from a collection — no test server needed

- **Point Flutter Intercept at your team's Postman collection or OpenAPI 3 document** (JSON or YAML) and every request
  in it is answered from its saved examples. Your app keeps calling its real URLs; nothing changes in its code.
  **Mock from a Collection…** is in the new **Collections** tab and the command palette.
- **Postman** v2.0 / v2.1 with folders, `:id` and `{{variable}}` URLs, several examples per request (pick which one
  answers, e.g. "Wrong password" to test your error screen) and examples chosen by query parameters (`?page=2`).
  A Postman environment file fills `{{baseUrl}}`; its values never leave the extension.
- **OpenAPI 3.0 / 3.1**: written examples first; without one, a body generated from the schema (the same every time).
- **A request with no example** answers `501` with a clear message, and the panel offers **Mock it with a rule**.
  Requests the collection doesn't know go to the real server, or fail like offline with one switch.
- **Shared, but your changes stay yours.** The link lives in `.vscode/flutter-intercept.json` for the team and the
  collection file is watched. Turning a collection off, picking an example or turning a request off is **for you
  only** until you choose **Save for the team**; **Reset** puts the team's settings back.
- **Safe by default.** Answers that would redirect the app, set cookies, change CORS / CSP or serve HTML / JS are sent
  without those parts until you approve the collection once (**Review & approve**); plain JSON answers are never
  affected. An edit to the collection, a git checkout or a new `baseUrl` asks again.
- **What's missing**: the Collections tab lists the requests your app sent that the collection doesn't have, and the
  ones answered 501, each with **Mock it with a rule**.
- **Copy without credentials**: importing a file from outside the project copies it in with auth blocks, secret
  variables, credential headers and request-body passwords removed.
- Your own rules always run first, so a fault, a breakpoint or another mock still wins over the collection.

### Agents

- New tools: `list_collections`, `get_collection`, `get_collection_example`, `import_collection`, `set_collection`.
- Every request a collection answered says so (`collection: {id, endpoint, example}`), a request can be named by its
  id (`set_collection {request, example}`), and `list_collections` shows what the collection lacks.
- Changes an agent makes are for you only by default (no diff in the team's file); agents can't approve a collection.

### Also
- The Android Studio / IntelliJ plugin and the CLI (`--collection`, `--collection-env`, `--collection-var`,
  `--collection-unmatched`) support collections too.
- The extension is 136 KB larger (the parsers and a YAML reader, loaded only when a YAML file is imported).
- Fix: `stop_app` no longer reports "Canceled" when the app did stop (VS Code can cancel the stop request while the
  session is ending).

## 0.14.1

### What the server sees, and turning automatic passthrough off

- The **Add client certificate** popup has a third part, **What the server sees**: the server gets the same
  certificate, but the connection comes from Flutter Intercept instead of your app and looks a little different; most
  servers don't notice, some security systems do. Use a certificate you're allowed to use for testing, ideally with a
  development or staging server.
- A request that taught Flutter Intercept to pass a server through says that the server may have logged one refused
  connection from your computer (the first try, without the app's certificate).
- New setting `flutterIntercept.autoPassthrough` (default on). Off: Flutter Intercept never tries such a server on its
  own — no passthrough, no check — and those requests keep failing with the reason until you add the certificate.
- **Add client certificate…** is also offered on a request whose server needs the app's certificate when nothing was
  passed through (automatic passthrough off, or a rule of yours keeps the server decrypted).
- Agents: `get_status` shows `autoPassthrough`; `list_requests` / `get_request` show `needsClientCertificate`; HAR
  `_needsClientCertificate`.

### Fix
- After you remove or change a client certificate, the server no longer sees the old one: Flutter Intercept drops
  the connections and TLS sessions it opened with it (before, a server could still resume such a session for a short
  while inside VS Code).

## 0.14.0

### Apps with their own certificate (mTLS)

- **Servers that need the app's own certificate keep working.** When a server asks for a client certificate the proxy
  doesn't have (a TLS `certificate_required` alert, a handshake failure confirmed by a short probe that sees the
  server ask for a certificate, or nginx's "No required SSL certificate was sent"), the first request fails once with
  a clear explanation. From then on that server is passed through **without decryption**, so the app talks to it
  directly with its own certificate and key, which Flutter Intercept never sees. Its keep-alive connections are
  closed so the next request already goes direct. It lasts until the proxy stops, **Try decrypting again**, or a
  certificate is added for it.
- **Apps that reject the proxy's certificate** (their own trusted roots, pinning in the TLS handshake) are handled the
  same way for HTTPS, as 0.13 did for gRPC: that server is passed through for 10 minutes after a TLS alert, or after
  two rejected handshakes within a minute.
- Never automatic when a rule of yours targets that server (so mocks and breakpoints keep working), while a recording
  is replayed, or when a certificate is already configured for it (then the server rejected that certificate, and the
  request says so).
- **Add client certificate…** on such a request (the server is filled in), or from the new **Client certificates**
  item in the status line, or **Flutter Intercept: Add Client Certificate…** in the palette: choose a PKCS#12 file or
  a PEM certificate and key, type the passphrase, save. The popup explains why the certificate is needed and that it
  stays on your computer. The file stays where it is (its location goes to the user-level
  `flutterIntercept.clientCertificates`), the passphrase to VS Code's secret storage; the panel never sees the path.
  The same list removes certificates and lets passed-through servers be tried again. No settings.json editing.
- Passed-through rows say why ("This server needs the app's own certificate: passed through without decryption.").

### Agent API
- `get_status` shows `learnedPassthrough` (host, port, reason, until). `list_requests` / `get_request` show
  `learnedPassthrough` on the request that failed and on the passed-through tunnels; HAR `_learnedPassthrough`.
- Agents can't add, read or remove certificates, and can't make a server be tried again.

### Fixes
- The panel dropped the host's answer to "decode this gRPC message" (since 0.10): decoding a gRPC call on demand in
  the panel works again.

### Performance, quality and security
- **Performance** (docs/PERF-2.md): no measurable cost on HTTPS; a server that needs a client certificate is learned
  in about a fifth of a second with a single probe, then costs almost nothing per request (0.13 failed every request).
  Spare connections an app drops no longer count as pinning. The extension is smaller: 2.59 → 2.51 MB.
- **Quality** (docs/QUALITY-2.md): one shared module for learned-host keys and limits, client-certificate code out of
  activation, long functions split.
- **Security** (docs/REVIEW-14.md, all findings fixed): a server can only make the proxy learn its own address;
  pins are per device; removing a certificate is confirmed by VS Code; a failed save keeps the previous passphrase;
  certificate locations aren't copied by Settings Sync (`machine` scope).

## 0.13.0

### gRPC-Web, grpcurl and TLS gRPC on the iOS simulator

- **gRPC-Web shown as gRPC.** Flutter Web's `GrpcWebClientChannel` calls (`application/grpc-web`, `+proto` and
  `grpc-web-text`) are listed as gRPC calls with a **gRPC-Web** badge: the method, the gRPC status, the trailers
  (from the trailer frame or a trailers-only answer) and every message, decoded with the app's schema. Streamed
  responses are read as they arrive. Filter with `grpc:web`. **gRPC mock** rules answer them in gRPC-Web format, with
  CORS headers and a local preflight. **Block** answers `14 UNAVAILABLE`. Every other rule treats them as HTTP
  requests. Not yet for gRPC-Web: message-level breakpoints, Mutate JSON (passed through with a note), gRPC script
  hooks, and resend (refused).
- **Copy as grpcurl** on gRPC calls (HTTP/2 and gRPC-Web): `-plaintext` for h2c, the metadata without protocol
  headers, `-d` with the request message(s) as JSON when the schema decodes them, and `-import-path` / `-proto` when
  the method comes from a `.proto` file in the workspace (otherwise a note that the server needs reflection). TLS is
  always verified: never `-insecure`.
- **TLS gRPC on the iOS simulator, opt-in.** `flutterIntercept.grpc.trustOnSimulator` (user settings only, off by
  default) makes the session's booted iOS simulator trust the Flutter Intercept CA. TLS gRPC with default credentials
  is then decrypted with no app change. New commands: **Trust the CA on this iOS Simulator** and **Remove the CA from
  this iOS Simulator**.
  - Only that certificate is added (never the key), and only it is removed: at session end, when the setting goes
    off, when the proxy stops, or after a crash at the next start. A CA you trusted yourself is left in place.
  - Every TLS gRPC host is decrypted only while every running session is on a trusting simulator.
  - A host whose app rejects the proxy's certificate (a TLS alert, or two rejected handshakes within a minute) is
    passed through undecrypted for 10 minutes, with a note.
  - Physical iPhones, Android and macOS are never changed.
  - The panel's status line names the trusting simulators.
- **Notes.** Informational lines (a rule that didn't apply, a message too large to pause) are now notes on the
  exchange, shown in the details, in HAR exports (`_notes`) and to agents (`notes`). `error` is only set for real
  failures.

### Agent API
- `get_request` takes `snippet: "grpcurl"` for gRPC calls, built from the redacted view.
- gRPC-Web calls are `kind: "grpc"` with `grpc.web` (`"binary"` / `"text"`), also in HAR (`_grpc.web`).
  `add_grpc_mock` and `add_block` answer them, and `resend_request` refuses them.
- `get_status` shows `grpc.simulatorTrust` (the simulators and whether every TLS gRPC call is decrypted). No agent
  tool can add or remove the trust.
- `get_request` / `list_requests` return `notes`.

### Behaviour changes
- One set of rule checks for the panel, the rules file, agents and the proxy:
  - A Map Remote target with a `?query` is refused everywhere. Such a rule in a rules file now shows as invalid.
  - Sequences have at most 50 steps everywhere (the panel allowed 20).
  - Reserved gRPC metadata is checked more strictly, with one wording: invalid names, and connection headers in
    trailers and gRPC mock headers, are refused.
- A shared gRPC mock that sets cookies or `Access-Control-*` headers now waits for approval, like an HTTP mock.
- The script templates have one source (with the gRPC hooks), so a rule made from a request starts from the same
  template as one made in the editor.

### Performance
- Activation no longer loads the proxy: `require` of the extension ~124 → ~73 ms in the PERF-1 test build, and the
  bundle 2.77 → 2.53 MB (zod locales trimmed to English).
- Proxy: gRPC CPU per unary call −11%, server-streaming throughput +14%, HTTPS small responses −25% CPU per request.
  The exchange store no longer slows down when full, streamed messages are base64-encoded only when shown, and
  response bodies are no longer buffered twice. Details: docs/PERF-1.md.

### Quality
- The proxy is split into modules behind one context, and the extension's agent API, controller and webview state
  into smaller files. Reserved gRPC metadata, status names, limits and Map Remote checks come from one shared module
  (`@flutter-intercept/proxy/grpc-meta`). Every package type-checks in its tests. Details: docs/QUALITY-1.md.

### Security
- Independent review: docs/REVIEW-13.md (gRPC-Web, grpcurl and iOS simulator trust). The gRPC-Web reader is bounded
  by frames, decoded bytes and trailers, and its trailer maps are prototype-safe. Shared gRPC mock headers need
  approval. grpcurl never uses `-insecure`. Simulator trust ends with its session and when the setting goes off.
  Learned pins need a real certificate rejection and expire. The CLI's records live outside the project and are
  written symlink-safely.

## 0.12.0

### gRPC tools complete

- **Rewrite on gRPC calls.** Request metadata, response headers and, new, **Set trailers** / **Remove trailers**
  (custom metadata only). Pseudo headers, `content-type`, `te`, `grpc-encoding`, `grpc-accept-encoding`,
  `grpc-status`, `grpc-message` and `grpc-timeout` are refused, and `-bin` values must be base64. Body replacements
  and the status don't apply to gRPC: the metadata parts still apply, with a note.
- **Scripts on gRPC calls.** `onGrpcMessage(message, context)` sees every message both ways (`json` decoded with the
  app's schema, `base64`, `size`) and may return `{json}`, `{base64}` or `{drop: true}`; `onGrpcStatus(status,
  context)` may change the final code, `grpc-message` and trailers. HTTP hooks aren't called for gRPC and vice versa;
  a script without gRPC hooks lets gRPC calls through untouched. 200 ms per hook, messages up to 1 MB, at most 1000
  per call; a throw or an invalid return sends the original and logs the error. The script templates include both
  hooks.
- **Map Remote on gRPC calls.** A matching call goes to the mapped server over HTTP/2 (`http://` → h2c, `https://` →
  TLS), with `:authority` set to the new host unless **Keep the original Host header** is ticked, and a "Mapped to …"
  note.
- **Resend and Edit and resend for gRPC calls.** **Resend** sends the recorded request messages and metadata again;
  **Edit and resend** edits the method, metadata and messages (JSON encoded with the schema, or base64). The proxy
  opens its own HTTP/2 call: up to 100 messages (4 MB each, 16 MB in total), a 60 s deadline unless `grpc-timeout`
  is given, all messages sent then a half-close. Rules, the network profile and replay apply to resent gRPC calls, as for HTTP.
- **More rules…** on a request or gRPC call opens a new **Rewrite**, **Script** or **Map remote** rule for its route
  in the rule editor.
- Only CORS and HTTP **Mock response** rules don't apply to gRPC calls now.
- CLI: shared rewrite, script and Map Remote rules apply to gRPC calls; script hooks get messages as base64 only
  (the CLI reads no schema).

### Agent API
- `resend_request` resends gRPC calls: the recorded messages, or `grpc: {messagesJson | messages}`
  (`messagesJson` values seen as `[redacted]` keep their original value).
- `add_rewrite` changes gRPC metadata and takes `response.setTrailers` / `removeTrailers`.
- `add_map_remote` maps gRPC calls too (local targets only, as before).

### Security
- Independent review: docs/REVIEW-12.md.

## 0.11.0

### gRPC parity

- **Breakpoints on gRPC calls.** Each message pauses on its own (request: the messages the app sends; response: the
  messages the server sends, then the end of the call with its status and trailers). Edit a held message as JSON
  (when the schema decodes it) or base64, drop it, or abort the call; change the final status, `grpc-message` and
  trailers. One pause at a time per call, each with its own auto-resume deadline; the other direction keeps flowing.
  Edited and dropped messages are badged in **Messages**.
- **Mutate JSON on gRPC responses.** Paths apply to each response message decoded with the app's schema (proto3 JSON);
  right-click a field of a decoded response message to add one. Without a schema, or for messages over 1 MB, messages
  go through unchanged with a note.
- **Recordings, replay and diff include gRPC calls** (file format 3). Replay answers a recorded call like a gRPC mock
  (messages with their gaps, status, trailers), on the same origin only, told apart by the first request message (in
  recorded order for redacted recordings). Calls with a cut response message are saved as incomplete and not replayed.
  The diff reports status changes, message counts per direction and the JSON shape of the first response message.
- **`.proto` files as a schema source**: proto2, proto3 and editions files in the workspace folders are read next to
  the generated Dart, which wins when both define a message or method. `node_modules`, `build`, `.dart_tool`, `Pods`
  and `.git` are skipped.
- CLI: `--record` and `--replay` include gRPC calls. The CLI reads no schema, so Mutate JSON leaves gRPC messages
  unchanged there, and redacted copies replace their messages with zeros.
- Still not on gRPC: rewrite, scripts, CORS, Map Remote and resend.

### Agent API
- `add_breakpoint` and `add_mutation` apply to gRPC calls. `list_paused` and `get_request` show `grpcPause` (the held
  message decoded and redacted, or the held status and trailers). `resume_request` takes
  `grpc: {messageJson | message | drop}` or `grpc: {status, trailers}`; `messageJson` values seen as `[redacted]`
  keep their original value.
- `save_recording`, `replay_recording`, `diff_recordings` and `list_recordings` include gRPC calls.

### Security
- Independent review: docs/REVIEW-11.md. All held gRPC data (messages being collected, queued or paused) shares one
  64 MB budget, and a pause ends with its call. Mutate decoding is bounded per message and per call. gRPC replay
  answers only the origin a call was recorded from, and LAN clients get the LAN deny rule first. Redacted recordings
  keep no request hash. `.proto` parsing stays linear and bounded (name length and problem text caps, its own file
  cap).

## 0.10.0

### gRPC

- **gRPC calls are intercepted with no app code**: grpc-dart, and connectrpc's HTTP/2 transport over plain-text h2c.
  The generated entry (template v6) sends only their connections to the proxy, through an `IOOverrides` hook; every
  other socket goes direct.
- Each call is one row with its method, gRPC status, trailers, streaming and message counts. A **Messages** tab
  decodes every message to JSON with the app's own generated `*.pb.dart` code (no `.proto` files needed), or shows
  raw field numbers. New filters: `kind:grpc`, `t:grpc`, `grpc:<status>`.
- **gRPC mock** rules: status, `grpc-message`, messages as JSON (with a **Skeleton** of the response type) or base64,
  a delay, a gap between stream messages, extra headers and trailers. **Mock this** on a call starts from its real
  response.
- Block, fault (reset, timeout, truncate, DNS), throttle, network profiles and sequences apply to gRPC calls. Rules
  with other actions never match them.
- gRPC over TLS is listed as an undecrypted tunnel by default. `flutterIntercept.grpc.decryptHosts` decrypts the
  listed hosts for apps that trust the Flutter Intercept CA in debug builds; `flutterIntercept.grpc.enabled` turns
  gRPC interception off.
- When gRPC connections to a host keep closing, the app connects to it directly for 30 s, and a warning says so.
- HAR exports include gRPC calls, and failed gRPC calls trigger notifications. Recordings, OpenAPI and Postman
  skip them.
- CLI: `--grpc-decrypt-host <glob>` and `--no-grpc`; GitHub Action inputs `grpc` and `grpc-decrypt-hosts`.

### Agent API
- New `add_grpc_mock` (messages as JSON encoded with the app's schema, or base64) and `get_grpc_schema` (methods,
  fields, streaming, example JSON).
- `list_requests`, `wait_for_request` and `assert_traffic` take `kind: "grpc"`; `assert_traffic` checks
  `expect.grpcStatus`; `get_request` and `get_frames` return decoded messages with secret-named fields and credential
  metadata redacted; `get_status` reports gRPC and the schema.

### Security
- Independent review: docs/REVIEW-10.md. Blocked or failed TLS gRPC tunnels are held instead of closed, so blocks and
  the offline profile keep applying. Compressed messages are decompressed only as far as they are kept. The schema
  parser runs in linear time with a per-file budget. Agents never see absolute paths in schema problems, and
  `list_rules` redacts mock messages and bodies.

## 0.9.1

- Same version number as the Android Studio / IntelliJ plugin 0.9.1 (which fixed its Marketplace icon). No changes in VS Code.

## 0.9.0

- **Android Studio and IntelliJ IDEA**: a preview plugin with the same engine (packages/intellij). The traffic view's
  WebSocket mode used there doesn't change anything in VS Code.
- **Security**: "Create file" from the traffic view writes silently only under `.vscode/flutter-intercept/`, refuses
  build, platform and IDE configuration files, and asks before anything else. A physical iPhone's proxy credentials
  are passed to `flutter` in a private file instead of on the command line, so they no longer appear in logs.
  Independent review: docs/REVIEW-9.md.

## 0.8.0

### CI, pinned hosts, certificates and coverage

**CI**
- A **GitHub Action** (`uses: abdelrahman-abied/flutter-intercept@v0.8.0`) runs your integration tests through the
  proxy and uploads the HAR, JUnit report and recording as artifacts.
- CI mode works with **physical iPhones** on the same Wi-Fi (token-protected LAN listener, token never printed).
- The CLI is ready to publish to npm (`flutter-intercept-cli`).

**Pinned hosts and client certificates**
- **TLS passthrough** (`flutterIntercept.tlsPassthrough`): listed hosts are tunnelled without decryption, so the app's
  own certificate pinning (Dio `validateCertificate`, native) keeps working. Tunnels show bytes and can be blocked.
- **Client certificates** (`flutterIntercept.clientCertificates`): the proxy presents your certificate to servers that
  require mTLS. Passphrases live in VS Code's secret storage.

**Coverage**
- **WebSocket and SSE recordings**: streams are saved with their messages and replayed by a stand-in server; diffs
  compare message counts and types.
- **Upload throttling**: network profiles and throttle rules slow uploads, WebSocket messages and SSE events too.
- **Flutter Web keeps working if the proxy stops** (a PAC with a direct fallback), the `web-server` device gets a
  copyable Chrome command, and agents can take screenshots of web apps.
- **Native clients on Android emulators** can be routed through the proxy (`nativeClients: proxy`); **Save CA
  Certificate…** helps trust it in a debug network security config.
- A banner names hosts whose requests **bypass the proxy** (an `HttpOverrides` zone or a custom `connectionFactory`).
- Screenshots on physical iPhones (`devicectl`).

**Smaller things**
- VS Code's `http.proxy` (user settings) is used as the upstream proxy when `flutterIntercept.upstreamProxy` is empty.
- Idle upstream connections close after 30 s; a request that fails on a stale reused connection is retried once
  (safe methods only).
- OpenAPI exports describe the auth schemes seen (bearer, basic, API key); Postman collections set request auth.
- Multipart bodies are redacted for agents (secret fields, file parts summarised).

### Agent API
- `list_requests` / `get_request` cover tunnels (`kind: "tunnel"`), client-certificate use and upload throttling;
  `get_status` lists passthrough hosts and certificate problems; `save_recording` includes WebSocket and SSE.

## 0.7.0

### Timing, scripts, exports and more

**Timing waterfall**
- A **Waterfall** column in the traffic list and a **Timing** tab show where each request's time went: DNS,
  connect, TLS, sending, waiting for the server and downloading, plus time held at breakpoints or added by a
  simulated network. Reused connections are marked. HAR exports carry the same timings.

**JavaScript scripts**
- **Script (JS)** rules run `onRequest` / `onResponse` hooks on matching traffic: edit requests and responses, or
  answer locally. Scripts run in an isolated worker with a 200 ms limit per call and no access to files, the network
  or modules; their log lines show on the request. A script can live in a workspace file.
- Shared scripts from the repo wait for your approval, like other rules that change traffic. AI agents can't add,
  change or read scripts.

**Background isolates are intercepted**
- Requests from `compute`, `Isolate.run` and `Isolate.spawn` now go through Flutter Intercept in debug sessions:
  each new isolate is set up before it runs. `flutterIntercept.backgroundIsolates: "warn"` restores the old warning.

**Export to OpenAPI and Postman**
- **Export…** writes the recorded traffic as an OpenAPI 3.1 document (paths with parameters, schemas inferred from
  every sample, examples), a Postman collection or a HAR file. Secrets are redacted unless you choose to keep them.

**Notifications and windows**
- A notification tells you when the app's requests fail while the panel is hidden, with **Show** to jump to the
  request (`flutterIntercept.notifications`: `errors`, `all` or `off`).
- **Open Traffic in New Window** moves the traffic view into its own window; **Open Traffic in Editor** opens it as
  a tab.

**CI mode**
- `flutter-intercept test` (in `packages/cli`) runs integration tests through the proxy on macOS, Android and the iOS
  simulator, with shared rules, replay, network profiles, HAR and recording output, and traffic assertions with a
  JUnit report.

**Editors**
- Open VSX packaging, for Cursor, Windsurf and VSCodium. **Connect AI Agent** has a Windsurf entry.

### Fixes
- Inside VS Code, the proxy's own connections to servers were taken over by VS Code's proxy support. That disabled
  connection reuse, the connect-time address check for iPhone (LAN) traffic, `flutterIntercept.upstreamProxy` for
  remote servers, and the emulator's `10.0.2.2` → your Mac rewrite. They work again. Your app's traffic no longer
  follows VS Code's `http.proxy` setting; use `flutterIntercept.upstreamProxy` to chain to a proxy.

### Security
- Script files, personal or shared, run only with content you approved: created in the panel, saved in VS Code, or
  approved after review. The approval dialog shows the scripts.
- Notification text can't contain links; `flutterIntercept.notifications` is read from user settings only.
- Unredacted exports default to `.dart_tool/flutter_intercept/exports/` with private file permissions and a warning
  when git would track them. Independent review: docs/REVIEW-7.md.

### Agent API
- New tools: `export_openapi`, `export_postman`, `take_screenshot` (asks for confirmation; setting
  `flutterIntercept.agent.screenshots`).
- `get_request` returns timing phases and the script log (redacted); `list_requests` takes `slowerThanMs`.

## 0.6.0

### Teams and scenarios

**Shared rules in the repo**
- Rules can live in `.vscode/flutter-intercept.json` and be committed with your project; **Share** moves a rule there.
  Teammates get them on their next pull. Shared rules run before your personal ones and can't be edited by accident
  in the panel.
- Rules from the repo that could send your app's requests elsewhere or change what it receives (Map Remote to
  another host, request rewrites, redirects, HTML/JS responses, CORS) are held until you approve them, one by one,
  in a dialog that shows exactly what each does. A rule that changes later is held again.
- Mock bodies can come from a file (**Body from file**), edited like any other file. Secrets are refused when sharing
  or writing body files.

**Scenarios**
- **Sequence** rules answer successive requests differently: "first 500, then 200", "two timeouts, then the real
  server".
- **Expire token…** on a request: the next N calls get 401, then the real server — test your token refresh.
- The **Auth flows** view shows 401 → refresh → retry timelines and warns about refresh stampedes (several refresh
  calls for one expiry).

**Record and replay**
- **Recordings**: save the current traffic, replay it as mocks (fall back to the real server, or fail like offline
  for demo mode), and diff two recordings side by side (status, JSON shape, call count and timing changes).
  Recordings stay in `.dart_tool` and are refused unredacted where git would track them.

**Map Remote, rewrite, upstream proxy**
- **Map Remote** sends matching requests to another server (staging, a local backend) while the app keeps its URLs.
- **Rewrite** sets or removes headers, changes the status, or replaces text in bodies.
- `flutterIntercept.upstreamProxy` chains Flutter Intercept to Charles, Burp or a corporate proxy (user settings
  only; shown in the panel). Local traffic never goes through it.

### Agent API
- New tools: `save_recording`, `list_recordings`, `replay_recording`, `diff_recordings`, `add_sequence`,
  `expire_token`, `add_map_remote` (local servers only), `add_rewrite`, `get_auth_flows`.

### Security
- Settings that could route traffic or widen agent access (`upstreamProxy*`, `agent.*`) are read from your user
  settings only, never from a workspace's `.vscode/settings.json`.

## 0.5.0

### Coverage: Web, WebSockets, SSE, GraphQL, native clients

**Flutter Web**
- Apps launched in Chrome from VS Code are intercepted too: the Chrome that `flutter run` starts gets Flutter
  Intercept as its proxy and trusts only its CA. Your own browser is untouched. Setting `flutterIntercept.web.enabled`.
- CORS: browser requests show why they would be blocked. Mocks answer their own preflights and carry the CORS
  headers a browser needs. **Add CORS rule (dev only)** unblocks a real API while you develop.
- Chrome's own background requests are hidden by default (**Show browser traffic**).
- The `web-server` device can't be intercepted (you open the page in your own browser).

**WebSockets and Server-Sent Events**
- WebSocket connections are recorded with every message in both directions, and SSE streams with every event,
  live in a **Messages** tab (filter, JSON view, binary hex, close codes). Block and fault rules work on sockets.

**GraphQL**
- The operation name shows in the list (`GQL getUser`), filter with `op:getUser`, and rules can match one
  operation on a shared `/graphql` endpoint.

**Native HTTP clients and background isolates**
- Requests from `cupertino_http`, `cronet_http` and other `package:http_profile` clients bypass the proxy; they are
  now listed read-only (marked `native`) from the app's HTTP profile, in debug and profile mode. Setting
  `flutterIntercept.nativeClients`.
- When the app starts a background isolate (`compute`, `Isolate.run`), a banner says its requests aren't intercepted.

### Agent API
- New tools: `get_frames` (WebSocket messages / SSE events, redacted) and `add_cors_rule` (dev only).
- `list_requests` filters by `kind` and `graphqlOperation`; rule tools take `graphqlOperation`; `get_status`
  includes session warnings. Browser-internal traffic is excluded unless `includeBrowserInternal`.

## 0.4.0

### Your models vs the real API

**Model check**
- Every JSON response is checked against your json_serializable / freezed models, using the generated
  `_$UserFromJson` in `*.g.dart` (the code that actually runs on it), so renamed keys, nullability, defaults,
  enums, nested models and lists are exactly what your app expects.
- A field that would make `fromJson` throw shows as an error on that field in your model file, for example
  `email is null in GET /users/1 → type 'Null' is not a subtype of type 'String' in type cast`, and as a
  badge plus a **Model check** section on the request.
- Requests are matched to models through your Retrofit or Chopper API declarations, the call stack, or your
  own choice (**Check against a model…**). Filter with `contract:error`.
- Setting `flutterIntercept.contractCheck`.

**Break a field on purpose**
- Right-click any field in a response: **Make null in next responses**, **Remove from next responses** or
  **Change value…**. The real response arrives with that change, so you can reproduce the crash and test the fix.
  Numbers keep their exact form (`1.0` stays a double).
- New rule action **Mutate JSON** for the same, with several changes per rule.

**Generate code from traffic**
- **Generate Dart model** from a response: every recorded sample of that route is merged (fields seen only
  sometimes become optional, `null` makes them nullable), in your project's style (freezed, json_serializable
  or plain).
- **Generate test fixture**: the recorded responses as JSON fixtures plus a test using http_mock_adapter,
  `package:http` `MockClient` or mocktail of your Retrofit interface. Secrets are always redacted.

### Agent API
- New tools: `check_contract`, `generate_model`, `generate_fixture_test`, `assert_traffic` (pass/fail checks
  on status, count, order, JSON paths and duration) and `add_mutation`.
- MCP resources (`intercept://exchange/{id}`, `intercept://paused`, `intercept://rules`,
  `intercept://contract/{id}`) and prompts (`debug-failing-request`, `test-error-states`, `verify-change`,
  `build-api-layer-from-traffic`).

## 0.3.0

### Where did this request come from?

**Request → source line**
- Each request records where your code made it. The detail pane shows the call site (for example
  `CatalogApi.fetchAlbum  lib/api/catalog_api.dart:37`) and **Open source** jumps to that line. Expand it to see
  the whole stack; SDK and HTTP-library frames are dimmed.
- Works for `package:http`, `HttpClient` and Dio, including interceptors and `QueuedInterceptor`.
- Still no code in your app: the generated entry sends a short stack trace to the proxy over a side channel that
  only exists while the proxy is reachable. Turn it off with `flutterIntercept.captureSource`.

**Copy, resend, search**
- **Copy as cURL**, **Copy as Dart (http)** and **Copy as Dio** on any request (detail pane or right-click).
- **Resend** a request as it was, or **Edit and resend** it (method, URL, headers, body). The new request shows up
  in the list with a link to the original.
- Search with filters in the text box: `m:POST`, `s:4xx`, `s:error`, `t:json`, `body:"token"`, `h:authorization`,
  `state:mocked`, `src:login_page.dart`. Put `-` in front of any of them to exclude.

**Bad networks on demand**
- A network picker in the toolbar: **Offline**, **Slow 3G**, **Fast 3G**, **Flaky (20% fail)** or your own
  latency, bandwidth and failure rate. It only affects the app you're debugging, not your Mac.
- New rule actions: **Throttle** (latency, bandwidth, failure rate) and **Fault** (connection reset, timeout,
  response cut off half-way, failed lookup), for one endpoint at a time.
- Rules can stop on their own: **only the first N requests** or **expires in** a set time.

**localhost from the emulator**
- Requests to `10.0.2.2` / `10.0.3.2` (the emulator's names for your Mac) reach your Mac's `localhost` while
  intercepting, and `localhost` itself already does. Setting `flutterIntercept.rewriteLocalhost`.

### Agent API
- New tools: `get_request_source` (the file and line that sent a request), `get_body_shape` (the structure of a
  large JSON body in a few hundred tokens), `simulate_network` (a network profile, or a throttle / fault rule for
  one URL) and `resend_request` (only to servers the app already talked to).
- `get_request` can return the request as a cURL, Dart http or Dio snippet, built from the redacted view.
- `add_mock`, `add_block` and `add_breakpoint` take `times` and `ttlMs`, so an agent's rules clean themselves up.

## 0.2.0

### Agent API: AI agents can use Flutter Intercept

**Tools**
- Agents can read and drive Flutter Intercept:
  - read: `get_status`, `list_requests`, `get_request`, `wait_for_request`, `list_paused`, `list_rules`,
    `export_har`;
  - change: `add_mock`, `add_block`, `add_breakpoint`, `remove_rule`, `resume_request`, `abort_request`,
    `clear_requests`, `launch_app`, `stop_app`, `hot_restart`.
- **GitHub Copilot agent mode**: the tools are available as VS Code language model tools
  (`flutter_intercept_<tool>`).
- **Claude Code, Cursor and other MCP clients**: a local MCP server at `http://127.0.0.1:<port>/mcp`, protected
  by a secret token.

**Commands**
- **Connect AI agent** copies the client setup to the clipboard.
- **Add AI Agent Instructions** writes a short usage section into `AGENTS.md`, `CLAUDE.md` or
  `.github/copilot-instructions.md`. It updates the section in place between markers.

**Settings**
- `flutterIntercept.agent.access`: `readWrite`, `readOnly` or `off`.
- `flutterIntercept.agent.redactSecrets`: on by default.
- `flutterIntercept.agent.mcpPort`: default 47823.

**Safety**
- Every tool that changes something asks for confirmation.
- Secrets are redacted in everything agents read; the app still receives the real values.
- Agents never see the CA key, the iPhone LAN token or the MCP token.

**Traffic panel**
- The status line shows the agent's connection and last tool call.
- Rules created by agents (`[agent] …`) get an agent badge in the rules list and on the requests they match.

## 0.1.1

- Marketplace page: screenshots now load from the public GitHub repository.
- README cleanup.

## 0.1.0 — first public preview

### Getting started
- Press **F5** as usual. Dart/Flutter debug sessions are routed through a local intercepting proxy, with no code
  or dependency added to your app.
- The program is launched through a generated entry in `.dart_tool/flutter_intercept/`, which installs
  `HttpOverrides` and then calls your real `main()`.
- Supported targets:
  - Android emulator (`10.0.2.2`).
  - Android physical devices (automatic `adb reverse`, removed afterwards).
  - iOS simulator and macOS desktop (`localhost`).
  - Plain Dart programs.
  - **Physical iPhones** (verified over Wi-Fi, debug and profile): while an iPhone session runs, the proxy also
    listens on the Mac's private (RFC 1918) LAN address. The listener is gated by a per-session token, locked to
    the first device that connects, and closed when the session ends or the Mac's network changes.
- Flavor targets, hot reload, hot restart and `--profile` work. Release launches are never intercepted.
- If the proxy isn't reachable, requests fall back to `DIRECT`.

### Traffic panel
- A **Traffic** panel in the bottom panel lists every exchange live, with filters, keyboard navigation, header
  and body views, a JSON tree, binary/image bodies and decoded gzip/deflate/br.

### Breakpoints, mocks, blocks and rules
- **Breakpoints:** pause a request or a response, edit it (method, URL, headers, body or status), then resume
  or abort.
  - JSON bodies are validated as you type.
  - Untouched breakpoints auto-resume after 5 minutes, with a countdown.
  - Exchanges abandoned by the app's own timeout are marked "gave up".
- **Mock** (status, headers, body, delay) and **Block** (connection reset or status) rules, plus
  **Mock this / Block this / Break on this** on any recorded exchange.
- **Rules:** glob or `/regex/` URL matching plus method; the first enabled match wins.
  - The rules list can be reordered and shows match counts and shadowing.
  - Rules are saved per workspace.

### Status bar, commands and settings
- Status bar toggle `Intercept: on/off` (with `· LAN` during iPhone sessions), and a counter of paused
  exchanges.
- Warns before launching on a USB iPhone from an Apple Silicon Mac when Rosetta, which Flutter's `iproxy`
  needs, is missing.
- Commands: Open Traffic Panel, Toggle Interception, Clear Traffic, Debug with Intercept.
- Settings: `flutterIntercept.enabled`, `flutterIntercept.port` (default 8899, falls back to 8899–8999).

### Security
- The proxy binds `127.0.0.1`. The only exception is the iPhone LAN listener, which:
  - is open only during iPhone sessions;
  - requires the session's token;
  - refuses requests aimed at the Mac itself;
  - closes when the last iPhone session ends.
- The app trusts a CA unique to your installation instead of accepting any certificate, so the `DIRECT`
  fallback keeps normal TLS verification.
- The real server's certificate is still verified by default.
