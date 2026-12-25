# PERF-7: 0.17.0, and the time from F5 to the first request (2026-12-25)

0.17.0 adds previews, duplicate / N+1 detection, comparing two requests and a new panel layout. It also carries four small
speed fixes (CONTRACTS §25.6). This pass asks three questions:
1. How long does a launch take with and without interception (§25.7)?
2. Did the speed fixes do what they promised?
3. What do the new features cost?

These are measurements, not estimates. Where a number is derived, the derivation is stated.

## 1. Environment and method

| | |
|---|---|
| Machine | Apple M4 Max (14 cores), macOS 27, Node v26.4.0 |
| 0.17.0 | the working tree on top of `3642a75`, packaged as the VSIX |
| 0.16.0 | the released extension, as installed from the Marketplace. For the panel comparison: the panel rebuilt from `3642a75`, whose panel sources are 0.16.0's |
| Load | **Not quiet.** The owner's own Flutter tests ran on the same machine (load average 4–24). This matters for §2 only; the other sections compare runs taken in turns, or need one core for a few seconds |

- **Launch** (`FI_SUITE=launch`, in the repo): real VS Code 1.151.1 with Dart-Code 3.150.0 and the packaged VSIX starts the
  integration fixture on the macOS desktop. The clock runs from `startDebugging` to the moment the app's request reaches the
  test's own server, so both modes are timed the same way. The first run after a change of mode builds again and isn't
  counted.
- **Panel** (`perf7/panel.mjs` in the session scratchpad): both versions in headless Chrome, 1400×480, 1 000 requests in the
  list. `TaskDuration` and its parts come from Chrome's own metrics. Two series of three rounds per version, in turns.
- **Functions** (`perf7/units.mts`): the sources bundled with esbuild, 10–15 rounds after a first call, two processes.
- **Loading the extension** (`perf7/req.cjs`): `require()` with a stub `vscode`, a new process each time, 12 per version in
  turns.

## 2. F5 → first request

**Interception adds about 0.35 s to a launch of 9–10 s. The extension's own work was 12–26 ms of that, and is 1–4 ms on the
desktop and iOS simulators since the fix below.** The first number
is a best estimate, not a precise one: the machine was never quiet, and single runs of the same launch differ by seconds.

"Off" is the same VS Code with the extension installed and **Intercept: off**. A VS Code without the extension wasn't measured.

| Session | load average | runs per mode | off: fastest / median | on: fastest / median | fastest on − off |
|---|---|---|---|---|---|
| A (off, on, off) | 8, then up to 24 | 5 | **9.38** / 9.77 s | **9.72** / 12.33 s | **+0.34 s** |
| B (off, on, off) | 5–15 | 5 | 12.53 / 18.61 s | 11.41 / 12.31 s | −1.12 s (noise) |
| C (in turns) | 10–19 | 6 | 11.06 / 14.87 s | 9.86 / 10.91 s | −1.20 s (noise) |
| D (in turns) | 4.5–9.5 | 6 | **9.18** / 9.87 s | **9.53** / 10.93 s | **+0.35 s** |

How to read it:
- Interception can't make a launch faster, so B and C only show the load of the machine. §25.7 asks for medians, and they are
  in the table, but here they can't be trusted: even in D they are 1.06 s apart because the last two runs with interception
  took 15–16 s.
- Other programs can only add time, so the fastest run is the closest to the real cost. A and D, the only sessions with
  calm stretches (A before the load rose), agree on it.
- Session A showed that one long block per mode counts a change of load as a cost of interception. The suite now lets the
  modes take turns, two runs each, and prints the fastest run too.

What the extension itself does before the app starts, from its log (`launch prepared in …`, A–D):

| | total | proxy | CA | entry | adb |
|---|---|---|---|---|---|
| First launch after VS Code opens | 146–598 ms | 131–580 ms (loaded on first use) | 0 | 1–3 ms | 13–29 ms |
| Every launch after that | **12–26 ms** | 0 | 0 | 0–5 ms | 11–22 ms |

So nearly all of the preparation of a normal launch was one `adb` call, made even for a macOS desktop launch, where it isn't
needed. **Fixed:** desktop devices and iOS simulators no longer ask `adb`. Repeated with that build: 1–4 ms per launch,
122–157 ms for the first one. Android phones, unknown devices and wireless `adb` ids still do. The rest of the 0.35 s is outside the extension's preparation (the generated entry, the app's own start through the
proxy). It wasn't broken down.

## 3. The speed fixes

| | 0.16.0 | 0.17.0 | target |
|---|---|---|---|
| Messages to the panel for 200 requests, store full (1 000) | 600 | **240** (200 exchanges + 40 lists of removed ids) | ≤ 260: **met** |
| Looking up one of 1 000 requests by id | 0.03 ms (copy the list, then search) | **0.02 µs** | O(1): **met** |
| Filter passes per change of the list | 3 (list, status line, Export) | **1** | 1: **met** |
| gRPC hook in an app without a gRPC package | on | **off** (seen in every launch log of §2) | off: **met** |

The first one is the only fix a user could notice, and only in a busy session. The others are tidy rather than fast: a filter
pass over 1 000 requests takes at most 0.1 ms (0.7 ms the first time), so two passes less save about as much.

A unit test keeps the message count: `controller.v0170`, "a full store: at most 260 messages for 200 requests".

## 4. The panel

Main-thread time in Chrome, best of each series of three (two series per version):

| | 0.16.0 | 0.17.0 |
|---|---|---|
| 200 requests in 2 s into a full list, as each version's extension reports them | 328 / 335 ms | **306 / 278 ms** |
| … of that JavaScript | 13 / 13 ms | **10 / 8 ms** |
| … of that layout | 34 / 35 ms | 43 / 39 ms |
| Selecting 20 requests one after the other | 56 / 57 ms | 55 / 59 ms |
| Typing 7 letters into the filter and clearing it | 23 / 17 ms | 24 / 21 ms |

The new layout costs a little more to lay out, and fewer messages save more than that. Selecting and filtering are the same
within the noise: about 3 ms per selected request.

More fits on the screen, too (1400×480, with an approval and three warnings waiting): the list starts at 93 px instead of
237 px and shows 15 rows instead of 9. The body of a finished request has 230 px instead of 71 px (average of 12 requests).

## 5. What the new features cost

| | first call | then (median) | when it runs |
|---|---|---|---|
| Duplicates and N+1 over 1 000 requests | 6–8 ms | 2.2–3.2 ms; 4.3–5.8 ms when every body is new | at most once a second while traffic flows. Budget 10 ms: **met** |
| … with 32 parameters per URL | | 5–8 ms (34–51 ms before REVIEW-17 #10) | |
| Is this text a JWT? | 0.4 ms | 2.3 µs | per string on screen that could be one |
| **Decode** | 1.0–2.5 ms | 6 µs | on click |
| Finding the parts of an upload with a 4 MB file | 5 ms | 4 ms | when the upload is opened |
| Checking an SVG: 1 KB / 76 KB / 759 KB | 1 / 3–4 / 15–18 ms | 0.05 / 1.7 / 14–16 ms | before it is drawn |
| Refusing an SVG that would draw 100 million shapes (1.6 KB) | 0.1 ms | 0.07 ms | before it is drawn. Drawing far smaller ones froze Chrome (REVIEW-17 part 2 #1) |
| Comparing two requests with 101 KB answers | 17–19 ms | 9–10 ms | on click, or `compareWith` |

Nothing here runs for a request that nobody opens, except the duplicate and N+1 analysis.

## 6. Size and loading

| | 0.16.0 | 0.17.0 | |
|---|---|---|---|
| `dist/extension.js` | 2 965 285 bytes | **3 015 182** | +49 897 (+1.7 %) |
| `webview.js` | 370 322 bytes | **407 032** | +36 710 (gzip 118.5 → 131.8 KB) |
| `webview.css` | 63 442 bytes | **71 555** | +8 113 |
| VSIX | | 1.21 MB, 11 files | |
| `require()` of the extension, fastest / median of 12 | 65.7 / 67.2 ms | **67.1 / 68.9 ms** | +1.4 / +1.7 ms |

The largest new modules in the extension are `exchangeDiff.ts` (9.9 KB), `issues.ts` (9.3 KB), `bodyFiles.ts` (7.8 KB),
`multipart.ts` (5.2 KB) and `lineDiff.ts` (3.2 KB). No dependency was added.

**Budget: 2 990 000 → 3 035 000** (3 015 182 + 20 KB), as PERF-3 and PERF-4 did. The build passes with it.

## 7. Findings

| # | Finding | Status |
|---|---|---|
| 1 | F5 → first request: about +0.35 s on 9–10 s, 12–26 ms of it in the extension | OK. Repeat session D on a quiet machine for a median that can be trusted |
| 2 | `adb` was asked on every launch, also for macOS desktop (11–22 ms) | **Fixed** (`rewrite.ts`): 12–26 ms → 1–4 ms on the desktop and iOS simulators |
| 3 | 600 → 240 messages per 200 requests with a full store; the panel needs 7–17 % less main-thread time for them | Done |
| 4 | The new layout costs 4–9 ms more layout time per 200 requests | Accepted: smaller than what the messages save |
| 5 | Every new feature stays within its budget or runs only on click | OK |
| 6 | Extension +50 KB, panel +45 KB, loading +1.5 ms | Accepted, budget raised to 3 035 000 |

Not measured: the time of launches on a phone or emulator, Android Studio, Windows and Linux.
