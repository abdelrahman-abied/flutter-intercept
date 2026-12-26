# Review 19: v0.19.0 — WebSocket mock, several apps, the check for agents, gRPC-Web, collections, app errors in CI

**Status: fixed, see "Fixes".** Two independent reviews of the uncommitted 0.19.0 working tree on `main`, on top of d550013:
part 1 the proxy, part 2 the extension, the sidecar, the IntelliJ plugin, the CLI and the panel. No high finding.

Threat model as in REVIEW-1 to REVIEW-18. New in 0.19.0: agents write mocks whose answers copy parts of the app's messages, start the check, and
read its result; gRPC-Web calls are held and changed; the entry tells the proxy its process; a shared rules file can hold WebSocket mocks.

"Run" means proved with a script against the real sources (loopback servers, made-up tokens), "read" means found by reading. "Older" means already in 0.18.0.

## Part 1: proxy

| # | Severity | Where | What it achieves | Proof |
|---|---|---|---|---|
| 1.1 | medium | `grpc-web.ts` `Base64Stream`, `grpc.ts` `GrpcMessageTransform` | A server's `-text` answer in tiny base64 pieces keeps about 110 times the memory that the held budget counts | run |
| 1.2 | medium (older) | `ws-flow.ts` `decideWs` | One WebSocket opened to the proxy's own port loops and takes about 16,000 connections | run |
| 1.3 | low | `ws-flow.ts` `foreignPage` | In a native session a foreign web page gets a mock's messages, if the rule's pattern matches the proxy's own address | run |
| 1.4 | low (older) | `ws-flow.ts` `decideWs`, replay | In a web session a foreign page gets a recorded WebSocket's messages | run |
| 1.5 | low | `grpc-web-relay.ts` `holdRequest` | An HTTP/2 `GET` with a body goes to an HTTP/1.1 server without framing (request smuggling) | run |
| 1.6 | info | `trace.ts` `TraceJoin.heard` | Forged runs push the real ones out of the 500 remembered apps | run |
| 1.7 | bug | `grpc-web-relay.ts` | A held answer outlives its page when the server answered before it had read a large request | run |

## Part 2: extension, sidecar, plugin, CLI, panel

| # | Severity | Where | What it achieves | Proof |
|---|---|---|---|---|
| 2.1 | medium | `agent/tools/ws.ts` `templateProblem`, `agent/redact.ts` | One `add_ws_mock` copies a redacted secret into a frame that agents read in clear text | run |
| 2.2 | medium | `agent/tools/ws.ts` `containsProblem` | Numbers inside an object under a secret-named key are recovered digit by digit, short texts there confirmed | run |
| 2.3 | medium | `faults/runner.ts`, `agent/checkView.ts` | The timing of the resilience check says whether a guess matches a recorded response | run (runner), read (agent side) |
| 2.4 | low (older) | `rules/policy.ts` `actionSecret` | A `mutate` rule (and, found by the lead, a gRPC mock) with a real token passes the shared file's check | run |
| 2.5 | low | `ui/apps.ts` `deviceLabel` | An iPhone's own name, often its owner's, can reach agents and the panel | run |
| 2.6 | info | `rules/policy.ts` | Kinds of secret a shared WebSocket mock still lets through (`otp`, numbers) | run |
| 2.7 | info | `ui/apps.ts` | The same process number on two devices: a restart of one app restarts both | run |
| 2.8 | info | `agent/redact.ts` `redactLogLineText` | `failed for password <value>` stays in the CI summary | run |
| 2.9 | info | `cli/src/appErrors.ts` | A line of the CI log can begin with text from the app after spaces | read |

## Fixes

Every fix has a test that fails without it.

| # | Fix |
|---|---|
| 1.1 | Small pieces are copied into 16 KB blocks (`byte-list.ts`), in the hooked transform, the passive readers and the held request. The reviewer's script: +1 MB instead of +449 MB |
| 1.2 | An upgrade that leads back to the proxy is answered 502 (its own address, after Map Remote, inside a tunnel). A host name that turns out to be this machine is noticed after one round |
| 1.3, 1.4 | The Origin check covers mocks and recordings, and in every session the connections that name the proxy's own port |
| 1.5 | An HTTP/2 body without a length goes to an HTTP/1.1 server chunked, with or without a rule (`request-body.ts`). The older cause was wider: over TLS also `DELETE`, `OPTIONS` and similar |
| 1.6 | Runs that never sent a request are forgotten first |
| 1.7 | A held call's request is read ahead (5 MB, counted), so the page's leaving is seen. Open: an unfinished answer to a request with more than 5 MB unread stays held until the timeout |
| 2.1, 2.2 | Rules of agents are marked for the proxy (`Rule.byAgent`). Their URL pattern and `contains` are compared with, and their `{{$…}}` filled from, the redacted text that agents see (`setAgentView`). This also closed guesses through URL patterns. Bare JSON strings in frames are redacted |
| 2.3 | A check started by an agent gives every test the same time, whatever an error is linked to |
| 2.4, 2.6 | `mutate`, gRPC mocks and the CORS origin are checked; the policy also uses the redaction's list of names; numbers of four digits and more count under such a name |
| 2.5 | An iOS device is never shown by its own name unless it is a simulator |
| 2.7 | A check or restart for an app id that two running apps share is refused; a running check ends when the second app starts |
| 2.8, 2.9 | The password in such a line is hidden; every line of the CI log about an error begins with a word of ours |

The new code of 2.1 and 2.2 was read by the author of the WebSocket mock. Closed from that: a message filter on an agent's breakpoint never matches (no tool
offers one), and a message over 1 MB isn't turned into text first.

Known and left: an agent can read a check that the user started, whose timing still varies (the agent can't start or repeat it); an agent's mock that the user
edits stays an agent's; an agent's Map Remote whose pattern holds `[redacted]` in its fixed part maps by the origin only.

## After the review

The guard of 1.2 knew the proxy's own connections by their local port only. Linux gives one local port to connections that go to
different places, so an app's WebSocket to the proxy could be taken for a loop and refused with 502 (found by CI: 40 connections
opened at once). It now compares both ends of the connection. Test: `ws-mock.test.ts`, "the same local port as one of ours".
