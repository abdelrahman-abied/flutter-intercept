# Spike: which response caused this app error, and on which screen? (0.18.0, CONTRACTS §26)

Date: 2026-12-25. Flutter 3.50.4 / Dart 3.14.4. A scratch app (http, dio, go_router) with 16 cases, run through the
real proxy and the real generated entry on a windowless Android 17 emulator, and through `flutter debug_adapter` like
Dart-Code. Nothing was added to the app. Scratch code, not committed.

## Verdict

| Question | Answer |
|---|---|
| Can we see every uncaught error without app code? | Yes: 16 of 16 on Android, each once |
| Can we name the response that caused it? | 12 of 13 network cases, also with a request every 100 ms from the same functions; the 13th has no evidence, so it says nothing |
| Do unrelated errors get blamed on a request? | Never as "likely" (3 cases: 2 "possible", 1 none) |
| Can each request carry the name of its screen? | 14 of 16 checks; the other two have a known fix (below) |

## 1. Where errors show up

| Error | Run | Where | Stack |
|---|---|---|---|
| Uncaught async (`Unhandled Exception:`) | debug, no-debug | console text only: `flutter run --machine` stdout, DAP `output` events. Not in any VM service stream | full |
| Framework (build, layout, gesture…) | debug | VM service `Extension` stream, `Flutter.Error`, structured JSON | full, **every** error |
| the same | debug, console text | Dart-Code's adapter prints it as `════ Exception caught by widgets library ════` | **first error only**; later ones have no stack |
| the same | no-debug (`structuredErrors=false`) | console text `══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══`, then one line `Another exception was thrown: …` | first error only |

- So: framework errors from the VM service where there is one, else from the text; uncaught async errors always from the text.
- Android puts `E/flutter ( 5326): ` before every line. Lines of **other** apps came through as well (another pid), so lines
  are grouped by pid and an error block never mixes two.
- `flutter-tester` ends the app at the first uncaught error, so this can't be tested there. A real device goes on.
- `renderedErrorText` in the event is complete for the first error only; the JSON (`properties` of the
  `DiagnosticsStackTrace` node, one line each) always is.

## 2. Linking

Only evidence counts. Time alone never links; it only breaks a tie.

| Evidence | Example | Weight |
|---|---|---|
| the response has the value the error names | `type 'Null' is not a subtype of 'String'` at `json['name'] as String`, and `name` is null in that response | 4 |
| the error quotes the body | `FormatException` followed by `<html>…` | 5 |
| HTTP facts | Dio's `status code of 404`, `uri = …`, a `TimeoutException after 0:00:00.3` and a request open for 300 ms | 5–6 |
| same function | `Api.user` is in the error's stack and in the request's | 3 (its own call site), 2 (a caller) |
| same class | `_ItemsState.build` crashed, `_ItemsState._load` asked | 1 |
| the key is there and its value fits | | −4 |

"Likely" needs one of the first three and ≥ 4 in total; "possible" needs ≥ 2.

- The key comes from the source line at the error's line and column (`json['name']`, `user.city!`). For a cast inside a closure
  (`(json['tags'] as List).map((e) => e as String)`) the items of the list at that key are checked.
- Among three parallel calls of one function, the value evidence picked the right one. With 100 ms polling in the
  background, all links stayed the same.
- **Not linkable**: `FutureBuilder` swallows the future's error and the app then does `snapshot.data!`. Nothing on that line
  names a field. It stays without a link.
- A `compute` isolate's error has no common frame, but its value evidence works.

## 3. Screen and restart

- `Flutter.Navigation` (VM service) looked right at first: always 1–30 ms before the screen's own request. It isn't usable:
  on a pop it names the route that was **closed**, so a push of the same name can't be told from a pop, and the pages API
  (`go_router`'s `go`) sends nothing. It also carries route arguments, which may be personal.
- Instead the generated entry reads the route on screen when a request starts, with public API only: walk the element tree, skip
  `Offstage` and `TickerMode(enabled: false)` branches (tabs that are kept alive), and ask each `NavigatorState` for its top route
  with `popUntil((r) { top = r; return true; })`, which pops nothing. The deepest navigator wins.
- Right for `Navigator` (push, pop, the same route twice, in the same turn), `go_router` 18 (`go`, `push`, `pop`) and
  `StatefulShellRoute` tabs. Cost in debug: 0.15 ms median, 3.5 ms once (first call), about 250–900 elements.
- Two misses, both to be fixed in the build: a request in the first widget's `initState` (no tree yet: read it again when the trace is
  sent, 100 ms later), and an unnamed dialog over a named page (keep the page's name; for an unnamed page use its widget's class).
- Restart: the entry's trace prefix is new for every start of the main isolate, so requests after a hot restart are told apart
  without the VM service.

## 4. PDF pages

`pdfjs-dist` 6.5.438 (Apache-2.0): 474 KB + 1 272 KB of code, 515 KB compressed; the VSIX is 1.2 MB today. The worker contains one
`new Function`, which the panel's CSP blocks (no `unsafe-eval`; the files built for 0.18.0 contain none). Loaded only when someone asks for the pages.
