# PERF-8: 0.17.0, 0.18.0 and 0.19.0: loading, the panel, linking an error, memory (2026-12-26)

0.18.0 moved the MCP server out of the start (CONTRACTS §26.11) and links app errors to requests (§26.3). 0.19.0 adds
WebSocket servers made up and several apps at once (§27). This pass (§27.8) asks:
1. What did that do to loading, to the panel and to the size?
2. How long does linking an error take with 1 000 requests?
3. Can the proxy keep at least 20 % less memory after 1 000 answers of 100 KB (PERF-6 #3)?
4. Can `mockttp` go to 4.8?

These are measurements, not estimates. Where a number is derived, the derivation is stated. **No code was changed.**

## 1. Environment and method

| | |
|---|---|
| Machine | Apple M4 Max (14 cores), macOS 27, Node v26.4.0 |
| 0.19.0 | the working tree of 15:38 on this day, on top of `d550013`: **not the finished release**. Files of the proxy have changed since |
| 0.17.0, 0.18.0 | built from their tags with the libraries installed now, so their bundles differ a little from the released ones (0.17.0: 3 027 013 bytes here, 3 015 182 in PERF-7) |
| Load | Not quiet: other work ran on the machine. The load average was 1.1–7.2 for §4, 1.2–2.9 for §2 and §3. The versions always took turns, one run each |

- **Loading**: PERF-7's script: `require()` of the bundle with a stub `vscode`, a new process each time, 15 per version.
- **Panel**: the real sidecar serves its page to headless Chrome (1400×480), and 1 000 requests go through its real proxy. So each
  version gets the messages that its own host sends. Heap: `Runtime.getHeapUsage` after a forced GC. Time: `TaskDuration`.
- **Linking**: `linkError` of each version, bundled with esbuild, over 1 000 finished requests. The first call and the median of 25 more, three
  processes per version.
- **Memory**: PERF-6's drive of the real sidecar: 1 000 × 100 KB JSON over plain HTTP, keep-alive, 8 at once. "Kept" is the macOS footprint
  13 s after the last answer. "Live" is heap plus external memory after a forced GC.

Not measured: **F5 → first request**. It needs a real VS Code window. PERF-7 §2 has the last numbers (0.17.0).

## 2. Loading and size

| | 0.17.0 | 0.18.0 | 0.19.0 (tree) |
|---|---|---|---|
| `require()` of the extension, fastest / median of 15 | 65.0 / 65.7 ms | **40.1 / 40.6 ms** | **41.2 / 41.7 ms** |
| `dist/extension.js` | 3 027 013 bytes | 2 610 439 | 2 689 073 |
| `dist/mcp.js` (loaded after activation) | in `extension.js` | 567 785 | 577 577 |
| `webview.js` (gzip) | 407 103 (131.5 KB) | 468 046 (152.4 KB) | 465 313 (152.2 KB) |
| `webview.css` (gzip) | 71 564 (13.0 KB) | 81 114 (14.8 KB) | 83 064 (15.2 KB) |
| `sidecar.js` | 3 350 419 | 3 507 805 | 3 595 671 |

- §26.11 asked for 10 % less load time. It is **38 % less** (65.7 → 40.6 ms). 0.19.0 gives 1.1 ms of that back.
- `mcp.js` takes 32 ms of its own when it is loaded, after activation.
- `extension.js` is 11 KB below the temporary budget of 2 700 000. Measured + 20 KB would be 2 710 000: set it from the finished release.
- The files of the PDF viewer (1.97 MB, since 0.18.0) are loaded only when the pages of a PDF are shown.

## 3. The panel with 1 000 requests

Medians: four runs per version with 1 KB answers, three with 100 KB answers.

| | 0.17.0 | 0.18.0 | 0.19.0 (tree) |
|---|---|---|---|
| Heap, empty | 1.1 MB | 1.3 MB | 1.2 MB |
| Heap, 1 000 × 1 KB | 3.4 MB | 3.6 MB | 3.6 MB |
| Heap, 1 000 × 100 KB in 8 s | **100.4 MB** | **2.9 MB** | **2.8 MB** |
| Sent to the panel, 1 000 × 1 KB | 1.9 MB | 1.9 MB | 1.9 MB |
| Sent to the panel, 1 000 × 100 KB in 8 s | 112 MB | 0.9 MB | 0.9 MB |
| Main thread, 1 000 × 1 KB at full speed | 71 ms | 71 ms | 72 ms |
| Main thread, 1 000 × 100 KB in 8 s | 1 105 ms | 732 ms | 764 ms (734–800) |
| … of that JavaScript | 244 ms | 43 ms | 45 ms |
| Selecting 20 requests, 1 KB | 76 ms | 72 ms | 64 ms |

- Since 0.18.0 a large body stays in the host until its request is opened. That is the whole difference with 100 KB answers. With small answers
  the three versions are the same within the noise.
- At **full speed** (about 4 000 answers of 100 KB per second) the 0.17.0 panel got only 191–202 messages. The sidecar cuts off a page that
  can't keep up (`MAX_BUFFERED`, `uiServer.ts`), and had grown to 1 067–1 085 MB (RSS) by then. 0.18.0 and 0.19.0 got all of them, with 407–423 MB. The
  20 MB of heap that 0.17.0 shows there is not a panel with 1 000 requests, so the table uses the runs with a pause between requests.

## 4. Memory after 1 000 × 100 KB

| Footprint in MB, median (lowest–highest) | 0.17.0 | 0.18.0 | 0.19.0 (tree) |
|---|---|---|---|
| Kept, no page open | 376 (370–400), 5 runs | 383 (374–398), 5 runs | 392 (378–416), 10 runs |
| Kept, a client on the WebSocket | 422 (408–433), 3 runs | 402 (399–413), 3 runs | 391 (385–399), 6 runs |
| Live, no page open | 132 | 133 | 134 |
| Live after **Clear** | 33 | 34 | 35 |

PERF-6 #3 still holds: 360–430 MB kept, no leak. Live is higher than PERF-6's 22–32 MB because that was after **Clear**; about 100 MB of
it here are the 1 000 bodies. The versions differ by less than their runs do, except 0.17.0 with a client, which sent it every body.

Before the traffic the footprint is 94–100 MB. So about 100 MB is the process, about 100 MB the bodies, and the rest (derived: 190 MB) memory
that was freed and not given back.

**Tried, both against the tree:**

| | kept, no page | kept, client | CPU per request | answers / s |
|---|---|---|---|---|
| Tree (same series) | 394 MB | 394 MB | 0.45 ms | 4 251 |
| A: captured chunks are kept without a copy and joined in one shared buffer | 324 MB (**−18 %**) | 334 MB (−15 %) | 0.41 ms | 4 558 |
| B: bodies stored compressed (one run; a limit, not a working store) | 244 MB (−39 %, against 399 in its series) | | 0.77 ms (+67 %) | 2 003 (−54 %) |

- **The store stays as it is.** §27.8 asks for 20 %. A misses it, and it would hold on to buffers that belong to the network code.
- B would pass. But it halves the throughput, and every reader of a body (`getExchanges()`, `body:` filter, contract check, agents) would have to
  unpack it.

## 5. Linking an app error, 1 000 requests

0.17.0 has no links. First call / median, ranges over three processes:

| | 0.18.0 | 0.19.0 (tree) |
|---|---|---|
| 1 KB answers, the cause is there (first call of the process) | 7.2–7.7 / 1.2 ms | 7.3–7.4 / 1.2 ms |
| 1 KB answers, no cause | 1.4–1.5 / 1.1 ms | 1.3–1.4 / 1.1 ms |
| 100 KB answers, the cause is there | 5.1–5.3 / 3.3–3.5 ms | 5.0 / 3.1–3.3 ms |
| 100 KB answers, no cause | 5.0 / 3.2 ms | 4.9–5.3 / 3.2 ms |

The budget is 20 ms per error (§26.3): **met**. What a user waits for is the 300 ms until the answer and its source have arrived, not this. The right
request was found as `likely` in every run with a cause.

## 6. `mockttp` 4.8: not in 0.19.0

4.8.0 (2026-12-23) is genuine: registry signature, and a provenance that names the tag's commit in the project's repository. But it isn't a
small update from 4.6.5. It rewrites how request bodies are read and how requests go to the server (113 commits).

| Proxy suite, 42 files, 1 003 tests | passed | failed |
|---|---|---|
| 4.6.5 | **1 003** | 0 |
| 4.8.0, our code unchanged | 945 | **58** |
| 4.8.0 with the four changes below | 998 | **5** |

What breaks:
1. **gRPC stops** (most of the failures). A request is now paused until somebody takes `body.asStream()`; our relay reads the request itself.
2. The 32 MB limit of a held answer still works, but the app gets "premature close" instead of the reason.
3. The head of every streamed HTTP/1.1 answer is now flushed, so a Latin-1 header value is encoded twice.
4. The bundles don't build: the stubbed agents have new names. With the stubs renamed, `extension.js` is 823 bytes larger.
5. **Open**: an event stream that the app or the server ends is recorded with the wrong state or reason (2 tests), gRPC-Web calls sent again (2), a
   client certificate asked for on the gRPC relay with TLS 1.2 (1).

`npm audit --omit=dev` reports 4 advisories with 4.6.5 (`basic-ftp`, and `get-uri`, `pac-proxy-agent` and `mockttp` because of it) and none with 4.8.0.
**None of that code is shipped**: the bundles replace `pac-proxy-agent` with a stub, and contain no `basic-ftp` or `get-uri`. The other 24
advisories are in development tools and stay with either version.

## 7. Findings

| # | Finding | Status |
|---|---|---|
| 1 | Loading the extension: 65.7 → 40.6 ms (0.18.0), 41.7 ms now | Done |
| 2 | Panel with 1 000 × 100 KB: 100 → 3 MB heap, 112 → 0.9 MB sent, since 0.18.0 | Done |
| 3 | Linking an error: 1–3 ms, 8 ms at worst, of 20 | OK |
| 4 | The sidecar keeps about 390 MB after 1 000 × 100 KB, as before | Open, as PERF-6 #3. Best try: −18 %, below the 20 % asked for |
| 5 | `mockttp` 4.8.0 fails 58 tests of the proxy | Stays at `~4.6.5`. Its own piece of work after 0.19.0 |
| 6 | `extension.js`: +79 KB since 0.18.0 | Set the budget from the finished release |

Not measured: F5 → first request, a real IDE, phones and emulators, Windows and Linux, HTTPS or HTTP/2 traffic in §3 and §4.
