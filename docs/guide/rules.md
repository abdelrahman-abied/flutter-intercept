# Change what your app sends and receives

How you pause, mock, block, reroute and rewrite requests with rules, and how you share rules with your team.

**On this page**

- [At a glance](#at-a-glance)
- [Pause and edit a request or response](#pause-and-edit-a-request-or-response)
- [Mock a response](#mock-a-response)
- [Block a request](#block-a-request)
- [Organize your rules](#organize-your-rules)
- [Make a rule remove itself](#make-a-rule-remove-itself)
- [Answer successive requests differently](#answer-successive-requests-differently)
- [Test token refresh with Expire token](#test-token-refresh-with-expire-token)
- [Send requests to another server](#send-requests-to-another-server)
- [Change headers, status or body text](#change-headers-status-or-body-text)
- [Change requests and responses with a script](#change-requests-and-responses-with-a-script)
- [Keep a mock body in a file](#keep-a-mock-body-in-a-file)
- [Share rules with your team](#share-rules-with-your-team)
- [Approve rules that came from the repo](#approve-rules-that-came-from-the-repo)

## At a glance

**Rules**
- Each rule matches on method plus URL. The URL is a glob such as `https://api.example.com/users/*` or a
  `/regex/`. Regexes that could take very long on a long URL (nested repeats like `(.+)+`, backreferences) are
  refused and the rule shows as invalid; AI agents can only use globs.
- Rules run top to bottom and the first enabled match wins. The list shows which rules are shadowed by an
  earlier one.
- Reorder, enable/disable, delete with undo. Personal rules are saved per workspace; shared rules live in
  `.vscode/flutter-intercept.json`.
- A rule can apply to **only the first N requests** or **expire** after a time; it removes itself afterwards.

**Breakpoints**
- Pause a request before it reaches the server, or a response before your app receives it.
- Edit the method, URL, headers and body (request) or the status, headers and body (response), then
  **Resume with edits**, **Resume unchanged** or **Abort**.
- JSON bodies are validated as you type.
- A countdown shows when an untouched breakpoint auto-resumes (after 5 minutes).
- On gRPC calls each message pauses on its own, and so does the end of the call
  ([details](grpc.md#pause-and-edit-grpc-messages)).

**Mock and block**
- Answer requests with a mock (status, headers, body, optional delay) or block them (connection reset or an
  error status). Neither contacts the server.
- **Mock this**, **Block this** and **Break on this** turn any recorded exchange into a rule in one click. The
  new rule goes to the top, and a mock opens in the editor so you can change its body.

**Team rules and scenarios**
- **Share** moves a rule into `.vscode/flutter-intercept.json`, committed with your project, so the whole team
  gets it. Shared rules run before personal ones. Rules from the repo that could redirect or alter your traffic
  wait until you approve them.
- Mock bodies can live in a file (**From a file in the workspace**) that you edit like any other.
- **Sequence** rules answer successive requests differently, for example "500 twice, then the real server".
- **Expire token…** gives the next request(s) a 401. The **Auth** tab shows each 401 → refresh → retry timeline
  and warns about refresh stampedes.

**Reroute, rewrite and script**
- **Map remote** sends matching requests to another server (staging, a local backend) while the app keeps its
  URLs. **Rewrite** changes headers, status or body text of real requests and responses.
- **Script (JS)** rules run your own JavaScript on matching traffic: change a request before it leaves, change a
  response before the app gets it, or answer locally. Scripts run isolated, with a time limit, and log to the request.

## Pause and edit a request or response

![Paused response with an editable JSON body and Resume/Abort actions](../../packages/extension/media/screenshots/paused-response-dark.png)

You'll stop a request before it reaches the server (or a response before the app gets it) and change it.

1. Select a request, for example `GET https://jsonplaceholder.typicode.com/users/1`, and click
   **Break on this**. This pauses its *responses*.
2. Trigger the request again in your app.
3. The row shows as paused, the toolbar shows **1 paused**, and the details say so with a countdown.
4. Edit the status, headers or body (for a paused request: method, URL, headers and body). JSON is checked as
   you type; **Format** tidies it and **Go to error** finds a mistake.
5. Click **Resume with edits**, **Resume unchanged** or **Abort**.

**You should see:** your app receive the edited response. **Abort** gives it a network error.

**Tip:** to pause requests instead, open the rule in **Rules** and pick **Pause request** or **Both**. An
untouched breakpoint resumes by itself after 5 minutes, but your app's own timeout may fire first; the exchange
is then marked as given up.

## Mock a response

![“Mock this” creates a rule from the response and opens it for editing](../../packages/extension/media/screenshots/mock-this-dark.png)

You'll make your app receive a response you wrote, without calling the server.

1. Select a request, for example `GET .../todos/1`, and click **Mock this**.
2. The **Rules** tab opens with the new mock in the editor, pre-filled with the real response.
3. Change **Status**, **Delay (ms)**, **Headers** or **Body**, for example `"completed": true`, then **Save**.
4. Trigger the request again in your app.

**You should see:** the row marked as mocked, with a link to the rule that answered it. The server isn't
contacted.

**Tip:** to start from scratch, open **Rules** → **Add rule** → **Mock response**. A `500` with an empty body
and a 3000 ms delay is a quick way to test error and loading states.

## Block a request

You'll make a request fail, to check how your app handles errors.

1. Select a request and click **Block this**. The rule answers with status `403` and goes to the top of
   **Rules**.
2. To simulate a network error instead, edit the rule and pick **Connection reset (app sees a network error)**,
   or keep **Respond with status** with another code.
3. Trigger the request again.

**You should see:** the row marked as blocked, and your app's error handling run.

**Tip:** untick the rule's checkbox to let requests through again without deleting it.

## Organize your rules

![Rules tab: ordered rules with enable toggles and match counts](../../packages/extension/media/screenshots/rules-dark.png)

You'll control which rule applies when several match.

1. Open the **Rules** tab. Rules run top to bottom, and the **first enabled rule that matches wins**.
2. Click **Add rule**. Fill in **Method** (empty = any) and **URL**: a glob such as
   `https://jsonplaceholder.typicode.com/users/*`, or a `/regex/` such as `/\/users\/\d+$/`.
3. The editor shows how many listed exchanges the rule matches. Pick an **Action** and click **Add rule**.
4. Reorder by dragging, with **Move up** / **Move down**, or with **Alt+↑** / **Alt+↓**.
5. Use the checkbox to enable or disable a rule, **Edit** to change it, and **Delete** to remove it.

**You should see:** each rule's match count, and a warning when an earlier rule takes some of its matches.

**Tip:** a delete can be undone with **Undo** in the notice that appears. Personal rules are saved per workspace;
to give a rule to your team, [share it](#share-rules-with-your-team).

## Make a rule remove itself

You'll add a temporary mock that can't linger after a test.

1. Open a rule in the editor (or **Add rule**) and find **Lifetime**.
2. Set **Only first N requests**, for example `1` to fail just the next call and test a retry.
3. Or set **Expires in** with **seconds**, **minutes** or **hours**.
4. **Save**.

**You should see:** a badge on the rule with what's left. The rule is removed once it is spent or expired.

**Tip:** rules added by AI agents can do the same (`times`, `ttlMs`), so their mocks clean themselves up too.

## Answer successive requests differently

You'll make the first calls fail and later ones succeed, to test retries and recovery.

1. **Add rule**, set the URL (for example `https://jsonplaceholder.typicode.com/todos/*`) and pick **Sequence**.
2. Under **Steps**, set step 1 to **Mock response** with status `500` and `×` `2` requests.
3. **+ Add step**, then pick **Real server** (or **Block**, **Fault**, **Throttle** and more).
4. Under **After the last step**, pick **Keep answering with the last step**, **Go to the real server** or
   **Start again from step 1**.
5. Check the **Requests get:** preview, then **Add rule**.

**You should see:** the first two requests get 500 and the third reaches the server.

**Tip:** the count restarts whenever you change the rule. A sequence can't contain breakpoints and has at most 50
steps.

## Test token refresh with Expire token

You'll fake an expired access token and watch how your app refreshes it.

1. Select an authenticated request in **Traffic** and click **Expire token…**.
2. Check **Requests to** (a glob; widen it, for example `https://api.example.com/*`, to expire every call) and
   **How many**, then click **Expire token**.
3. Use the app so it calls the API again.
4. Open the **Auth** tab.

**You should see:** a timeline per expiry: **Unauthorized**, **Refresh**, **Retry**, with timings. Click a step to
jump to it in **Traffic**.

**Tip:** a **stampede** warning means several refresh calls went out for one expiry, usually one per failed request.
Share a single in-flight refresh (one `Future`, or Dio's `QueuedInterceptor`). The **Auth** tab counts flows that
need attention.

## Send requests to another server

You'll point the app at staging or a local backend without changing its URLs.

1. **Add rule**, set the URL (for example `https://api.example.com/*`) and pick **Map remote**.
2. In **Forward to**, enter an origin (`http://localhost:8080`) or a URL prefix
   (`https://staging.example.com/api`). The rest of the path and the query are kept.
3. Tick **Keep the original Host header** only if the target needs it, then **Add rule**.

**You should see:** the requests answered by the target, with a "Mapped to …" note, while the app still shows the
original URL. The target's certificate is checked as usual.

**Tip:** requests keep their headers, tokens included, so map only to servers you trust; the editor warns for
non-local targets. The target is an `http(s)://` origin or URL prefix without a `?query`, `#fragment` or
`user:password@`. AI agents can only map to local servers (`localhost`, `127.0.0.1`, `::1`). gRPC calls can be
mapped too: see [Send gRPC calls to another server](grpc.md#send-grpc-calls-to-another-server).

## Change headers, status or body text

You'll tweak real requests or responses without mocking them.

1. **Add rule**, set the URL and pick **Rewrite**.
2. Under **Request**: **Set headers**, **Remove headers** (comma separated) or **Replace in body**.
3. Under **Response**: a new **Status**, headers to set or remove, and body replacements.
4. **+ Add replacement** for more; tick **all** to replace every occurrence. Then **Add rule**.

**You should see:** the real server's answer with your changes, for example a feature-flag header added.

**Tip:** body replacements are plain text, not regexes (up to 20); binary bodies are left alone. On gRPC calls a
rewrite changes the metadata and trailers: see [Change gRPC metadata and trailers](grpc.md#change-grpc-metadata-and-trailers).

## Change requests and responses with a script

You'll write a few lines of JavaScript that change traffic in ways a rule can't.

1. **Add rule**, set the URL (for example `https://jsonplaceholder.typicode.com/todos/*`) and pick **Script (JS)**.
2. Click **Start from the template**, or write your own:

   ```js
   function onRequest(request, context) {
     request.headers['x-debug'] = '1';
     return request;
   }

   function onResponse(response, request, context) {
     const body = JSON.parse(response.body);
     body.title = body.title.toUpperCase();
     context.log('changed', request.url);
     return { ...response, body: JSON.stringify(body) };
   }
   ```

3. Click **Add rule** and use the app.

**You should see:** the changed traffic, and the script's log lines in the request's **Script log**.

**Tip:** `onRequest` can also return `{ response: { status, headers, body } }` to answer without contacting the
server. Hooks must finish quickly (200 ms) and can't use timers, the network, files or `require`. If a script
throws, the app gets a 502 and the log shows why. To share a script, pick **Edit script in a file**: shared
scripts wait for your approval, like other rules that change traffic. AI agents can't add, change or read scripts.
For gRPC calls, scripts define `onGrpcMessage` and `onGrpcStatus` instead: see
[Change gRPC calls with a script](grpc.md#change-grpc-calls-with-a-script).

## Keep a mock body in a file

You'll edit a large mock body in a normal editor tab and share it through git.

1. Open a mock rule (or **Add rule** → **Mock response**). Under **Body**, pick **From a file in the workspace**.
2. Keep the suggested path under `.vscode/flutter-intercept/mocks/`, or type another workspace-relative path.
3. Click **Create file…** to write the current body there, then **Create file**. Or **Open file** if it exists.
4. **Save** the rule and edit the file like any other.

**You should see:** the mock answer with the file's content. Changes apply as soon as you save the file.

**Tip:** a body copied from real traffic can hold live tokens. The editor warns when the body looks like it contains
one, and a file with something that looks like a real credential isn't written. A missing file skips the rule
and shows a problem.

## Share rules with your team

You'll commit a rule with the project so everyone who pulls it gets the same mock.

1. In **Rules**, click **Share** on a personal rule.
2. Read the confirmation: the rule moves into `.vscode/flutter-intercept.json`, which is committed with your code.
   Click **Share**.
3. Commit `.vscode/flutter-intercept.json` (and any mock body files it uses).

**You should see:** the rule marked **shared**, above your personal rules. "N shared rules from
`.vscode/flutter-intercept.json` run first" heads the list.

**Tip:** shared rules are read-only in the panel: **View** instead of **Edit**, and their enable box and delete are
disabled. Change them in the file, or click **Unshare** to make one personal again. A rule holding something that looks like a real
token, password or key isn't shared; replace it with a placeholder such as `test-token`.

## Approve rules that came from the repo

You'll decide which shared rules may change where your app's requests go.

1. Pull a project whose `.vscode/flutter-intercept.json` has rules that could redirect or alter your traffic.
2. A line above the list says that rules wait for your approval, which one is first and why. **Show all** or **Details**
   lists each one with the reason.
3. Click **Review file** to read `.vscode/flutter-intercept.json`.
4. Click **Approve…**. VS Code lists the held rules again; click **Approve** only if you trust who wrote them.

**You should see:** the line go away and the approved rules run.

**Tip:** rules are held back when they send requests to another server (Map Remote to a non-local host), change
request headers or bodies, answer with a redirect, HTML or JavaScript, set cookies or CORS headers, or change the
page's Content-Security-Policy. Approval is per rule and per machine: if someone changes the rule later, it's held
again. Rules you share yourself count as approved.

[Back to the guide](README.md)
