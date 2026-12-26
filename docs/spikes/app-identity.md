# Spike: does the app name itself as its VM service does? (0.19.0, CONTRACTS §27.2)

Date: 2026-12-26. Flutter 3.50.4 / Dart 3.14.4, macOS arm64: plain `dart run` and `flutter-tester`, no phone, no emulator, no window. The
Dart SDK's sources were read at 2.12.0, 3.0.0 and 3.14.4. Scratch code, not committed.

## Verdict

| Question | Answer |
|---|---|
| Does `getVM` have `operatingSystem` and `pid`? | Yes. Both are public in the VM service protocol: `operatingSystem` since 3.24, `pid` as a number since 3.0 |
| Are they `Platform.operatingSystem` and `pid` of `dart:io`? | Yes, letter for letter, in the main isolate and in background isolates (9 of 9) |
| Is a table of names needed? | No: both read the same constant of the VM |
| Does a hot restart change them? | No: a new `run`, the same process |
| Where is there no answer? | Flutter Web: the pid is −1, so no app is named |

## 1. Measured

Each program printed its own two values from three isolates; the VM service was asked over its WebSocket.

| Program | `getVM` | `dart:io` in `main`, `Isolate.run`, `Isolate.spawn` / `compute` |
|---|---|---|
| `dart run --enable-vm-service=0` | `macos`, 17420 | the same, 3 of 3 |
| `dart --enable-vm-service=0 --no-dds` | `macos`, 17463 | the same, 3 of 3 |
| `flutter run -d flutter-tester` | `macos`, 17870 | the same, 3 of 3 |

With the finished code, through `flutter debug_adapter` on `flutter-tester` with one hot restart, app errors off, and the entry's raw trace POSTs kept:

| Background isolates | `onApp` | Trace POSTs | WebSockets the watcher opened |
|---|---|---|---|
| "warn" | `macos:28056`, undefined at the end | 2, two runs, all with that app | 0 (all through `callService`) |
| "intercept" | `macos:27635`, undefined at the end | 4 (two from a `compute` isolate), all with that app | 1 (the installer's) |

The watcher's other way, the direct WebSocket, ran against a real `dart run` (`test/unit/vm.app.test.ts`): the same value on both sides.

## 2. Read in the SDK

- Protocol: "The operating system we are running on", "The process id for the VM". It doesn't list the names.
- 3.0.0 and 3.14.4: `OS::Name()` (VM service) and `Platform::OperatingSystem()` (`dart:io`) both return `kHostOperatingSystemName`: `android`,
  `fuchsia`, `ios`, `linux`, `macos` or `windows`. In 2.12.0 these are two functions with the same names.
- Both pids (3.14.4) are `getpid()` on Android, iOS, Linux and macOS, `GetCurrentProcessId()` on Windows. On iOS too, where `dart:io` can't start processes.
- Flutter Web (dwds 26.2.3): `pid: -1`, and `web` or the name of the computer's own system. Those sessions don't use the entry anyway (§11.3).

## 3. What is built

- Entry (template v8 = v7 + this): `"app": {"os", "pid"}` in every trace POST, from every isolate that has the entry's overrides. Read once per
  isolate, no new import. If it can't be read, the POST goes without it (run with a broken pid: every request and source arrived).
- `appOf(vm)` (`vm/core.ts`) takes what the proxy takes: `[a-z]{1,20}`, 1…2³¹−1. The watcher reads it from the `getVM` it sends anyway, so there
  is no call and no connection more, whichever way it reaches the VM. It asks once more only when Dart-Code names another VM service for the session.

## 4. Limits

- `FLUTTER_INTERCEPT_TRACE=0` (sources off) means no trace POST, so these requests name no app.
- Two devices can have the same system and pid (§27.10). Nothing in either value tells them apart.
- A program an app starts with `Isolate.spawnUri` has no entry, so no app; its process is the same.
- Not run: a real Android or iOS device, an emulator or simulator, Windows, Linux, profile mode on a device. For those there is only the source.

## Requested contract changes

- §1: template v8 = `scripts/e2e/templates/entry_v8.dart.tmpl` in place of v7. The generator test compares the two.
