# Review 18: v0.18.0 — app errors, opened files, the resilience check, screens, WebSocket messages, the PDF viewer, agents

**Status: fixed, see "Fixes" of each part.** Three independent reviews of the uncommitted 0.18.0 working tree on `main`, on top of 121775f:
part 1 the proxy and the new host modules, part 2 the panel, part 3 the hosts and the agent API. No high finding.

## Part 1: proxy and host modules

Independent security and correctness review of the uncommitted 0.18.0 working tree on `main`, on top of
121775f. It covers the proxy and the host modules of CONTRACTS §26. The panel, the sidecar, the IntelliJ plugin, the agents
and the PDF code are part 2.

Scope:
- extension: `errors/**`, `opened/**`, `faults/**`, `entry/{generator,screen}.ts`, `vm/**`, and the changed message in
  `ui/{clientCerts,clientCertUi}.ts`;
- proxy: `check-rule`, `ws-messages`, `ws-flow`, `trace`, `source`, `intercept-proxy`, `rules`, `exchange-store` and the
  smaller changes in `lan`, `http-edits`, `handler-flow`, `replay-flow`, `grpc-*`.

I read the code and ran 17 throwaway probes against bundles of the real sources, outside the repo: the real
`InterceptProxy` with loopback servers and WebSocket clients, a scratch Flutter app with widget tests (Flutter 3.50.4,
headless), and OpenSSL files made for the test. Parsers were timed at 1x, 2x and 4x size. The machine was doing other work
at the same time: read the times as orders of magnitude. Each finding says whether it was **run** or **read**.

Threat model as in REVIEW-1 to REVIEW-17. New in 0.18.0: console text and `Flutter.Error` events are parsed all the time
and compared with recorded bodies; a file from anywhere becomes exchanges; the tool changes answers by itself while a check
runs; the entry tells the proxy the name of the app's screen.

No high finding.

| # | Severity | Where | What it achieves | Proof | Smallest fix |
|---|---|---|---|---|---|
| 1 | medium | `proxy/src/intercept-proxy.ts:1662-1664` (`matchRule`), `extension/src/faults/plan.ts:278-296` (`changedAnswers`) | **The resilience check goes around the user's own rules.** With a `block`, `mapRemote` or `mock` rule on the address, `empty` / `null-fields` still sends the app's request to the real server. | run: production asked 0x with the rule, 1x during the check, for all three kinds | A check rule that needs the server (`mutate`) gives way when an enabled rule of the user (other than throttle) matches the request |
| 2 | medium | `extension/src/errors/link.ts:287-290, 302` (`quoted`) | **A server blocks the host for 1–3 s per app error** with answers made of line breaks; repeats every 2 s for an error that comes back. | run: 200 answers of 256 KB / 512 KB / 1 MB: 1.1 / 1.9 / 2.7 s (contract: 20 ms) | Charge the line walk and the searches to `budget.chars`, stop when it is used up |
| 3 | low | `extension/src/opened/har.ts:54-62` (`entriesOf`) | **A HAR file below the 100 MB limit freezes the host or ends its process.** | run: 24 MB 0.9–1.5 s; 48 MB 10 s; 99 MB 2.2 GB of heap, and `Reached heap limit` with a 2 GB heap | Count `{` and `[` in one pass before `JSON.parse`, refuse above a few million |
| 4 | low | `extension/src/entry/screen.ts:315-320` (`_clean`) | **A token in the fragment of a route name becomes the screen name** and is stored, exported and shown. | run: `/callback#access_token=SECRET&state=1` arrives complete | Cut at the first `?` or `#`, also in `cleanScreen` |
| 5 | low | `proxy/src/intercept-proxy.ts:1514-1537` (`resume`), `proxy/src/ws-messages.ts:159-168`, `proxy/src/types.ts:120-125` | **A decision about one held WebSocket message can hit the next one**, which nobody has seen. | run: a second "drop" drops the next message; an edit made for A replaces B after a timeout | Optional `{dir, index}` in `WsEdit`; do nothing when that message isn't the held one |
| 6 | low (older) | `extension/src/entry/generator.ts:895-903` (`writeEntry`); callers `debug/provider.ts:222`, sidecar `launch.ts:175` | **A cloned repo makes a launch write outside the project** through a planted link; only the CLI is protected (REVIEW-7 #13). | run: files written outside the project; a file outside overwritten with the entry | Call `unlinkIfLink(plan.entryPath)` and the CLI's real-folder check inside `writeEntry` |
| 7 | low (older) | `proxy/src/trace.ts:93` (`parseTraceBody`) | **Waiting stack traces keep 1 MB each while counted as 16 KB.** Reachable by the app, a local process and the paired LAN device. | run: 400 POSTs of 1 MB: +383 MB of heap with a limit of 8 MB | Copy the slice, as `cleanScreen` now does |
| 8 | low | `proxy/src/ws-messages.ts:325-326, 379` | **The limits for held messages count payload bytes only**: 1-byte messages cost about 340 bytes each. | run: 8 connections, 784,000 messages: counted 1 MB, +248 MB of heap, no limit reached | Count `buf.length + 300` per message |
| 9 | low | `extension/src/errors/service.ts:201-233` (`record`) | **100 listed errors keep 76 MB, or make a list of 12 MB** that goes to the panel up to 4 times a second. | run: 23 KB of list, 76 MB of heap; frame lines of 2,000 characters: 11.6 MB of JSON | Copy `uri` and `fn` of each frame and cut them at about 500 characters |
| 10 | low (wrong message) | `extension/src/ui/clientCerts.ts:117` (`reasonOf`) | **A damaged certificate is reported as "the passphrase is wrong"** although the passphrase is right. | run: 2 damaged certificates with an encrypted key and the right passphrase | Take `asn1` and `wrong tag` out of `garbled` |
| 11 | info | `extension/src/errors/message.ts:157-169` (`hideQuotedText`), `extension/src/errors/json.ts:386` (`shownKey`) | **Response text that still gets through** the replacement in messages and in evidence paths. | run: 7 kinds of message, keys that look like names | See details; decide in part 2 (agents) |
| 12 | info | `proxy/src/check-rule.ts`, `extension/src/faults/runner.ts` | **The check can't tell two apps apart**: the first client that calls the address gets the bad answer. | run: a second client got the 500, the app under test got the normal answer | Say so in the picker or contract; or bind the check to one trace `run` |
| 13 | info | `extension/src/errors/service.ts:255, 305` (`clear`) | **An error from before "Clear" appears after it**: texts held back for 1 s aren't dropped. | run: list empty after Clear, old error listed 2.5 s later | Cancel `session.held` in `clear()` |

**Common root of 2, 3, 7, 8 and 9:** the limit counts something other than the cost. Budgets should be charged where the
work is done, and a slice that is kept should be a copy (V8 keeps the whole parent text alive).

### Details

#### 1 (medium) The resilience check goes around the user's own rules

`matchRule` returns the check's rule before it looks at any other rule. For `empty` and `null-fields` that rule is a `mutate`,
which asks the real server and changes its answer. `changedAnswers` avoids this only when the **newest recorded 2xx JSON
answer** was made by a rule. A rule added since then, or one that gives no 2xx JSON (`block`), isn't seen.

**Reproduced** with the real proxy: the app calls `/users/7` once; the user then adds a rule for this address; the check runs.

| the user's rule | with the rule | during the check |
|---|---|---|
| `block` | 403, production asked 0x | `200 {}`, production asked 1x |
| `mapRemote` to staging | staging asked | `200 {}`, **production** asked 1x |
| `mock` | the mock, no server asked | `200 {}`, production asked 1x |

**Impact:** a request that the user kept away from production, with its cookies and tokens, reaches it because of a test. The
contract (§26.9) says that no server is asked where a rule of the user made the answer. The check covers GET requests only, so
normally nothing is changed there; that keeps it at the lower end of medium.

**Fix:** decide per request, in the proxy, where the current rules are known: a `mutate` check rule doesn't match when an
enabled, unspent rule of the user other than throttle matches. The endpoint then ends as "not called" or gets its own reason.
Deciding again in the planner isn't enough: rules can change while the check runs.

#### 2 (medium) Linking an error to its response blocks the host

`quoted` walks to line N of each candidate body with `indexOf('\n')`. N comes from the message, the body from the server, and
neither the walk nor `body.includes(plain)` is charged to the budget. An answer of N line breaks followed by garbage makes
Dart's own `jsonDecode` error name line N+1.

**Reproduced** (time of one `linkError`):

| body | 1 body | 50 bodies | 200 bodies |
|---|---|---|---|
| 256 KB | 6 ms | 303 ms | 1,110 ms |
| 512 KB | 8 ms | 505 ms | 1,873 ms |
| 1 MB | 12 ms | 790 ms | 2,683 ms |

200 bodies of 256 KB fit in the store (1,000 exchanges, 256 MB). An error that comes back is linked again every 2 s or
more. Smaller overshoots of the 20 ms: `body.includes` 113 ms, `trim` of a body of blanks 70 ms, short strings searched in the
message 67 ms, objects without the key 27 ms.

**Fix:** subtract the characters walked or searched from `budget.chars`, and stop at 0. A cheap first test also helps: a body
with fewer characters than `line` can't have that line.

#### 3 (low) A HAR file within the limit freezes the host or ends its process

The size is checked, the structure isn't, and `JSON.parse` turns 3 characters into an object. The comment (`har.ts:9`)
measures ordinary files: 0.1–0.5 s and up to 0.5 GB.

**Reproduced** with `{"log":{"entries":[],"x":[…]}}`:

| content of `x` | 6 MB | 12 MB | 24 MB | larger |
|---|---|---|---|---|
| empty objects | 152 ms, +134 MB | 407 ms, +268 MB | 864 ms, +536 MB | 99 MB: 11 s of CPU, +2,211 MB |
| nested lists | 454 ms, +174 MB | 884 ms, +348 MB | 1,536 ms, +696 MB | 48 MB: 10.2 s, +1,392 MB |

With a heap limit of 2 GB the 99 MB file ends the process: `FATAL ERROR: Reached heap limit`. No `try` catches that. It takes
the other extensions, or the sidecar with the proxy, with it. Low because the user has to open such a file.

**Fix:** one linear pass that counts `{` and `[` outside strings and refuses above, for example, 5 million. Files with 20,000
requests have about 1–2 million. Or parse in a worker with `resourceLimits`.

#### 4 (low) A fragment in a route name is kept

`_clean` cuts at `?` only. **Reproduced** in a widget test: `/callback#access_token=SECRET&state=1` is the screen name, as a
pushed route and as the platform's start route (a deep link). `/orders?user=SECRET` gives `/orders`, as intended. OAuth's implicit
flow puts tokens in the fragment. The name goes into `Exchange.screen`: the panel, HAR exports, and the agents.

**Fix:** cut at the first `?` or `#` in the entry (template version up) and in the proxy's `cleanScreen`. Values in the path
(`/reset-password/<token>`), user info (`app://user:<token>@host/x`) and `;token=…` also stay; those need at least a sentence in
the documentation.

#### 5 (low) A decision about one held message can hit the next one

`resume(id, edit)` names the connection, not the message. When a message goes on, the next one that matches is held under the
same id at once.

**Reproduced:** two `resume(id, {drop: true})`: "pay 10 EUR" is dropped, and so is "unlock the door", which was never shown. With the
breakpoint timeout: A goes on by itself, then the edit made for A arrives: the server gets `A` and `A, edited`; B is gone.

The comment in `ui/handlers.ts:85` ("makes the host's resume a no-op") is right only when nothing else is held. The panel's
own flag against double clicks makes the window small; the timeout case stays.

**Fix:** `WsPause` already has `dir` and `index`; send them back with the decision and do nothing when they differ.

#### 6 (low, older code) A launch writes through planted links

**Reproduced** with `writeEntry`:
- `.dart_tool/flutter_intercept` is a link to a folder: all three files are written outside the project;
- the entry's own path is a link to a file: that file is overwritten with the entry;
- a folder with the name of a screen file: the launch fails with a raw `EISDIR`;
- a link or other text at a screen file's path is replaced (in order).

The content is always ours, so this destroys or creates files but doesn't run code of the attacker's choice. The CLI has had
the protection since REVIEW-7; VS Code and the sidecar call the same `writeEntry` without it.

**Fix:** put both checks (no link at the entry's path, every folder below the project a real one) into `writeEntry`.

#### 7 (low, older code) Waiting traces keep the whole POST

`stack.slice(0, 16 K)` keeps its parent text, up to 1 MB. The same was fixed for `screen` in this release. **Reproduced:** 400 POSTs
of 1 MB with one trace each: +383 MB, where the code's own limit is 8 MB; with the store full about 512 MB for a minute or
more. A long `screen` doesn't grow the heap. **Fix:** `Buffer.from(s, 'utf8').toString('utf8')` for the stack too.

#### 8 (low) Small held messages aren't counted at their cost

**Reproduced:** 2 connections +62 MB, 8 connections +248 MB, with 49,000 messages of 1 byte per direction. The message limit
(50,000) is per direction and the total (64 MB) counts payload, so memory grows with the number of connections. It needs a
WebSocket breakpoint of the user. **Fix:** add about 300 bytes per message, both when it is queued and when it goes on.

#### 9 (low) Listed errors are larger than they look

The frames' `uri` and `fn` are slices of the block's stack text and have no limit of their own. **Reproduced:** 100 errors with one real
frame each and long lines that aren't shown: 23 KB as JSON, 76 MB of heap; after Clear 1.3 MB (no leak). Through structured
events 19 MB. With frame lines of 100 / 1,000 / 2,000 characters the list itself is 0.7 / 5.8 / 11.6 MB. **Fix:** copy and cut.

#### 10 (low) "The passphrase is wrong" for a damaged certificate

With an encrypted key every `asn1`, `wrong tag`, `decoder` or `unsupported` error now counts as a wrong passphrase, although it
may come from the certificate.

| files, all with the right passphrase | OpenSSL | message shown |
|---|---|---|
| certificate damaged | `asn1 … header too long` | the passphrase is wrong |
| certificate cut off | `asn1 … too long` | the passphrase is wrong |
| key cut off, or not a key | `DECODER … unsupported` | the passphrase is wrong |
| damaged certificate, key not encrypted | `asn1 … header too long` | the file isn't a valid certificate / key |

In 3,000 wrong passphrases, 2,986 gave `bad decrypt` and 14 `DECODER routines::unsupported`, never an `asn1` error. **Fix:**
`garbled` only for `decoder|unsupported`. The damaged key then still blames the passphrase; "the passphrase is wrong, or the key
file is damaged" would be true for both. No path, passphrase or file content gets into a message.

#### 11 (info) What evidence and `hideQuotedText` still show

Not replaced: `FormatException: <text>` on the same line and the text before it; a second FormatException in the same message;
`Tried calling: foo("<text>")`; the second `` `…` is not one of the supported values `` (the replacement isn't global) and one over
several lines; `Invalid argument (x): …: "<text>"` and `Invalid argument: <text>`. In order: a single FormatException with and
without a place, `Receiver:`, `No enum value with that name`.

Evidence paths show each key that looks like an identifier, also when it is data (`sessions.<token>.name`). Addresses and
numbers become `*`. For the panel this is fine. For agents without the right to see bodies it is an open question for part 2.

#### 12 (info) The check can't tell two apps apart

The rule matches by method and address. **Reproduced:** with a second client on the same proxy, that client got the 500, the app
under test got the normal answer, and the check watched the wrong request for errors. Paired LAN devices and the tool's own
`send()` are left out (read).

#### 13 (info) Clear and texts held back

While the VM service is read, an error's console text waits 1 s for its structured event. `clear()` empties the list only.
**Reproduced:** the list is empty after Clear, and the old error is there 2.5 s later. **Fix:** cancel the held timers in `clear()`.

### Checked and in order

**App errors**
- The console parser is linear. 1 / 2 / 4 MB: different unhandled errors 46 / 97 / 204 ms, `Another exception` 38 / 77 / 164,
  blocks of frames 8 / 16 / 30, line breaks 24 / 48 / 94, message lines 18 / 35 / 71, open brackets 14 / 28 / 55; no line breaks,
  escape sequences and logcat prefixes about 0 (run).
- Message patterns on 2,000–8,000 hostile characters: 1.7 ms at most. Structured events: 1 million levels 17 ms, 5,000 stacks
  51 ms. Hostile source lines: 16 ms at most per error. `__proto__` changes nothing (run).
- No leak after Clear or at the end of a session (run).

**Opened files**
- 60,000 random broken entries: nothing thrown (run).
- Hostile addresses, header names, `Set-Cookie`, form fields, GraphQL bodies and error texts at 1 / 2 / 4 MB: no more than
  linear, 213 ms at most (run).
- Ids are made by us (`open-f<n>-<m>`), can't be those of live exchanges, and are matched exactly: `open-f1-01`, `open-f1-1e0` and
  `open-__proto__-1` find nothing. An `id`, `_state: paused-request` or `wsPause` in the file has no effect (run).
- Prototype keys are left out; line breaks and NUL are taken out of headers and names; `../../a/b.har` becomes `b.har` (run).
- "Edit and send": `send()` drops host, framing, proxy and `x-fi-*` headers and refuses CONNECT, other schemes and credentials in
  the address (read). cURL and Dart text made from hostile methods and addresses (quotes, `$( )`, backticks, bidi) stays quoted
  (run). Messages about a file never quote it (read).

**Resilience check**
- The rule can only be set through `setCheckRule`, which only the host calls; only mock, mutate and fault are accepted. It isn't
  used for `send()`, preflights, a browser's own requests, WebSockets, gRPC-Web and other LAN peers (read).
- Every way out of the runner removes the rule; `stop()` of the proxy drops it, and it can't be set while the proxy isn't running
  (read). Possible hardening: an end time in the rule itself, in case the host hangs.
- The made-up answers are `no-store` and lose `ETag` and `Last-Modified` (read).
- Planning: patterns on 16–64 KB addresses about 0 ms; 1,000 exchanges with 4 KB routes 406 ms, with 256 KB of blanks as bodies
  409 ms, only when the picker opens; `__proto__` and `constructor` as keys are safe (run).

**Entry**
- In widget tests, a page whose `runtimeType` throws and a navigator with its own `popUntil` cause no exception in the app; the
  own `popUntil` is called once (run). Everything on the way to a request's screen name is caught (read).
- Route arguments are never read; the code is off in release builds (read). Changed text in the screen files is replaced at the
  next launch (run).

**VM service**
- Connects to loopback addresses only; neither the address nor its token is logged; events over 1 MB aren't parsed; the numbers
  of new attempts and isolates have limits (read).

**WebSocket messages**
- Order, close with waiting messages, abort, the other direction, replayed connections, and giving back the original `send` and
  `close`: no fault besides 5 and 8 (order and limits run, the rest read).
- `sendWsMessage` is reachable only through the host (read). The connection whose message goes over the 64 MB total lets its
  messages go on, with a note. So a connection that keeps the total nearly full makes others give up their held messages: as
  contracted (read).

**Trace channel**
- Ids by pattern, 50 traces per POST, `run` and `screen` cleaned; `source`, `screen` and `run` are the only fields that can be
  set, once per exchange (read).

### Not checked

- Part 2: the webview, the sidecar, the IntelliJ plugin, `extension.ts`, the other files in `extension/src/ui`, the agent tools
  and the PDF code. Seen in passing, for part 2: a held message of up to 8 MB is sent to the panel again with each `exchange`
  event, up to 10 times a second (read).
- No real app on a device, simulator or emulator, no real hot restart, no real VS Code or Android Studio, no profile build.
  Older Flutter versions weren't run.
- LAN peers and the gRPC changes: by reading only.
- The heap limit was reached in plain Node with a limit of 2 GB, not in VS Code's extension host, whose limit and object sizes
  can differ.
- The full test suites weren't run, and the authors' new tests weren't reviewed for gaps.

### Fixes of part 1 (2026-12-26)

Every finding was fixed or, where it says so, written down. The reviewer's probes were run again on the fixed proxy.

| # | What changed | Regression test |
|---|---|---|
| 1 | A `mutate` check rule gives way to any enabled rule of the user that matches, except throttle; with one, the recorded answer is changed and no server is asked. Probe: production asked 0x for `block`, `mapRemote` and `mock`. | `proxy/test/check-rule`; `faults.plan` |
| 2 | The walk over lines and every search are charged to the budget, and linking may use a tenth of the time. | `errors.link` |
| 3 | A HAR file's objects, lists and commas are counted in one pass before `JSON.parse`; over the limit it is refused with a readable sentence. | `opened.perf` |
| 4 | A screen name is cut at the first `?` or `#`, in the entry and again in the proxy. | `proxy/test/trace`; `entry.screen` |
| 5 | `WsEdit.at` names the message a decision is for; the panel always sends it. When another one is held by then, nothing happens and the user is told. | `proxy/test/ws-messages`; `controller.v0180`; webview `components-v18` |
| 6 | `writeEntry` follows no link and writes only inside the real project folder, for all three hosts. The launch goes on without interception, with one sentence why. | `generator`; `provider.failed`; sidecar `launch` |
| 7 | What is kept of a stack, a screen name and a source frame is a copy. Probe: +7 MB (was +383 MB). | `proxy/test/trace` |
| 8 | Each held message counts its payload + 300 bytes. | `proxy/test/ws-messages` |
| 9 | `uri` and `fn` of a frame are copies of at most 500 characters. | `errors.service` |
| 10 | Only errors of the decoder with an encrypted key are called a passphrase problem. | `clientCertUi` |
| 11 | For agents the whole message is hidden when it quotes a response, and keys in evidence paths are hidden (part 3, #1). | `agent/api.v0180` |
| 12 | Written down in CONTRACTS §26.9: the first app that calls the endpoint gets the bad answer. | – |
| 13 | "Clear" also drops texts that are held back. | `errors.service` |

## Part 2: the panel and the PDF viewer

Independent review of the uncommitted 0.18.0 changes in `packages/webview`, and of how both hosts serve them (`extension/src/ui/view.ts`,
`sidecar/src/uiServer.ts`, the copy lists in both `build.mjs`). Contract: §26. The bundle built for the probes was byte-identical to
`webview/dist` (`webview.js`, `pdf.worker.js`). "Probe" = run in headless Chrome through the sidecar's real UI server and CSP, with a stand-in for the controller.

**Result: no script or HTML injection, no way around the CSP, no network from a PDF, no omitted body sent as an empty one, no control
lost. Two findings should be fixed before the release (1, 2): a small PDF freezes the panel or takes gigabytes.**

| # | Severity | Where | What it achieves | Proof | Smallest fix |
|---|---|---|---|---|---|
| 1 | MEDIUM | `src/pdf.ts` `draw`, `watch`, `stepsIn` | A PDF of 1.5 KB, below every limit, freezes the panel: 18 s for an A4 page, over 50 s for a tall one (still frozen when stopped). The 10 s limit can't fire: its timer is on the blocked thread. | probe | count painted area, not only steps |
| 2 | MEDIUM | `src/pdf.ts` | 96 KB with 300 nested transparency groups take over 5.5 GB in 0.8 s. No limit covers it. | probe | limit the depth of groups |
| 3 | LOW-MEDIUM | `WsMessages.tsx` `WsPauseEditor` | Enter held on "Drop message" for 1.5 s drops 12 messages, 11 of them unseen; Ctrl/Cmd+Enter held lets 10 go. | probe | ignore `e.repeat` |
| 4 | LOW | `state/filtering.ts` `latestRun`, `Toolbar.tsx` | With two devices and no restart, "Since last restart" appears and hides everything the first device sends. | probe | offer it only after a real restart, and say what it hides |
| 5 | LOW | `state/composer.ts` `sendWaiting` | "Resend" whose body never comes: nothing is sent and nothing is said. | probe | a timer for the 10 s |
| 6 | LOW | `styles.css` (`.issue-sub`, `.err-route`, `.notice`) | Long names from the app make the error list 1 037 px too wide; a long URL pushes the notice's "Dismiss" out of the panel. | probe | wrap or cut |
| 7 | LOW | `Resilience.tsx` `Cell`, `errors/service.ts:83` | After app errors are turned off and on, ids start again at `err-1`: a cell of the old table can open another error. | ids: run; the cell: reasoned | one counter per host run |
| 8 | INFO | `filter.ts` `BODY_TEXT_MAX` | A `body:` text that gets longer in lower case passes the panel's limit and is refused by the host: "Searching bodies…" stays. | run (both checks) | measure the lower-case text |

### Details

#### 1 (MEDIUM) A small PDF freezes the panel — probe
The limits count drawing steps, not what a step costs. The canvas is painted on the panel's own thread, partly after the library's code has
returned, so thousands of full-page rectangles are recorded in milliseconds and then block for seconds. `p3-blend.mts`, `p2-main.mts`:

| page | file | panel without an answer |
|---|---|---|
| 5 000 full-page rectangles with a blend mode, A4 | 883 bytes | 6.4 s |
| 20 000, A4 | 1.5 KB | 18 s, then "took longer than 10 seconds" |
| 20 000, 600 × 12 000 points | 1.6 KB | over 50 s, still frozen when stopped |
| 100 000 plain half-transparent ones, 600 × 12 000 | 5.2 KB | 11 s |
| 3 000 dashed lines, 600 × 12 000 | 0.8 KB | over 25 s, still frozen when stopped |
| one line of 60 000 curves, 600 × 12 000 | 4.5 KB | over 25 s, still frozen when stopped |

While frozen, Stop, Resume and "Hide pages" don't react either. It needs a click on "Show pages", but the bad page need not be the one on
screen: the next page is drawn without being asked for (`pdfPages.tsx`, `draw(at + 1)`; from the code, not run). The proxy runs in
another process and isn't blocked.
Fix: give a page a budget for area (each fill, stroke and picture counts its size in canvas pixels; blend modes, dashes and curves
more) and end it as "too complex". Making the canvas paint every few milliseconds helps the timer, but not against the last row: that is one step.
More thorough: draw in a worker on an `OffscreenCanvas`, which can be ended. None of these was tried.

#### 2 (MEDIUM) Nested transparency groups take gigabytes — probe
Every open group gets a canvas as large as the page. `p2-main.mts`, page 600 × 12 000 points:

| groups inside each other | file | memory of the whole browser, before → highest |
|---|---|---|
| 50 | 16 KB | 855 → 2 165 MB |
| 100 | 32 KB | 967 → 3 589 MB |
| 300 | 96 KB | 844 → 6 538 MB after 780 ms; I stopped it there |

Growth is about 27 MB per level; the depth isn't limited. An ordinary page took about 260 MB in the same measurement.
Fix: count `beginGroup` minus `endGroup` in `watch()` and end the page above, say, 20 levels, or above a sum of pixels.

Related, but within the limits: 3 000 comments that share one text of 1 MB (a 1 MB file) reached 4 GB before the 10 s ended the worker.
`getAnnotations()` is only used to say "form fields and comments aren't shown".

#### 3 (LOW-MEDIUM) A key that is held decides about messages nobody saw — probe
`p6-ws-spoof.mts`, messages that arrive 100 ms after each decision. The form puts the focus back on the same button for the next message, so the
key's repeats press it again. `at` can't help: each decision names the message that is held at that moment.
Fix: in the form's `onKeyDown`, `if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }`. (Not checked: the gRPC editor's Ctrl/Cmd+Enter has no such check either.)

#### 4 (LOW) "Since last restart" with two devices — probe
Requests of device A and B in turn, nobody restarted: the list says "App started", yet the toggle appears, and it leaves `/b1 /b2` and hides
`/a1 /a2 /a3`, also the one sent last. Its tooltip promises "what the app sent since it was last started or restarted". `runStarts` already knows the
difference (`restarted: false`). Fix: show the toggle only when a start has `restarted: true`, and keep runs that went on sending after it.

#### 5 (LOW) "Resend" can end in silence — probe
Host without an answer: 11 s later nothing was sent and no notice shown. The 10 s are only looked at when some other body arrives. Nothing is sent
wrongly. After a new snapshot the body is asked for again and sent once. Fix: a timer that calls `sendWaiting` after `RESEND_WAIT_MS`.

#### 6 (LOW) Long text — probe
At 900 px with a widget name of 180 characters and a path of 6 000: the app error list scrolls sideways by 1 037 px and the reason of the link is out of view (its
buttons stay). The notice for a body that is gone names the whole URL; "Dismiss" is off screen for the 8 s it stays.
Fix: `overflow-wrap: anywhere` on `.issue-sub > span`, `.err-route` and `.notice > span`; cut the URL in the notice.

#### 7 (LOW) Error ids start again — partly reasoned
`p7-errid.mjs`: "first" is `err-1`; after the setting is turned off and on, "other" is `err-1` too. The panel hides errors by id **and** time, but a cell of the
table looks for the id alone. That the old table is still there then is from the code. "Clear traffic" doesn't reset the ids.

#### 8 (INFO) A search that never ends — run
700 × `İ` is 700 characters typed and 1 400 in lower case. The panel accepts it, the host answers "at most 1000 characters".

### Checked and found sound

**Security**
- Markup in screen names, error messages, function and widget names, JSON paths and file names stays text: no element, no handler (probe).
- Bidi control characters in them don't turn the panel's own words around (probe, looked at in pictures).
- No `href`, `innerHTML` or `window.open` in the panel; source lines and files are opened by the host only.
- A PDF with a script and a link: requests only for `pdf.js`, `pdf.worker.js` and the worker's own blob; no link in the page (probe).
- A worker started from a blob in the panel's page: `fetch`, `importScripts` and `eval` are all refused by the policy (probe).
- `/pdf.js` and `/pdf.worker.js`: same host, origin, method and `no-store` checks as the rest, two fixed names (read).
- Font width tables of 2·10⁹ entries, sampled functions of 3.6·10⁹, forms that draw each other: the panel stays usable (probe).

**Omitted bodies**
- "Resend" waits for the body and sends it once; without it nothing is sent (probe).
- "Edit and resend" can't be sent while it waits; a body that is gone is named (run on the state, and read).
- An edit of a paused request whose body is missing never contains a `body` (run).
- Mock, copy, compare, save, open and generate send only ids to the host (read). What the host does with them is part 3.
- A body that changed is asked for again; answers for another request can't be shown for this one (read; `bodies-state` tests pass).

**Held WebSocket messages**
- A decision that comes too late names its own message, isn't used for the next one, is reported, and the next one is free to decide (probe with a stand-in; the proxy's check read).
- `resolving` is cleared by an update, a refusal, a snapshot, "Clear" and removal (read).

**Opened files**
- Live and opened lists keep their own selection and filters; closing a file drops its bodies and compare selection (read; `insight` tests pass).

**Nothing lost against 0.17.0**
- The recorded inventory was compared by name in all 36 states of 0.17.0: every control is still there. Six tooltips have a new wording. Its test passes (41 tests).

**Keyboard**
- Esc closes the resilience check and returns the focus to its button; a second check that ends at once shows its results and the reason (probe).

### Not checked
- VS Code's own webview and JCEF: all probes ran in desktop Chrome. Times and memory there may differ.
- Screen readers; only names, roles and focus were looked at. Contrast of the new text colours: only the change was read, no theme was measured.
- PDF fonts whose letters are built from nested subroutines, and damaged pictures: no file was made for them.
- Export while a `body:` search is still running, more than five open files, files near 100 MB.
- Real proxy, app or device together with the panel; `src/agent` and the hosts' other logic (part 3).

### Fixes of part 2 (2026-12-26)

The reviewer's probes were run again on the fixed panel in headless Chrome.

| # | What changed | Regression test (`packages/webview/test`) |
|---|---|---|
| 1 | Pages are painted in a second worker, never on the panel's thread, so the 10 s limit can end them. `src/pdfMeter.ts` estimates each paint call before it is made (area, blend modes, dashes, curves, clips, patterns, pictures) and ends a page over 5 s of work. Probe: longest block 9 to 17 ms (was 18 s to over 50 s). 431 PDF files found on the development machine are all drawn. | `pdf-meter`, `pdf` |
| 2 | At most 60 megapixels of canvases alive per page, 64 megapixels of tiles and pixels read back; comments aren't parsed. Probe: 300 nested groups grow memory by about 280 MB in all of Chrome, like an ordinary PDF (was over 5.5 GB). | `pdf-meter`, `pdf` |
| 3 | A key that is held down decides once, in the WebSocket, gRPC and HTTP editors. Probe: 1 decision in 0.8 s (was 21). | `components-v18` "a key that is held down…" |
| 4 | `proxy/src/runs.ts`, for the panel and for agents: a run is over only when it had gone quiet before a new one began; what may still go on, or is open, always stays. The toggle appears only when it leaves something out. | `runs`, `filter`; extension `agent/api.v0180` |
| 5 | After 10 s the panel says that the body didn't arrive, and the request can be sent again. | `bodies-state`, `bodies` |
| 6 | Long names wrap or are cut, with the full text in the tooltip. Measured at 340, 500, 900 and 1400 px: nothing too wide. | `components-v18`; browser measurement |
| 7 | Ids of app errors go on counting in one run of the host. A cell whose error is gone opens nothing and says so. | `components-v18`; extension `appErrors.host` |
| 8 | The text of `body:` is measured in lower case, as in the host. | `filter` |

**Known limits:** four of the hostile PDFs made for the test still grow Chrome's memory by 365 to 515 MB for a moment before they are refused. A
600 dpi scan of a whole page needs 580 to 780 MB while it is shown. The same app on a second device, started while the first is quiet, looks like a
restart until the first is heard again.

## Part 3: the hosts and the agent API

Independent review of the uncommitted 0.18.0 working tree on top of 121775f: `extension/src/agent/**`, `extension/src/ui/**`,
`extension.ts`, `proxyHost.ts`, `vm/**`, `debug/provider.ts`, `sidecar/src/**`, `intellij/src/main/**`. Contract: §26. Threat model as in
REVIEW-17. Probes ran against bundles of the real modules (agent API, app-error service, controller, provider) with a stand-in proxy
host; no IDE, device or real proxy. "Run" = reproduced by a probe, "read" = from the code only.

**Result: no high finding. One medium finding should be fixed before the release (1): an agent can confirm, and in some apps enumerate, a
hidden value through the number of app errors. The suspected launch bug is confirmed, in both directions (2).**

| # | Severity | Where | What it achieves | Proof | Smallest fix |
|---|---|---|---|---|---|
| 1 | MEDIUM | `errors/service.ts:217-220` (`key`, `same`), shown by `agent/appErrors.ts` `view` / `describe` and `agent/tools/traffic.ts:33` | **App errors are an equality test for a hidden value.** Errors are counted together by their raw text: a right guess makes `count: 2`, a wrong one a second error. | run | With redaction on, group errors for agents by what is shown of them, not by the raw text (details) |
| 2 | LOW (wrong message) | `debug/provider.ts:253-257` (`prepareLaunch`, the `catch`); `ui/launchProblem.ts:20-26` | **"This launch runs without interception" while it is intercepted.** The hook runs twice; when only one of the two runs fails, the app starts with our entry. | run | In the `catch`: put back `withoutInterception(config)` when the config is already ours; warn only about the last run |
| 3 | LOW | `agent/appErrors.ts:117-119` | **For about 300 ms an agent reads a sentence that is hidden afterwards**, because `quote` evidence comes only with the linking. | run | While an error isn't linked yet, show only what `dartOwn` leaves |
| 4 | LOW | `recordings/store.ts:141` | **A recording saved redacted keeps tokens in the screen name** that `get_request` and the HAR export hide. | run | `redactText(redactUrl(out.screen))`, as in `agent/context.ts` `screen()` |
| 5 | LOW | `proxy/src/rules.ts:668` (`ruleFromExchange`), reached from opened files | **"Mock this" on a request of a hostile HAR file mocks everything**: the file's address may contain `*`. | run | Refuse, or ask, when the recorded host or path contains `*` |
| 6 | INFO | `errors/link.ts`, `errors/service.ts` `linkOne` | **An error of one app is linked to another app's response** as `likely` when two sessions run. | run | Say so in §26.3; or prefer requests of the session's own `run` |
| 7 | INFO | `agent/views.ts:178` (`pauseDeadline`), `agent/har.ts:268` (`_state`) | An agent sees that a WebSocket holds a message (not the message). §26.12 says such a connection shows as `pending`. | run | `isAgentPaused(e)` for `pauseDeadline`, `agentState(e)` in agents' HAR |

### Details

#### 1 (MEDIUM) The number of app errors confirms a guess

`createAppErrorService` treats two errors as the same one when source, whole message and top frame agree. The agent API hides the message, but
`total`, `count`, `id`, `lastAt` and `get_status.appErrors` still say whether the raw texts were equal. This is the root of REVIEW-17 #1 and
#4 again: the value is hidden, the decision on the raw value isn't.

**Reproduced** (real error service and agent API, access `readWrite`, redaction on). The app fails once on the real answer, with the value in
its error. The agent mocks the same endpoint with a guess and lets the app call it.

| the app's error | right guess | wrong guess |
|---|---|---|
| `FormatException: Invalid radix-10 number …` + the value | `total` 1, `err-1` count 2, `appErrors` 1 | `total` 2, count 1 each, `appErrors` 2 |
| ``Invalid argument(s): `…` is not one of the supported values`` | the same | the same |
| `Exception: no account for card …` | the same | the same |

In the first two rows the value was hidden from the start. In the third the sentence was readable before the mock, which is an accepted limit;
it matters there when the agent looks only after a rule was used.

**Many guesses at once:** the error list holds 100. In the probe 40 errors with 40 dates followed one mocked answer, as an app would report them
that parses a list and reports each bad item: 40 errors listed, one of them with count 2, and its `lastAt` was that of guess 12, the right one.

**Limits:** the app has to put the value into an uncaught error, on the real answer and on the mocked one, from the same line. So it doesn't
work on any redacted field, only on those the app fails on.

**Fix:** once a rule has handled a request, build the agents' list from what they may see:
- show **all** errors in the strict form. Today `firstHandled > error.lastAt` is decided per error, and a right guess moves `lastAt`, so the old error
  changes its text; grouping by the shown text alone would still tell the two cases apart;
- merge errors with the same source, type, shown message and app line; add up `count`, take the first `at` and the last `lastAt`;
- count merged errors in `total` and `get_status`, and give them ids of their own: a gap in `err-<n>` says the same as the count.

A limit remains: which errors drop out of the list of 100 depends on the raw grouping. Test: the whole answers of `list_app_errors`, `get_request` and
`get_status` are equal for a right and a wrong guess of the same length, apart from times. I didn't try this fix.

#### 2 (LOW) The launch warning is wrong when one of the two passes fails

`prepareLaunch` changes the config in place. In the second pass the config already has the generated entry, our `--dart-define`s and the original
program's key. When that pass throws, the `catch` returns the config as it is and logs "launching unmodified".

**Reproduced** with the real `prepareLaunch` called twice on one config, as Dart-Code's launches do:

| what fails | program that starts | proxy define | the user reads |
|---|---|---|---|
| second `proxyHost.start()` | the generated entry | yes | "… runs without interception: listen EMFILE." |
| second read of the CA | the generated entry | yes | "… runs without interception: keychain locked." |
| `.dart_tool` became a link between the passes | the generated entry's path, now behind that link | yes | "… runs without interception: refusing to write …" |
| **first** `proxyHost.start()`, second pass fine | the generated entry | yes | "… runs without interception: listen EMFILE." |

The last row is the reverse case: the warning is shown at once and the second pass then intercepts. In the third row the entry that starts is one we
didn't write in this pass; whoever can change `.dart_tool` at that moment can change the app too, so I don't count it as more than the wrong text.
The session counts as intercepted in all four (`flutterInterceptOriginalProgram` is set). The sidecar prepares a launch once and isn't affected (read).

**Fix:** in the `catch`, when the config has `ORIGINAL_PROGRAM_KEY`, replace it by `withoutInterception(config)` (`rewrite.ts`, already used for
`restore`; delete the keys that are gone, as the `restore` branch does). Then rows 1–3 say the truth. For row 4 hold the warning back until the
launch is decided: show it from `onDidStartDebugSession` when that session isn't ours, or drop it when a `rewrite` event follows. The existing test
(`provider.failed.test.ts`) covers only the case where both passes fail.

#### 3 (LOW) A sentence is readable until it is linked

§26.12: "A message with `quote` evidence is always hidden whole". The evidence comes from the panel's links, made 300 ms after the error (again
after 2 s, or later when linking has to rest).

**Reproduced:** a 403 answer `{"message":"Customer Jane Roe, 12 Elm Road, is locked"}` (invented), the app throws `Exception(<that text>)`, no rule in use.
`list_app_errors` after 20 ms and 170 ms: the whole sentence. After 320 ms: `[message hidden: it quotes a response …]`. An agent that polls gets it
every time. Named secrets, tokens and `FormatException` texts are hidden from the start.

LOW: only a sentence the app wrote, and the same text is mostly in the response the agent may read. **Fix:** until an error has been looked at once
(a flag from the service, or `lastAt` less than about 2.5 s ago without links), use the strict form (`dartOwn`, else a "not linked yet" text).

#### 4 (LOW) Screen names in redacted recordings

`redactText` changes absolute addresses only; a route name is a path. **Reproduced** with `recordedExchange(e, true)`:

| screen | `get_request`, HAR | redacted recording |
|---|---|---|
| `/reset/<32-character token>` | `/reset/[redacted]` | **complete** |
| `/p;token=abc123` | `/p;token=[redacted]` | **complete** |
| `/a?token=zzz` | `/a?token=[redacted]` | **complete** (the proxy cuts at `?` before) |
| `/reset/<JWT>` | `/reset/[redacted]` | `/reset/[redacted]` |

Agents don't get a recording's screen names from their tools, but the file is what a user shares because it is "redacted". An opaque token in a path
isn't one of the accepted short codes. **Fix:** as in the table, before the cut at 200 characters.

#### 5 (LOW) One click on an opened file can mock everything

`*` is allowed in the host and path of a URL, and a rule's address is a pattern. **Reproduced** through the controller: a HAR entry `https://*/*` →
"Mock this" → an enabled, saved rule `GET https://*/**`, put first; it matches `https://bank.example.org/pay`. An entry with the path `/**` gives a rule
for the whole host. Every GET of the app then gets the file's answer, until the user notices. The user has to open the file and click, and the
odd address is visible. A live app could record such an address too, but not a stranger's. **Fix:** in `createRuleFromExchange` and `mutateField`,
refuse an address with `*` in host or path, or create the rule turned off with the editor open.

#### 6 (INFO) Two apps at once

**Reproduced:** two sessions; app A gets `{"name": null}`, app B reports `type 'Null' is not a subtype of type 'String'` at the line that reads `name`: B's error is linked
`likely` to A's request. The same app on two devices is the usual case. The linker has the error's session but no session on the requests. The resilience
check has the same limit (part 1, #12), and an error of the other app without a link counts against the test (read).

#### 7 (INFO) A held WebSocket shows through

`get_request` leaves out `pausedAt` but not `pauseDeadline`; the HAR has `_state: "paused-request"`. The held text is in neither. Harmless; it differs from the contract.

### Checked and in order

**Agents**
- `off`: every tool is refused, `list_app_errors` too; `readOnly`: write tools are refused. Checked before the schemas are loaded (run).
- Held WebSocket messages: not in `list_requests`, `get_request`, `get_frames`, `list_paused`, `wait_for_request` or the HAR; `resume_request` and `abort_request` refuse;
  `add_breakpoint` refuses `ws://` / `wss://` in any case and after blanks, and patterns such as `w*://` don't hold messages (run).
- Opened files, sending WebSocket messages and the check: no tool, and ids `open-…` are looked up only in the proxy's traffic (run / read).
- The `screen` filter works on the redacted name; `sinceRestart` gives a time and never the run id (read).
- The strict form: links are made again from the SDK's words, redacted addresses, and without bodies a rule answered; a cleared or evicted request
  doesn't bring the free text back, because the first handled request is remembered (read, and run for eviction with `quote`).
- Evidence has names and types, no values; keys above the last one are hidden unless common words (read).
- New HAR fields (`size`, `closeCode`, `injected`, `dropped`, `edited`, `comment`, `_screen`): no value that the other fields hide; `size` is left out where redaction
  changed a complete text; `redirectURL` now comes from the redacted headers (read; `_screen` run).
- Cost: 1,000 requests of 2–20 KB and 100 errors that keep coming: `list_app_errors` 33–46 ms, `get_request` 30 ms, ten at once 270 ms, longest block 9 ms (run).
- Split bundle: errors are told by name across the two bundles, the server is started after activation, a change to `off` while it loads stops it with the next step (read).

**Opened files** (run, through the real controller)
- Resume, abort, send a message, pick a model, open a violation: refused by name. Not in recordings or HAR exports, with and without ids; not in the check's list, which reads the proxy's traffic only (the last one read).
- "Edit and send" doesn't carry the file's id into live traffic. Closing a file: its requests answer `gone`.
- The file is read once with a size limit; pipes and folders are refused; its path isn't in messages, only its name (read).

**App errors in the hosts**
- Source lines: only real files inside the project. Links, `..`, encoded `..`, other packages and `file://` outside gave nothing (run). Opening a frame goes through
  `checkSourcePath` in both hosts; the frame is an index into the stored stack, never a path from the page (read).
- Output and events of unknown or ended sessions are ignored; 64 KB per call; no text or VM address in the logs (read). Off = the list is empty at once and agents get none (read).

**Messages from the panel and the plugin**
- Every new message: unknown keys refused, ids by pattern, numbers and lengths limited, rebuilt from checked fields (read, partly run).
- Body search: one per panel, 20 ms slices, ends with the panel; parts of opened files are sent with pauses and stop when the panel goes (read).
- The check ends with a session, a stopped proxy, Clear, a replay, interception or app errors turned off, and dispose; the rule is never in `getRules()` and a proxy that starts later
  doesn't have it (read).
- Plugin: output is limited to 64 KB per 100 ms and one batch at a time, order start → output → end is kept, one file chooser at a time, local files only (read).

### Not checked

- No real VS Code, Android Studio, Dart-Code, proxy, app or device. That Dart-Code's launches run the hook twice is taken from the code's own comments.
- The Kotlin code was only read, and not compiled; also whether `flutter run --machine` prints app errors in the form the plugin forwards.
- The packaged `mcp.js` / `extension.js` pair and the sidecar bundle weren't started; the test suites weren't run.
- An MCP client against the server; cancelled calls; the Copilot tools.
- The VM service feed beyond part 1 (reading only), LAN sessions, Flutter Web launches in finding 2.
- The suggested fixes weren't tried.

### Fixes of part 3 (2026-12-26)

| # | What changed | Regression test (`packages/extension/test/unit`) |
|---|---|---|
| 1 | Once a rule or a replay has handled a request, agents get errors from a list of their own, counted by what is shown (source, type, message, app line), with ids `error-<n>`; two full texts are never compared. The same after `resend_request` with an `edit`, or of anything but GET / HEAD: a server may store a guess. Probe: right and wrong guess give the same answer in every tool; 40 guesses are one error. | `agent/api.v0180` "counting errors together says nothing" |
| 2 | A pass that fails puts the original launch back; the warning waits until the session starts and is dropped when the other pass did intercept it. | `provider.failed`, `launchProblem` |
| 3 | Until an error's answers have been looked at (at most about 2 s), only the Dart SDK's own words of it are shown. | `agent/api.v0180` "a sentence is hidden until…" |
| 4 | The screen name of a redacted recording is redacted like an address. | `recordings.frames` |
| 5 | A `*` in a recorded address stands for that character: the rule gets a `/regex/` that takes the address literally. | `proxy/test/rules` |
| 6 | Written down in CONTRACTS §26.3. | – |
| 7 | `pauseDeadline` is left out and the HAR's `_state` is `pending`. | `agent/api.v0180`, `agent/har.v0180` |

**Not changed:** an app's own sentence that quotes no recorded response stays readable for agents until a rule is used; a short code in the
path of a screen name stays visible.
