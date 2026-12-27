# Use with AI agents

How AI coding agents connect to Flutter Intercept, which tools they get, and how you limit what they see and do.

**On this page**

- [What agents can do](#what-agents-can-do)
- [Connecting](#connecting)
- [Access, confirmations and secrets](#access-confirmations-and-secrets)
- [Teach your agent the workflow](#teach-your-agent-the-workflow)
- [Example prompts](#example-prompts)
- [Connect an AI agent](#connect-an-ai-agent)
- [Teach your agent the workflow and give it tasks](#teach-your-agent-the-workflow-and-give-it-tasks)
- [Control what agents can see and do](#control-what-agents-can-see-and-do)
- [Let agents check models and verify changes](#let-agents-check-models-and-verify-changes)
- [Let agents read sockets, GraphQL and CORS](#let-agents-read-sockets-graphql-and-cors)
- [Let agents record, replay and run scenarios](#let-agents-record-replay-and-run-scenarios)
- [Let agents export, time and take screenshots](#let-agents-export-time-and-take-screenshots)
- [Let agents work with gRPC calls](#let-agents-work-with-grpc-calls)
- [Let agents mock from a collection](#let-agents-mock-from-a-collection)

## What agents can do

AI coding agents can use Flutter Intercept the way you do. They can run the app, watch its requests, check what was
sent, and fake server responses to test error states. This works with GitHub Copilot (agent mode), Claude Code,
Cursor, Windsurf, and any client that speaks MCP (Model Context Protocol).

| What the agent can do | Tool |
| --- | --- |
| See whether the proxy and app sessions are running | `get_status` |
| List recent requests (filter by URL, method, status, state, `screen`, `sinceRestart`), or only duplicate and N+1 requests (`issue`) | `list_requests` |
| See the app's uncaught errors, with the line of code and the response that probably caused each | `list_app_errors` |
| Find out why no requests arrive | `why_no_traffic` |
| Read one request in full (headers, bodies, timing phases, script log, error), what differs from another one (`compareWith`), or a report about it for a colleague (`report`) | `get_request` |
| Wait until the app makes a matching request (with a timeout) | `wait_for_request` |
| See requests paused at a breakpoint | `list_paused` |
| List the rules in priority order | `list_rules` |
| Answer matching requests with a mock (status, headers, body, delay) | `add_mock` |
| Block matching requests | `add_block` |
| Pause matching requests or responses (gRPC: each message and the end of the call) | `add_breakpoint` |
| Remove a rule | `remove_rule` |
| Resume a paused request or gRPC message, optionally with edits, or abort it | `resume_request`, `abort_request` |
| Clear the recorded traffic | `clear_requests` |
| Save the traffic as a HAR file in `.dart_tool/flutter_intercept/exports/` | `export_har` |
| Launch the app through Dart-Code, stop it, or hot-restart it | `launch_app`, `stop_app`, `hot_restart` |
| Find the file and line that sent a request | `get_request_source` |
| See the structure of a large JSON body without reading it | `get_body_shape` |
| Slow down or cut off the network (everything, or one URL) | `simulate_network` |
| Send a recorded request or gRPC call again, optionally edited (same server only) | `resend_request` |
| Check responses against your Dart models | `check_contract` |
| Generate a Dart model or a fixture test from recorded traffic | `generate_model`, `generate_fixture_test` |
| Check traffic with pass/fail expectations (status, count, order, JSON paths, duration) | `assert_traffic` |
| Change fields in real JSON responses and gRPC response messages (null, remove, set) | `add_mutation` |
| Read WebSocket messages and SSE events | `get_frames` |
| Answer a WebSocket without its server, or send a message on an open one | `add_ws_mock`, `send_ws_message` |
| Give the app bad answers on purpose and see which ones end in an app error | `run_resilience_check`, `get_resilience_check` |
| Add CORS headers to a real API while developing (Flutter Web) | `add_cors_rule` |
| Save, list, replay or compare traffic recordings | `save_recording`, `list_recordings`, `replay_recording`, `diff_recordings` |
| Answer successive requests differently (fail twice, then succeed) | `add_sequence` |
| Make the next requests get 401 (or sign everyone out on a collection with sign-in on), and read the token refresh flows | `expire_token`, `get_auth_flows` |
| Send matching requests and gRPC calls to a local server (agents: local targets only) | `add_map_remote` |
| Change headers, status or body text of real requests and responses (gRPC: metadata and trailers) | `add_rewrite` |
| Write the traffic as an OpenAPI 3.1 file or a Postman collection | `export_openapi`, `export_postman` |
| Take a screenshot of the running app, with the requests just before it (asks you first) | `take_screenshot` |
| Answer a gRPC method with messages (JSON) and a status | `add_grpc_mock` |
| Read the app's gRPC methods and message types, with example JSON | `get_grpc_schema` |
| List linked collections, inspect endpoints and examples, import a collection or change settings (for you) | `list_collections`, `get_collection`, `get_collection_example`, `import_collection`, `set_collection` |
| Read, edit, generate or reset a collection's remembered data, and control sign-in or made-up values | `get_store`, `set_store` |
| Save, load or delete a named data snapshot for a collection | `store_snapshot` |
| Build a fake backend collection from this session or a saved recording | `mock_from_traffic` |
| Preview the diff to update an out-of-date collection example (never writes the file) | `update_collection_example` |

Over MCP there are also resources (`intercept://exchange/{id}`, `intercept://paused`, `intercept://rules`,
`intercept://contract/{id}`) and prompts (`debug-failing-request`, `test-error-states`, `verify-change`,
`build-api-layer-from-traffic`).

`get_request` can also return the request as a cURL, Dart http or Dio snippet (a gRPC call: `snippet: "grpcurl"`).
`add_mock`, `add_block` and
`add_breakpoint` take `times` and `ttlMs`, so rules an agent adds can clean themselves up.

gRPC calls are `kind: "grpc"` in `list_requests`, `wait_for_request` and `assert_traffic`; `get_request` and
`get_frames` return their messages decoded, and `assert_traffic` checks the result with `expect.grpcStatus` (gRPC
errors arrive with HTTP status 200). A breakpoint on a gRPC call pauses each message and the end of the call:
`list_paused` and `get_request` show `grpcPause` (the held message decoded and redacted, or the status and trailers),
and `resume_request` takes `grpc: {messageJson | message | drop}` for a message or `grpc: {status, trailers}` for the
end of the call. `add_mutation` changes fields in gRPC response messages, and the recording tools include gRPC calls.
`resend_request` sends a gRPC call again with its recorded messages, or with `grpc: {messagesJson | messages}`;
`add_rewrite` changes gRPC metadata and, with `response.setTrailers` / `removeTrailers`, the trailers; and
`add_map_remote` sends gRPC calls to a local server too. gRPC-Web calls from Flutter Web are gRPC calls with
`grpc.web` set (`"binary"` or `"text"`); the same tools work on them.
Informational lines from the proxy (a rule that didn't apply, a message too large to pause) are in `notes`; `error`
is only set for real failures.

In VS Code the tools are named `flutter_intercept_<tool>`; over MCP they use the names above.

## Connecting

- **GitHub Copilot (agent mode in VS Code):** nothing to set up. The tools are available as soon as the extension
  is installed.
- **Claude Code, Cursor, Windsurf and other MCP clients:**
  1. Run **Flutter Intercept: Connect AI Agent** and pick your client.
  2. The command copies the setup to the clipboard: the `claude mcp add …` command for Claude Code, an
     `mcp.json` snippet for Cursor, an `mcp_config.json` snippet for Windsurf, or the URL and header for other
     clients.
  3. Paste it into your client. The command never writes config files itself.
- **The MCP server** runs at `http://127.0.0.1:<port>/mcp` (default port 47823) and accepts only local
  connections that carry its secret token.

## Access, confirmations and secrets

- **Access level.** `flutterIntercept.agent.access` decides what agents may do:
  - `readWrite` (the default);
  - `readOnly`: agents can look, but changes are refused;
  - `off`: nothing is exposed.
- **Confirmations.** Every tool that changes something asks you to confirm in the client: adding or removing
  rules, resuming or aborting requests, resending requests and gRPC calls, clearing traffic, and launching, stopping
  or restarting the app.
- **Secret redaction.** With `flutterIntercept.agent.redactSecrets` on (the default), agents see `[redacted]`
  instead of:
  - authorization, cookie and token-like headers;
  - password, token, key and session fields in URLs, JSON, forms, XML and plain text, also in URLs inside headers and
    JSON values, and sign-in codes (`?code=…`);
  - the same fields in decoded gRPC messages, and credential metadata (`authorization`, cookies, custom `-bin`
    entries). Without the app's generated code, gRPC messages have field numbers instead of names, so they're
    redacted by value only (JWTs, long opaque tokens).

  Redaction only affects what agents read. Your app always receives the real values.
- **What agents never see:** Flutter Intercept's CA key, the iPhone LAN token, or the MCP token.
- **Agent rules are marked.** Rules an agent creates are named `[agent] …`. They get an **agent** badge in the
  rules list and on the requests they match.
- **The status line** shows whether an agent is connected and its last tool call, for example
  `Agent: connected · last: wait_for_request 3s ago`.

## Teach your agent the workflow

Run **Flutter Intercept: Add AI Agent Instructions** and pick `AGENTS.md`, `CLAUDE.md` and/or
`.github/copilot-instructions.md`. It adds a short section that tells agents:
- to verify changes against real traffic: launch the app, then `wait_for_request`, then `get_request`;
- to test error states with mocks;
- to clean up the rules they add.

The section sits between `<!-- flutter-intercept:start -->` and `<!-- flutter-intercept:end -->` markers.
Running the command again updates it in place, and the rest of the file is left alone.

## Example prompts

- "Run the app and check that the login request sends the email and password."
- "Make the products endpoint return 500 and check that the error UI shows up, then remove the mock."
- "Mock the feed endpoint with a 10-second delay and check the loading state."
- "Pause the next checkout request, change the quantity to 3, and resume it."
- "The backend is down: mock the app from our Postman collection and show the wrong-password error."
- "The backend is down: show an empty todo list."
- "Make a fake backend from what the app just did."

## Connect an AI agent

You'll let an AI coding agent see and drive your app's traffic.

1. **GitHub Copilot (agent mode in VS Code):** nothing to set up. Open Chat in agent mode; the
   Flutter Intercept tools are listed in its tools picker. You can name one in a prompt, for example
   `#interceptListRequests`.
2. **Claude Code, Cursor, Windsurf, Gemini CLI or another MCP client:** run **Flutter Intercept: Connect AI
   Agent** and pick the client. The setup is copied to the clipboard; paste it into the client (for Windsurf, into
   `mcp_config.json`).
3. For Claude Code you can click **Add to Claude Code now** instead of pasting.

**You should see:** the panel's status line show the agent as connected, and its last tool call.

**Tip:** the copied setup contains your access token. Treat it like a password: don't commit or share it.
Inside Cursor, the server is also registered automatically.

## Teach your agent the workflow and give it tasks

You'll tell the agent how to use Flutter Intercept, then ask it to test something.

1. Run **Flutter Intercept: Add AI Agent Instructions** and pick `AGENTS.md`, `CLAUDE.md` and/or
   `.github/copilot-instructions.md`.
2. Ask the agent, for example:
   - "Run the app and check that the `POST /todos` request sends a JSON body with a title."
   - "Make `GET /users/1` return 500 once, check the error UI, then remove the mock."
   - "Where in the code is the album request sent?"
   - "Put the app on Slow 3G and check the loading state."
3. Approve the agent's changes when its client asks.

**You should see:** rules the agent adds named `[agent] …` with an **agent** badge, and its requests in the list.

**Tip:** running the command again updates the section in place. Ask agents to use `times` or `ttlMs` so their
rules clean themselves up.

## Control what agents can see and do

You'll choose how much access agents get.

1. Open your **user** settings (workspace settings are ignored for these) and search for
   `flutterIntercept.agent`.
2. Set `flutterIntercept.agent.access` to `readWrite` (default), `readOnly` (look, don't change) or `off`.
3. Keep `flutterIntercept.agent.redactSecrets` on to show agents `[redacted]` instead of auth headers, cookies,
   tokens, passwords and keys.

**You should see:** with `readOnly`, change requests refused; with redaction on, secrets hidden in everything
agents read, including HAR exports and code snippets.

**Tip:** redaction only affects what agents read; your app always gets the real values. Agents never see the CA
key, the iPhone LAN token or the MCP token.

## Let agents check models and verify changes

You'll have an agent debug a parsing error, break fields, write models and tests, and check its own work.

1. [Connect your agent](#connect-an-ai-agent), then run **Flutter Intercept: Add AI Agent Instructions** again
   to pick up the new tools.
2. Ask, for example:
   - "The profile screen fails with `type 'Null' is not a subtype of type 'String'`. Which field and model?"
     (`check_contract`)
   - "Make `email` null in the next `/users/*` response and check the app shows a fallback." (`add_mutation`)
   - "Generate a model for `GET /users/{id}` and a fixture test for it." (`generate_model`,
     `generate_fixture_test`)
   - "After my change, check that the app requests `/users/3` with a 200 and a string `$.email`."
     (`assert_traffic`)
3. MCP clients that support prompts also get ready-made ones: `debug-failing-request`, `test-error-states`,
   `verify-change` and `build-api-layer-from-traffic`. In Claude Code they're slash commands, such as
   `/mcp__flutter-intercept__verify-change`.

**You should see:** a pass/fail answer from `assert_traffic`, and generated files that the agent writes into your
project itself (the tools only return them).

**Tip:** agents match URLs with globs only (`*/users/*`), never regexes.

## Let agents read sockets, GraphQL and CORS

You'll have an agent work with WebSockets, event streams, GraphQL operations and CORS errors.

1. [Connect your agent](#connect-an-ai-agent), then run **Flutter Intercept: Add AI Agent Instructions** again
   to pick up the new tools.
2. Ask, for example:
   - "Open the chat screen and check the WebSocket messages the app sends after login." (`get_frames`)
   - "List the GraphQL `CountryByCode` requests and mock that operation with an error." (`list_requests`,
     `add_mock` with a GraphQL operation)
   - "The web build fails with a CORS error on the API. Unblock it for local development." (`add_cors_rule`)
   - "Are any requests escaping the proxy?" (`get_status` reports background-isolate and native-client warnings)
3. Approve the changes when the client asks.

**You should see:** messages and events with secrets redacted, and rules scoped to one GraphQL operation.

**Tip:** agents don't see Chrome's own background requests unless they ask for them. A CORS rule an agent adds
allows only local pages and no credentials, unless it names an origin or asks for credentials.

## Let agents record, replay and run scenarios

You'll have an agent set up test scenarios and compare traffic for you.

1. [Connect your agent](#connect-an-ai-agent), then run **Flutter Intercept: Add AI Agent Instructions** again
   to pick up the new tools.
2. Ask, for example:
   - "Save a recording, then after my change save another and tell me what changed." (`save_recording`,
     `diff_recordings`)
   - "Replay the 'checkout' recording with everything else failing like offline." (`replay_recording`)
   - "Fail `GET /todos/*` twice with 500, then let it through, and check the retry." (`add_sequence`)
   - "Expire the token once and check the app refreshes it only once." (`expire_token`, `get_auth_flows`)
   - "Send `/api/*` to my local server on port 8080." (`add_map_remote`)
   - "Add `x-feature-beta: on` to requests to `/api/*`." (`add_rewrite`)
3. Approve the changes when the client asks.

**You should see:** the agent's rules named `[agent] …` in **Rules**, and a "Replaying …" bar while it replays.

**Tip:** agents save recordings redacted unless they ask otherwise, may only map to local servers, and can't set
request headers that carry credentials. Ask them to stop replaying and remove their rules when done.

## Let agents export, time and take screenshots

You'll have an agent document your API, chase slow requests and look at the screen.

1. [Connect your agent](#connect-an-ai-agent), then run **Flutter Intercept: Add AI Agent Instructions** again
   to pick up the new tools.
2. Ask, for example:
   - "Write an OpenAPI file for the requests the app made." (`export_openapi`)
   - "Give me a Postman collection of the checkout flow." (`export_postman`)
   - "Which requests took longer than a second, and where did the time go?" (`list_requests` with
     `slowerThanMs`, `get_request` timings)
   - "Open the profile screen and show me what it looks like." (`take_screenshot`)
3. Approve each screenshot when the client asks.

**You should see:** export files under `.dart_tool/flutter_intercept/exports/`, and screenshots under
`.dart_tool/flutter_intercept/screenshots/` with the requests made just before each one.

**Tip:** screenshots can show personal data on screen; turn them off with `flutterIntercept.agent.screenshots`.
Exports follow `flutterIntercept.agent.redactSecrets`.

## Let agents work with gRPC calls

You'll have an agent read, mock, pause, change, reroute, resend, record and check your app's gRPC calls.

1. [Connect your agent](#connect-an-ai-agent), then run **Flutter Intercept: Add AI Agent Instructions** again
   to pick up the new tools.
2. Ask, for example:
   - "Which gRPC calls does the cart screen make, and what did `AddItem` return?" (`list_requests` with
     `kind: "grpc"`, `get_request`)
   - "Make `CartService/AddItem` fail with UNAVAILABLE once and check the app retries." (`add_grpc_mock` with
     `times: 1`)
   - "Mock `ListOrders` with three orders, 500 ms apart." (`get_grpc_schema`, then `add_grpc_mock` with `gapMs`)
   - "Check that checkout ends with gRPC status OK." (`assert_traffic` with `expect.grpcStatus`)
   - "Pause the next `AddItem` response and set the quantity to 3." (`add_breakpoint` with `times: 1`, `list_paused`,
     `resume_request` with `grpc.messageJson`)
   - "End the next `ListOrders` stream with `UNAVAILABLE` after its messages." (`resume_request` with
     `grpc.status` at the end of the call)
   - "Make `price` null in every `GetProduct` response." (`add_mutation`)
   - "Record checkout, including its gRPC calls, and replay it offline." (`save_recording`, `replay_recording`)
   - "Resend the last `AddItem` call with quantity 5 and tell me what the server answers." (`resend_request` with
     `grpc.messagesJson`, then `get_request`)
   - "Send `x-feature-flags: new-cart` with every `CartService` call and drop the `x-debug-info` trailer."
     (`add_rewrite` with `request.setHeaders` and `response.removeTrailers`)
   - "Point `CartService` at my local server on port 9090." (`add_map_remote` to `http://localhost:9090`)
   - "Give me a grpcurl command for the last `AddItem` call." (`get_request` with `snippet: "grpcurl"`)
   - "Which gRPC-Web calls does the web build make, and which failed?" (`list_requests` with `kind: "grpc"`, items
     with `grpc.web`)
3. Approve the changes when the client asks.

**You should see:** `[agent] …` gRPC rules in **Rules**, and decoded messages in the agent's answers with secrets
redacted.

**Tip:** agents build messages from `get_grpc_schema`'s example JSON, so they need your generated `*.pb.dart` code (or
`.proto` files) for JSON messages; without it they pass base64 and see raw field numbers, redacted by value only. A
held message reaches the agent decoded and redacted, never as bytes. When it resumes with `messageJson`, values it
only saw as `[redacted]` keep their original value, and JSON that doesn't fit the schema is refused while the call
stays paused. `add_block`, `add_sequence` and `simulate_network` apply to gRPC calls too. Calls over TLS that aren't
decrypted can't be mocked, paused or changed.

`resend_request` takes gRPC calls the app sent that reached the server unchanged (no rule matched them, not from a
physical iPhone), to the same server only: with no `grpc` it resends the recorded messages, `grpc.messagesJson` is
encoded with the request type (values seen as `[redacted]` keep the original), and `grpc.messages` takes base64. It
is refused when a recorded request message was cut (64 KB) and no replacements are given. `add_rewrite` refuses gRPC
protocol metadata (`grpc-status`, `grpc-timeout`, `content-type` …) and needs base64 for `-bin` values; its
`replaceBody` and `response.status` don't apply to gRPC (use `add_mutation` or a breakpoint). Agents can't add
scripts, and `add_map_remote` only maps to local servers.

gRPC-Web calls (`grpc.web`) take the same tools as other gRPC calls, and the HTTP-level ones. The grpcurl snippet is built from the
redacted view and never has `-insecure`. `get_status` shows `grpc.simulatorTrust` (the simulators that trust the CA,
and whether every TLS gRPC call is decrypted); no agent tool can add or remove that trust or change the setting.

## Let agents mock from a collection

You'll have an agent run your app against a collection, shape its remembered data, test sign-in or build a fake backend
from recorded traffic.

1. [Connect your agent](#connect-an-ai-agent), then run **Flutter Intercept: Add AI Agent Instructions** again to
   pick up the collection tools.
2. Ask, for example:
   - "The backend is down: mock the app from `api/shop.postman_collection.json` and launch it." (`import_collection`,
     `set_collection` with `variable` for `baseUrl`, `launch_app`)
   - "The backend is down: show an empty todo list." (`set_store` with `items: []`, `hot_restart`)
   - "Put 50 todos in the mock, save that as a snapshot named `long-list`, and check scrolling." (`set_store` with
     `generate`, `store_snapshot` with `save`)
   - "Make a fake backend from what the app just did." (`mock_from_traffic`)
   - "Show the wrong-password error on the login screen." (`set_collection` with `request` and `example`, then
     `hot_restart`)
   - "Turn sign-in on for the shop collection, expire everyone's token, and check that the app refreshes it."
     (`set_store` with `auth: {enabled: true}`, `expire_token`, `get_auth_flows`)
   - "Which requests did the app send that the collection doesn't have, and are any examples out of date?"
     (`list_collections`, `update_collection_example`)
   - "Undo what you changed in the collection and reset its data." (`set_collection` with `reset`, `set_store` with
     `reset: "data"`)
3. Approve the changes when the client asks.

**You should see:** each request the agent waits for names the collection, example or remembered-data change that
answered it; `get_store` reads remembered records with secrets redacted; and `.vscode/flutter-intercept.json` stays
untouched apart from links and variables you approve.

**Tip:** an agent's settings changes are for you only, like yours in the panel. Agents can't approve a collection, and
agents never edit the team's collection file directly: `update_collection_example` only previews the diff so you can
apply it with **Update example** in the Collections tab.

[Back to the guide](README.md)
