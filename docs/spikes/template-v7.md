# Entry template v7: the screen of each request, and Flutter's own errors (0.18.0, CONTRACTS §26.2, §26.5)

Date: 2026-12-25. Flutter 3.50.4 / Dart 3.14.4, macOS arm64, `flutter-tester` only (no phone, no emulator). A scratch app (Navigator,
go_router 18.2.1, provider) through `flutter debug_adapter`, the real generated entry and the real proxy, with the raw trace POSTs
kept and read. Scratch code, not committed.

## Verdict

| Question | Answer |
|---|---|
| Does each request carry the right screen? | 91 of 91 checks in the big run, 3 of 3 at app start, 5 of 5 with a splash page that is replaced at once |
| Do route arguments leave the app? | No: object arguments and a query in a name (a fragment too, in a widget test) were set to `SECRET…`; no POST contains it |
| Do plain Dart programs still work? | Yes: `dart run` of the entry exits 0, traces have `id` and `stack` only |
| Do Flutter's structured errors reach us? | Yes in debug, also after a hot restart, a lost connection, and with background isolates on "warn"; never in no-debug runs |
| What does it cost? | Debug: 0.16 ms more per request at 726 elements, 0.5 ms at 4 596, 2.3 ms at the limit; nothing measurable within 50 ms of the last walk |

## 1. What is generated

| File in `.dart_tool/flutter_intercept/` | When | What |
|---|---|---|
| `entry_<name>.dart` | always | v6 + `import 'screen_none.dart' if (dart.library.ui) 'screen_flutter.dart' as screen;` |
| `screen_none.dart` | always | three empty functions for programs without `dart:ui` |
| `screen_flutter.dart` | the pubspec depends on `flutter` or `flutter_test` | reads the screen; imports `dart:async`, `flutter/scheduler.dart`, `flutter/widgets.dart` |

- Without that dependency the condition is left out of the import, so the framework is never named in a project that can't resolve it.
- The sha covers all files. `writeEntry` writes the entry last, rewrites only what changed, and replaces a planted link. It refuses a
  linked folder, and a folder where a file should go, with a readable error.
- `screen_*.dart` is neither a generated entry (`isGeneratedEntry`) nor an isolate's root library for the background-isolate installer.
- Trace POST: `{"traces":[{"id","stack","screen"?}],"main"?:true}`. `main` is set by `main()`, which background isolates never run. Of 66 POSTs
  in the big run 65 had `main`; the other one came from the `compute` isolate, without a screen.

## 2. How the screen is read

1. Walk the elements on stage (`debugVisitOnstageChildren`), and also skip `TickerMode(enabled: false)` and a hidden `Visibility` that keeps its size.
2. Ask each navigator for its top route: `popUntil((r) { top = r; return true; })`. It pops nothing, takes and checks no lock and tells no
   observer (read in the 3.0.0 and 3.50.4 sources; tested from inside `didPush` / `didPop`, while the navigator is locked).
3. The innermost navigator wins. An unnamed dialog, sheet or menu keeps the name of the page under it; a named one gives its own name.
4. An unnamed page gets the class of its own widget. What usually stands around it is skipped: `Theme`, `SafeArea`, `Builder`, `…Provider`.
5. A name is cut at the first `?` or `#` (`/orders?user=7` → `/orders`, `/callback#access_token=…` → `/callback`) and at 200 characters. What is
   in the path itself stays (`/reset/<token>`). go_router gives the pattern (`/user/:id`), not the values.

When: as the request is opened. While Flutter builds (`initState`) the new page can't be reached yet, so it is read right after the build, and
with no tree at all when the trace is sent, 100 ms later. At most one walk per 50 ms and 20 000 elements; in between only the known
navigators are asked. Off with `FLUTTER_INTERCEPT_TRACE=0` (run: no POST at all) and in release builds (a constant).

The page under a dialog: there is no public list of a navigator's routes, so `ModalRoute.of` is asked with the `Offstage` element Flutter puts
around each route. That registers a dependency on an element that has nothing to rebuild.

## 3. Checks

| Run | Result as printed |
|---|---|
| Push, pop, same route twice, same turn, observers, dialogs, sheets, unnamed pages, tabs, `compute`, go_router, `StatefulShellRoute` | `103 ok, 0 bad; posts 66; SECRET in posts: false` (12 of the 103 only record a name: requests of tabs built while hidden) |
| Request in `main` before `runApp`, and in the first `initState` | `3 ok, 0 bad` |
| Splash page replaced before its traces are sent | `5 ok, 0 bad` |
| 13 widget tests (`test/unit/fixtures/entry/screen_test.dart`) | pass; each of 11 single changes to `screen_flutter.dart` makes the intended test fail |
| `dart analyze --fatal-infos` on the three files | `No issues found!` |
| Analysis with the framework of 3.0, 3.3, 3.7, 3.10, 3.13, 3.16, 3.22, 3.27, 3.32, 3.38, 3.44, 3.50 (language 2.12 with 3.0) | `No issues found!` for each |

`rootElement` (3.10) replaced `renderViewElement`; it is looked up at run time, so one file compiles with both.

## 4. Cost per request

Debug, `flutter-tester`, three runs each, 120 requests per figure, median of the three medians. The machine was busy (load about 13), so read
these as sizes, not as exact values.

| Elements | Gap | `getUrl` call v6 | v7 | Whole request v6 | v7 |
|---|---|---|---|---|---|
| 726 | 60 ms (every request walks) | 115 µs | 276 µs | 1 348 µs | 1 583 µs |
| 4 596 | 60 ms | 108 µs | 649 µs | 1 293 µs | 1 744 µs |
| 26 096 (stops at 20 000) | 60 ms | 109 µs | 2 413 µs | 1 526 µs | 3 579 µs |
| 726 | none (they share a walk) | 34 µs | 34 µs | | |
| 4 596 | none | 45 µs | 31 µs | | |
| 26 096 | none | 24 µs | 30 µs | | |

In two of the three v6 runs the largest tree had 30 605 elements; v6 doesn't walk, so that changes nothing. With a tree at the limit that is
about 2.4 ms on the UI thread (95th percentile 3.7 to 6.8 ms) at most every 50 ms, in debug.

## 5. Flutter's errors over the VM service

`connectWsTransport` can listen to the `Extension` stream; `createSessionWatcher` opens a WebSocket of its own for it (loopback only, address
never logged) when the host passes `onFlutterError`. `onStructuredErrors(id, true)` means: we listen **and** the app says it posts them
(`ext.flutter.inspector.structuredErrors`).

| Run (a page whose build throws, opened twice) | `onStructuredErrors` | Events | Size (characters) |
|---|---|---|---|
| debug, one hot restart | true, once | 4 of 4 | 34 787, 28 092, 34 787, 28 092 |
| debug, background isolates "warn" | true, once | 2 of 2 | 34 787, 28 092 |
| no-debug | never | 0 (the console has the text) | |
| debug, two hot restarts, connection cut after the first event | true, false, true (1 s later) | 6 of 6 | |

- DDS keeps the `Extension` history and sends it to each new listener. That is good for the first connection (errors before we listened) and would
  double them after a reconnect: in the last run the second connection got 6 events, one of them a repeat, which is dropped by its time.
- An event over 1 MB is dropped before it is parsed, with one log line. Three new connections per session, then the console is all there is.

## 6. What doesn't work

- **A tab switch less than 50 ms after a walk** keeps the old tab's name if no route changed. Tabs without a navigator of their own (a plain
  `IndexedStack`, `PageView`, `TabBarView`) always have the name of the page around them.
- An unnamed page written inline gets the class of its first widget (`Scaffold`, `Text`), or no name if there is only layout (`SizedBox`).
- A request of a page that is hidden, or of a timer, has the name of what is on screen then, not of the code that asked.
- With `--obfuscate` classes are renamed, so unnamed pages have no name (checked in a small AOT program, not in an app). Route names stay.
- **Web**: Chrome sessions don't use the entry (§11.3), so there is no screen there.
- A library that shows pages without Flutter's `Navigator`: the name of the page around them, or none.

Not run: a real device or emulator, profile mode, and any Flutter older than 3.50.4 (those were only analyzed).
