# Review 20: v0.20.0 — reports, more redaction, "why is there no traffic?", paths on every system, sample traffic

**Status: fixed, see "Fixes"; what stays open is at the end.** Two independent reviews of the uncommitted 0.20.0 working tree on `main`, on top of 85c15d4:
part 1 reports, agents, faults and the sample; part 2 paths, the CLI's commands, the doctor, SSE, the controller and the panel. No high finding.

Threat model as in REVIEW-1 to REVIEW-19. New in 0.20.0: a person sends a report to somebody else; an agent gets the same report; answers marked "Found" send
people somewhere, so a wrong one is a defect; the same checks of paths now run on Windows.

"Run" means proved with a script against the real sources (made-up secrets, loopback only), "read" means found by reading. "Older" means already in 0.19.0.

## Part 1: reports, agents, faults, the sample

| # | Severity | Where | What it achieves | Proof |
|---|---|---|---|---|
| 1.1 | medium | `agent/redact.ts` `scanJson` | A 1 MB response ends the process (out of memory), a 540 KB one blocks it for 13 s | run |
| 1.2 | medium | `agent/redact.ts` `redactPairs` | Quadratic time: a 1 MB JSON string blocks for 31 s | run |
| 1.3 | medium | `agent/shared.ts` `restoreRedactedJson` | An agent reads a hidden value when it is a list | run |
| 1.4 | low | `agent/shared.ts` `restoreRedactedQuery` | An agent reads the hidden GraphQL variables of a GET | run |
| 1.5 | low | `report/clean.ts` `SPOKEN_PAIR` | "login failed with password …" stays in a report, depending on the number of words before it | run |
| 1.6 | low | `report/report.ts` `curl` | Pasted into zsh, the `#` line of the cURL block is executed; the app chooses the header names in it | run |
| 1.7 | low (older) | `agent/redact.ts` `redactBodyText` | `Authorization: Bearer <short>` in a text body: only `Bearer` is hidden | run |
| 1.8 | low (older) | `agent/redact.ts` | Validation answers that repeat the password reach agents (express-validator, Spring, FastAPI) | run |
| 1.9 | bug | `agent/redact.ts` | Harmless values are hidden: `{"name":"Passenger","value":3}` | run |
| 1.10 | low | `agent/redact.ts` `unquote` | 5 MB of bad escapes take 5 s | run |
| 1.11 | info (older) | `agent/tools/store.ts` `redactRecord` | GraphQL variables in store records are shown | run |
| 1.12 | info (older) | `agent/tools/collections.ts` `getCollection` | `filter` is compared with the raw URL, so `total` confirms a guess | read |

Found sound: the Markdown of a report can't be broken out of; no way to place a guess before a report is made from the redacted request; `wrong-types` with keys such as
`__proto__`; the texts of app errors (apart from 1.5); the sample file; nothing that 0.19.0 hid comes through.

## Part 2: paths, CLI, doctor, SSE, controller, panel

| # | Severity | Where | What it achieves | Proof |
|---|---|---|---|---|
| 2.1 | medium | `debug/noTraffic.ts` `proxySaw`, `vm/profile.ts` | A plain-http request whose URL was changed at a breakpoint is "going to the server directly", as Found | run |
| 2.2 | medium | `vm/core.ts` `httpRequests` | A native client that is routed through the proxy "doesn't go through Flutter Intercept", as Found | run |
| 2.3 | bug (older) | proxy, `preprocessRequest` | `http://user:password@host/` gets 400 from the proxy and isn't recorded: the app breaks only while it is intercepted | run |
| 2.4 | low | `doctor/explain.ts` | "has not sent a request" as Found, although the app's list was off or emptied for a while | run |
| 2.5 | low | `debug/noTraffic.ts` `act` | A button in one panel acts on the app of the answers that another panel got later | run |
| 2.6 | bug | `debug/noTraffic.ts` `act` | A double click on "Stop and start again" starts the app twice | run |
| 2.7 | low (older) | `recordings/gitignore.ts` | A folder named `..something` counts as outside of the repository, so an unredacted recording is written there without the refusal | run |
| 2.8 | info | `webview/state/help.ts` | After a cancelled save, an unrelated error is shown as the report's problem | run |
| 2.9 | info | `doctor/text.ts` | A path right after `<` or `*`, and a serial in small letters, are not cut | run |

Found sound: every check of a path that was replaced, compared with 0.19.0, also with Windows rules (case, drives, UNC, `..name`); the quoting of `.bat` commands; the two
checks of the doctor run only when somebody asks; SSE streams that end, break or pass 64 MB; reports that arrive late or for another request.

## Fixes

- **2.1** The proxy remembers the method and URL the app sent (`asAppSent`); the live warning and the doctor match by those. They are not on the exchange, which is shown, exported and given to agents.
- **2.2** Requests of a routed client count as through, failed or waiting. A client that rejects our certificate has an answer of its own.
- **2.3** The name and password are taken out of the address before it is read; Dart sends them as `Authorization` too.
- **2.4** The answer speaks of the list: "The app's own list of HTTP requests, turned on 41 seconds ago, is empty."
- **2.5** Each panel has its own answers. **2.6** A session that is being started again isn't started a second time.
- **2.7** `insidePath`, also in the four other places with the old test. **2.8** The host answers a cancelled save too. **2.9** Both are cut.
- Also: a sample whose file was still being read when an app started stays closed.
- **1.1, 1.2, 1.10** One set of names by reference, at most 100 names (above that all `variables` are hidden), and one look for the end of a value. Every hostile text that was tried takes at most 2.3 s for 5 MB.
- **1.3, 1.4** What a neighbour hid is only put back where it stays hidden, also in lists; `variables` only beside the original `query`.
- **1.5** The search goes on at the next word. **1.6** The notes stand outside of the command. **1.7** Whole header lines. **1.8** `path`, `loc` and the four value keys.
- **1.9** Whole words. **1.11** The same code as elsewhere. **1.12** `filter` sees what is shown.

## Left open

- Agents still see: a secret in a list of name and value without keys (`["password","x"]`), under `pw`, `code_verifier`, `fieldName` / `fieldValue`, in CSV, in nested XML, in `curl -u user:pass`. The guide and the report's
  dialog say that only what is recognised is hidden.
- Broken texts such as `"password":Cookie: password  x`: in about 0.2 % of made-up log lines a word is visible that 0.19.0 hid. No realistic case was found.
- `resolveEndpoint` (`agent/tools/collections.ts`) accepts an endpoint's key with the real secret in it, so a right guess is confirmed. Refusing it would also refuse a key that a user hands to an agent.
