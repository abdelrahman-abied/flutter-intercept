# flutter-intercept (headless / CI)

Runs your Flutter integration tests through the Flutter Intercept proxy without VS Code. It applies the
shared rules from your repository, can replay a recording or simulate a slow network, checks the traffic
against expectations, and names the request behind an error of the app. Like the extension, it changes no app code: a generated entry point routes the app's
`dart:io` traffic (Dio, package:http, `HttpClient`) and its grpc-dart gRPC calls through a proxy on 127.0.0.1.

Use it as a [GitHub Action](#github-action), or build it from this repository and run the bundle with Node 18
or later (not published to npm yet):

```sh
npm install && npm run build          # at the repository root
node packages/cli/dist/cli.js --help
```

## Usage

```sh
flutter-intercept test [targets…] [options] [-- flutter args]
flutter-intercept run  [targets…] [options] [-- flutter args]
```

`test` runs `flutter test <target> -d <device>` through the proxy. Targets are test files or directories and
default to `integration_test/`. Your app needs `integration_test: {sdk: flutter}` in `dev_dependencies`, like any
Flutter integration test.

`run` starts the proxy, generates the entry for each target (default `lib/main.dart`), prints the
`flutter run -t … --dart-define=…` command to use, and stops on Ctrl-C. Use it for `flutter drive` setups or a
manual session.

```sh
# Integration tests on the Android emulator, with a HAR, assertions and a JUnit report
node packages/cli/dist/cli.js test -d emulator-5554 \
  --har build/traffic.har --assert ci/expect.json --junit build/traffic-junit.xml

# One test on macOS, answered from a recording, failing on any request that isn't in it
node packages/cli/dist/cli.js test integration_test/login_test.dart -d macos \
  --replay login --replay-fallback fail

# Flavors and other flutter options go after --
node packages/cli/dist/cli.js test -d macos --network-profile slow-3g -- --flavor dev
```

| Option | |
|---|---|
| `-d, --device <id>` | Flutter device id. Without it, the only connected device is used. |
| `-p, --project <dir>` | Flutter project root (default: nearest `pubspec.yaml` from the current directory). |
| `--port <n>` | Proxy port (default: a free port). |
| `--rules <file>` / `--no-rules` | Shared rules file (default: `.vscode/flutter-intercept.json` when present). |
| `--approve-shared-rules` | Also apply rules that need approval in the editor. |
| `--replay <id\|file>` | Answer requests from a recording (an id in `.dart_tool/flutter_intercept/recordings`, or a path). |
| `--replay-fallback passthrough\|fail` | What unmatched requests do while replaying (default `passthrough`). |
| `--collection <file>` | Mock from a Postman, OpenAPI 3, Swagger 2.0, Insomnia or Bruno (`bruno.json` or `opencollection.yml`) collection (repeatable). Collections linked in the shared rules file apply too, unless `--no-rules`. |
| `--collection-env <file\|name>` / `--collection-var name=value` | URL variables for collections (a Postman environment file, or an environment name for Insomnia / Bruno; single values, repeatable). |
| `--collection-unmatched passthrough\|fail` | Requests to a collection's host that match none of its requests: sent on (default) or failed. |
| `--collection-snapshot <name\|file>` | Start the data the collections remember from a snapshot: a name from `.vscode/flutter-intercept/snapshots/<collection>/<name>.json`, or a snapshot file. |
| `--no-collection-store` | Collections answer only their saved examples: `POST`, `PUT`, `PATCH` and `DELETE` don't change what later `GET`s return (sign-in simulation and dynamic values still apply). |
| `--collection-seed <n>` | Seed for dynamic `{{$…}}` values in seeded mode (`0`–`4294967295`; default `1`). |
| `--collection-dynamic random\|seeded\|fixed` | Dynamic `{{$…}}` values in collection examples: `seeded` (default in the CLI), `random`, or `fixed`. |
| `--collection-auth` | Turn sign-in simulation on for the run (refused before the run starts when the collection has no login request). |
| `--collection-auth-ttl <60-86400>` | Sign-in session lifetime in seconds (default `3600`). |
| `--record-collection <name>` | After the run, write a Postman v2.1 collection built from the run's real traffic (`unmatched: passthrough`, credentials and personal data replaced) to `.vscode/flutter-intercept/collections/<slug>.json` (never overwrites). |
| `--network-profile <id>` | `offline`, `slow-3g`, `fast-3g` or `flaky`. |
| `--har <file>` | Write a HAR of the run. Secrets are redacted unless you pass `--no-redact`. |
| `--record <name\|file>` | Save the run as a recording: a name goes to the project's recordings, a `.json` path is written there. |
| `--assert <file>` | Check expectations (below). Any failure makes the exit code 1. |
| `--app-errors report\|fail\|off` | List the app's uncaught errors, each with the request that likely caused it ([below](#app-errors)). `report` is the default; `fail` also makes the exit code 1. |
| `--junit <file>` | Write the assertion results and the app's errors as JUnit XML. Needs `--assert` with `run` or `--app-errors off`. |
| `--no-redact` | Keep secrets in the HAR, in assertion messages and in app errors. |
| `--grpc-decrypt-host <glob>` | Decrypt gRPC over TLS to this host (repeatable). Only for apps that trust the Flutter Intercept CA in debug builds; other TLS gRPC is listed as an undecrypted tunnel. |
| `--no-grpc` | Let the app's gRPC calls connect directly (not intercepted). Can't be combined with `--grpc-decrypt-host` or `--trust-simulator`. |
| `--trust-simulator` | iOS simulator only: the simulator trusts this run's CA, so TLS gRPC with default credentials is decrypted (every host, except passthrough hosts and hosts the app pins). Only that certificate is added, and only it is removed when the run ends, or by the next run after a crash. Ignored, with a log line, on other devices. |
| `--flutter <path>` | Flutter executable (default: `$FLUTTER_ROOT/bin/flutter`, else `flutter` on `PATH`). |

**How each device reaches the proxy:** Android emulators (`emulator-*`) use `10.0.2.2`. Physical Android devices
get an `adb reverse`, which is removed afterwards. macOS and iOS simulators use `localhost`. Physical iPhones use a
token-protected listener on the Mac's LAN address ([below](#physical-iphones)). `-d flutter-tester` runs the tests in
Flutter's own headless device on this machine (no emulator, no window), for apps whose tests need no native plugin.

**Exit code:** flutter's exit code when flutter fails. Otherwise 1 when an assertion failed, or when the app had an
uncaught error and `--app-errors fail` is set, else 0. A usage or setup error exits with 2 before anything runs. An interrupted `test` exits with 130 (Ctrl-C) or 143 (SIGTERM).

## Shared rules

The CLI reads the same `.vscode/flutter-intercept.json` the extension uses. It looks in the project root and, inside
a git repository, in the folders above it up to the repository root. It applies rules the way the editor does,
including mock bodies from files. It refuses a rules file that other users could change (in a world-writable
folder, or owned by another user), and it prints user `--dart-define` values as `***`.

Some rules need approval in the editor before they apply: Map Remote to a non-local host, rewrites of request
headers, and every script rule. The CLI skips those and prints why, for example:

```
[flutter-intercept] rules: skipped (needs approval; pass --approve-shared-rules to apply): Rule "Staging" (any method https://api.example.com/*): sends the app's requests to https://staging.example.com instead of the real server
```

Pass `--approve-shared-rules` in a pipeline you control to apply them anyway. Breakpoint rules are always off,
because nobody can resume a paused request in a headless run. A `--rules` file must be inside the repository (or
the project).

## Collections that remember

The REST resources of a collection (`GET /todos`, `POST /todos`, `GET`/`PUT`/`PATCH`/`DELETE /todos/{id}`) remember
what the app sends for the length of the run: a `POST` adds a record that later `GET`s list and read. The data
starts from the collection's examples, or from a snapshot saved in the editor (`--collection-snapshot checkout`, or
the shared file's `stores` setting). An example chosen in the editor still answers its request as before. At the end
the run prints one line per resource:

```
store todos: 12 records (3 created, 1 deleted)
```

Answers from collections are never limited in CLI runs (there is no one to approve them).

## Expectations

`--assert` takes a JSON array of [`assert_traffic`](https://github.com/abdelrahman-abied/flutter-intercept/blob/main/docs/guide/agents.md#let-agents-check-models-and-verify-changes) inputs, the same check that agents use.
Each item may also have a `name`:

```json
[
  {
    "name": "profile loads",
    "url": "https://api.example.com/users/*",
    "method": "GET",
    "expect": { "status": 200, "count": { "min": 1 }, "json": [{ "path": "$.name", "type": "string" }] }
  },
  {
    "name": "login before profile",
    "url": "https://api.example.com/*",
    "expect": { "order": ["*/login", "*/users/*"], "maxDurationMs": 2000 }
  }
]
```

`expect` supports `status` (a code, `"2xx"`…`"5xx"` or `"error"`), `count` (`min` / `max` / `exact`; the default is
at least one), `order` (URL globs that must have been requested in that order), `json` (`{path, exists | equals |
type}` on every matched response), `maxDurationMs` and `grpcStatus` (gRPC calls: a code or name such as `0` /
`"OK"`; gRPC errors arrive with HTTP status 200). An item's `kind: "grpc"` limits it to gRPC calls, whose `url` ends
in `/<package.Service>/<Method>`. The check runs after flutter exits, against everything
recorded during the run. The file is validated first, so a typo fails before the build starts.

## App errors

`test` reads what `flutter test` prints and lists each uncaught error of the app once, with the request that likely
caused it. Flutter's own output is passed on unchanged while the tests run.

```sh
node packages/cli/dist/cli.js test -d emulator-5554 --app-errors fail --junit build/traffic-junit.xml
```

```
APP ERRORS (2)
1. type 'Null' is not a subtype of type 'String' in type cast (2 times)
   at new User.fromJson (package:shop/api.dart:11:22), uncaught
   likely cause: GET https://api.example.com/users/1 → 200 (screen /profile): name is null, the app expects String
2. FormatException: Unexpected character (at character 1)
   at Api.orders (package:shop/api.dart:30:5), uncaught
   likely cause: GET https://api.example.com/orders → 502: the error quotes this response
```

A request is only named when something in it explains the error: the value the error is about, a text or a status it
quotes, or the same function. `possibly related` means that there is less evidence. An error without any says so.

What counts as an app error:

- an error that Flutter caught while it built, laid out or painted a widget or handled a gesture;
- an uncaught error thrown by the app's code, also when the test was waiting for that code (`await api.user(1)`).

What doesn't: a failed `expect`, a test that took too long, and an error that the test's own code threw (`tap` on a widget
that isn't there). Those are failed tests, and Flutter's result says so already. An error that the test expects
(`tester.takeException()`, `throwsA`) isn't printed and isn't listed. If a test has two errors and takes one, Flutter
prints both, and both are listed.

`--app-errors fail` matters for tests that pass although the app had an error: flutter's exit code is 0 then, and the
CLI's is 1. In the JUnit report the errors are a suite of their own, `App errors`: failures with `fail`, passed test
cases that say in `system-out` what happened with `report`.

Messages are redacted like the HAR, and the part of a response that an error quotes is left out, unless you pass
`--no-redact`. Flutter's own output is never redacted.

- `testWidgets` prints an error when the test ends, not when it happens. An error in a test that runs for minutes after
  it may be too late to be linked.
- Only `test` lists app errors. `run` prints a flutter command that you start yourself, so it never sees the output.
- In a terminal flutter prints as ever, colors and progress line included: the errors come from a second reporter, added to the
  command as `--file-reporter json:<file>`. The file is in the run's temporary folder, readable by you only and deleted with it.
- That needs Flutter 3.10 or later, found on `PATH`, in `FLUTTER_ROOT` or with `--flutter`, and no file reporter of your own
  (after `--` or in `dart_test.yaml`). Otherwise the command line says that app errors were not read. With
  `--app-errors report` or `fail` it then reads what flutter prints, which is one line per test without colors, as in CI.

## GitHub Action

The repository root is a composite action. It builds the CLI from the action's own checkout (only the locked
dependencies are installed, nothing else comes from npm), runs `flutter-intercept test`, uploads the HAR (redacted) and the JUnit report with
`actions/upload-artifact`, lists the app's errors in the job summary, and fails the step when flutter fails or an
expectation fails (with `app-errors: fail` also when the app had an uncaught error). The runner needs Node.js 18 or later on `PATH` (GitHub-hosted runners have it) and Flutter.

```yaml
name: integration
on:
  push:
  pull_request:

jobs:
  macos:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v7
      - uses: subosito/flutter-action@v2
        with:
          channel: stable
      - uses: abdelrahman-abied/flutter-intercept@v0.20.0
        with:
          device: macos
          har: build/traffic.har
          assert: ci/expect.json
          junit: build/traffic-junit.xml
          artifact-name: traffic-macos

  android:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Enable KVM
        run: |
          echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules
          sudo udevadm control --reload-rules
          sudo udevadm trigger --name-match=kvm
      - uses: subosito/flutter-action@v2
        with:
          channel: stable
      - name: Start an Android emulator
        run: |
          sdk="$ANDROID_HOME/cmdline-tools/latest/bin"
          image="system-images;android-34;google_apis;x86_64"
          yes | "$sdk/sdkmanager" --licenses > /dev/null
          "$sdk/sdkmanager" "emulator" "platform-tools" "$image" > /dev/null
          echo no | "$sdk/avdmanager" create avd --name ci --package "$image"
          nohup "$ANDROID_HOME/emulator/emulator" -avd ci -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect > /dev/null 2>&1 &
          "$ANDROID_HOME/platform-tools/adb" wait-for-device shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 2; done'
      - uses: abdelrahman-abied/flutter-intercept@v0.20.0
        with:
          device: emulator-5554
          targets: integration_test/app_test.dart
          network-profile: fast-3g
          app-errors: fail
          har: build/traffic.har
          assert: ci/expect.json
          junit: build/traffic-junit.xml
          artifact-name: traffic-android
```

If you already use `reactivecircus/android-emulator-runner`: it stops the emulator when its own step ends, so run
the CLI inside its `script` and upload the files yourself:

```yaml
name: integration-android
on:
  pull_request:

jobs:
  android:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Enable KVM
        run: |
          echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules
          sudo udevadm control --reload-rules
          sudo udevadm trigger --name-match=kvm
      - uses: subosito/flutter-action@v2
        with:
          channel: stable
      - name: Build flutter-intercept
        run: |
          git clone --depth 1 --branch v0.20.0 https://github.com/abdelrahman-abied/flutter-intercept "$RUNNER_TEMP/fi"
          cd "$RUNNER_TEMP/fi"
          npm ci --no-audit --no-fund --ignore-scripts
          npm run build --workspace packages/proxy
          npm run build --workspace packages/cli
      - uses: reactivecircus/android-emulator-runner@v2
        with:
          api-level: 34
          arch: x86_64
          script: node "$RUNNER_TEMP/fi/packages/cli/dist/cli.js" test -d emulator-5554 --har build/traffic.har --assert ci/expect.json --junit build/traffic-junit.xml
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: traffic-android
          path: build/traffic*
```

| Input | |
|---|---|
| `working-directory` | Flutter project root (default `.`). The other paths are relative to it. |
| `device` | Flutter device id. Empty: the only connected device. |
| `targets` | Test files or directories, one per line or space-separated (default `integration_test/`). |
| `har`, `junit` | Output paths; uploaded. The HAR is redacted. `junit` needs `assert` when `app-errors` is `off`. Plain paths only: `* ? [ ] { } !` are refused (upload-artifact would read them as patterns). |
| `record` | A `.json` path, or a name saved in the project's recordings. **The recording contains live credentials** (tokens, cookies, login bodies, API keys the app sends): replay needs the real values, so it is not redacted, and it stays on the runner. |
| `upload-recording` | `true` uploads a **redacted copy** (`<record>.redacted.json`) next to the HAR, never the recording itself, and logs a warning. Replaying the redacted copy misses requests whose bodies held secrets (their hashes differ). Default `false`. |
| `assert` | Expectations file. A failed expectation fails the step (exit code 1). |
| `replay`, `replay-fallback` | Answer from a recording; `passthrough` (default) or `fail` for unmatched requests. |
| `network-profile` | `offline`, `slow-3g`, `fast-3g` or `flaky`. |
| `grpc` | `false` lets the app's gRPC calls connect directly (`--no-grpc`). Default `true`. |
| `grpc-decrypt-hosts` | Hosts or globs whose gRPC over TLS is decrypted, one per line or space-separated (`--grpc-decrypt-host`). Only for apps that trust the Flutter Intercept CA in debug builds. |
| `rules` | Shared rules file; empty = `.vscode/flutter-intercept.json` when present; `none` = no rules. |
| `approve-shared-rules` | `true` applies rules that need approval in the editor. Only in pipelines you control. |
| `app-errors` | `report` (default) lists the app's uncaught errors and their requests in the log, the job summary and the JUnit report; `fail` also fails the step; `off` doesn't read them (`--app-errors`). |
| `flutter-args` | Extra `flutter test` arguments, one per line or space-separated (no shell quoting). |
| `artifact-name` | Artifact name (default `flutter-intercept`). Make it unique per job, for example per matrix entry. |
| `upload-artifacts` | `false` skips the upload. |

Outputs: `exit-code`, and the absolute paths `har`, `junit`, `record` (the unredacted recording on the runner).

Artifacts can be downloaded by anyone with read access to the repository (on a public repository, any signed-in
GitHub user) for 90 days by default. That is why only redacted files are uploaded.

## Physical iPhones

`test -d <iPhone UDID>` works on a Mac runner with a connected iPhone (a self-hosted runner). An iPhone can't
reach the Mac's loopback address, so for the length of the run the proxy also listens on the Mac's LAN address:

- only the IPv4 of the interface that carries the default route, and only a private (RFC 1918) one. Without one
  the run is refused (exit code 2);
- every request must carry a token that is new for each run (32 random bytes). The token reaches the app in the
  `FLUTTER_INTERCEPT_PROXY` define through a private file (`--dart-define-from-file`, mode 0600, in the run's
  temporary folder, deleted when the run ends), so it is never on the command line and never printed. Flutter
  still copies defines into generated build files such as `ios/Flutter/Generated.xcconfig` (gitignored); the
  token stops working when the run ends. In GitHub Actions the CLI also registers the token with `::add-mask::`,
  so the runner masks it in every log line, flutter's included. Still, don't pass `-v` to flutter, because verbose
  builds print define values;
- the first device that connects with the token is the only one accepted, and LAN clients can't reach this Mac's
  own services (localhost, its other addresses) through the proxy;
- the listener closes when the run ends, also on Ctrl-C.

Before the first CI run, allow two things by hand: on macOS, incoming connections for `node` if the application
firewall is on; on the iPhone, the app's Local Network access (iOS asks on the app's first run, and nobody can
answer that prompt in CI). The iPhone and the Mac must be on the same, trusted network. Don't run pull requests
from forks on the runner that has the iPhone: they run untrusted code on that machine. `run` refuses physical
iPhones, because it would have to print the token.

## npm

`packages/cli` is ready to publish as `flutter-intercept-cli` (not published yet). The package holds only the
bundled `dist/cli.js` (no runtime dependencies), this README and the license, and `prepublishOnly` builds it.
Once it is published:

```sh
npx flutter-intercept-cli test -d macos --har build/traffic.har
```

## Limits

- Flutter Web devices are not supported. Physical iPhones work with `test` only (see above).
- Only `dart:io` traffic goes through the proxy. Native HTTP stacks (cupertino_http, cronet_http) and platform
  views are not seen: the editor's VM-service capture isn't available in a headless run.
- gRPC calls from grpc-dart are intercepted, listed in the HAR and checked by expectations (`expect.grpcStatus`,
  `kind: "grpc"`). `--record` saves them with their messages and `--replay` answers them (same origin only; calls
  with a response message over 64 KB aren't replayed). The CLI reads no protobuf schema, so **Mutate JSON** rules leave
  gRPC messages unchanged (with a note), and the redacted copy of a recording (`upload-recording`) has its gRPC
  messages replaced by zeros of the same size and no request hashes: replaying that copy answers several calls to one
  method in recorded order. gRPC over TLS is an undecrypted tunnel unless the host is passed
  with `--grpc-decrypt-host` and the app trusts the run's CA in debug builds (`onBadCertificate`; the CA is new for
  each run, so pinning it isn't practical here), or the run is on an iOS simulator with `--trust-simulator`. Shared rewrite, script and Map Remote rules apply to gRPC calls too
  (those that need approval only with `--approve-shared-rules`); script hooks get each message as `base64` only,
  without `json`. The other gRPC limits of the extension apply (obfuscated builds, connectrpc over TLS, apps that
  replace `IOOverrides.global`).
- Background isolates (`compute`, `Isolate.run`) aren't set up in CLI runs (`test` or `run`): their HTTP and gRPC
  calls go direct. The editor sets them up through the debug connection.
- Run one CLI at a time per project: the generated files under `.dart_tool/flutter_intercept/` and
  `integration_test/.flutter_intercept/` are shared.
- The run's certificate authority lives in a temporary directory, only the generated entry trusts it, and it is
  deleted when the run ends. Nothing is installed on the device or the machine, except with `--trust-simulator`: the
  iOS simulator then trusts that one certificate (never the key) until the run ends. The CLI keeps a record of it in
  `~/Library/Caches/flutter-intercept/sim-trust.json` (outside the project) so that the next run removes it after a
  crash. Physical devices, Android and macOS are never changed.
- Shared rules are checked the same way as in the editor: a Map Remote target with a `?query` is refused and a
  sequence has at most 50 steps.
