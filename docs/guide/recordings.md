# Recordings, exports and CI

How you save traffic and replay it without a server, compare two runs, export to other tools, and run integration tests through the proxy.

**On this page**

- [At a glance](#at-a-glance)
- [Record traffic and replay it](#record-traffic-and-replay-it)
- [Compare two recordings](#compare-two-recordings)
- [Export traffic as OpenAPI or Postman](#export-traffic-as-openapi-or-postman)
- [Run integration tests through Flutter Intercept in CI](#run-integration-tests-through-flutter-intercept-in-ci)

## At a glance

- **Recordings**: save the traffic, replay it as mocks (requests not in the recording go to the real server or
  fail like offline), and diff two recordings.
- **Export…** turns recorded traffic into an **OpenAPI 3.1** document, a **Postman collection** or a HAR file, with
  secrets redacted unless you choose otherwise.
- `flutter-intercept test` runs your integration tests through the proxy in CI, with shared rules, replay and
  traffic assertions ([details](#run-integration-tests-through-flutter-intercept-in-ci)), also as a GitHub Action.

## Record traffic and replay it

You'll save a session and later run the app against it, even offline.

1. Run the app through the flow you want, then open **Recordings** and click **Save current traffic**.
2. Name it. Tick **Redact secrets (Authorization, cookies, tokens)** if you'll share it; a replay then answers
   with `[redacted]`. Click **Save N exchanges**.
3. Later, click **Replay…** on the recording. Under **Requests not in the recording**, pick
   **Go to the real server** or **Fail like offline** (demo mode), then **Start replay**.
4. Click **Stop replay** in the bar at the top (or **Stop** on the recording) when you're done.

**You should see:** a "Replaying …" bar while it's on, and replayed rows marked as simulated.

**Tip:** recordings live in `.dart_tool/flutter_intercept/recordings/`, which git ignores by default. An
unredacted recording is refused where git would track it. Finished WebSocket and SSE streams are saved with their
messages and replayed by a stand-in server in the same order and timing. Finished gRPC calls are saved and
replayed too ([details](grpc.md#record-replay-and-compare-grpc-calls)); native-client traffic and tunnels aren't saved.
Your rules still apply before the recording.

## Compare two recordings

You'll see what a backend or app change did to the traffic.

1. Save a recording before the change and another after it.
2. In **Recordings**, tick both and click **Diff selected**.

**You should see:** a diff editor showing routes added or removed, status changes, JSON shape changes, call counts
and responses that got much slower.

**Tip:** **Clear selection** unticks both. To delete a recording, click its delete icon and confirm with
**Delete**; the file is removed from disk. gRPC methods are compared as routes of their own, such as
`gRPC /shop.v1.CartService/AddItem`.

## Export traffic as OpenAPI or Postman

You'll turn what your app actually sent and received into an API description or a collection.

1. Use the app so the requests you want are in the list. Filter the list to export only some of them.
2. Click **Export…** in the toolbar and pick **OpenAPI 3.1**, **Postman collection** or **HAR**.
3. Choose **Redact secrets (recommended)** or **Keep values**, then where to save the file.

**You should see:** a file with one path per route (`/users/{id}`), its query parameters, and request and response
schemas inferred from every sample, with examples.

**Tip:** the commands **Export Traffic as OpenAPI** and **Export Traffic as Postman Collection** do the same from
the Command Palette. Keep values only for files that stay on your machine. HAR files include gRPC calls (status,
trailers and messages); OpenAPI and Postman skip them.

## Run integration tests through Flutter Intercept in CI

You'll run `integration_test` on a device or CI runner with your shared rules and check the traffic.

1. **GitHub Actions:** add a step `uses: abdelrahman-abied/flutter-intercept@v0.19.0` with inputs such as
   `device: macos`, `har: build/traffic.har`, `assert: ci/expect.json` and `junit: build/traffic.xml`. It builds the
   runner, runs your tests and uploads the files as artifacts. Skip to "You should see".
2. **Elsewhere:** build the runner from this repository (`npm ci && npm run build`) and, from your Flutter project, run:

   ```bash
   node <repo>/packages/cli/dist/cli.js test integration_test/app_test.dart -d macos \
     --har build/traffic.har --assert test/traffic.expect.json --junit build/traffic.xml
   ```

3. Optional: `--replay <recording>` answers from a recording, `--network-profile slow-3g` slows the network,
   `--no-rules` ignores `.vscode/flutter-intercept.json`.

**You should see:** the normal `flutter test` output, then a summary of the traffic, the assertions and the **app errors**, each
with the request that likely caused it. The exit code is non-zero if a test or an assertion failed. With
`--app-errors fail` (`app-errors: fail` in the action) it is also non-zero when the app had an error.

**Tip:** shared rules that need approval in the editor are skipped unless you pass `--approve-shared-rules`.
The expectations file is a list of `assert_traffic` checks, for example
`[{"url": "*/todos/*", "expect": {"status": 200}}]`. Works on macOS, Android emulators and phones, iOS
simulators and physical iPhones on the same Wi-Fi (token-protected, like in the editor); not on the web. gRPC calls
are intercepted in CI too (`--no-grpc` turns that off; `--grpc-decrypt-host` is the CI form of
`flutterIntercept.grpc.decryptHosts`). See the [README of the command line tool](../../packages/cli/README.md) for complete workflows.

[Back to the guide](README.md)
