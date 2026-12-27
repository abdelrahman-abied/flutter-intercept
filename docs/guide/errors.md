# Find what breaks your app

How you find the response behind an app error, try bad answers and bad networks on purpose, and spot requests your app sends for nothing.

**On this page**

- [At a glance](#at-a-glance)
- [Find the response that broke the app](#find-the-response-that-broke-the-app)
- [Check how the app takes bad answers](#check-how-the-app-takes-bad-answers)
- [Simulate a slow, flaky or offline network](#simulate-a-slow-flaky-or-offline-network)
- [Slow down or break a single endpoint](#slow-down-or-break-a-single-endpoint)
- [Find duplicate requests and N+1](#find-duplicate-requests-and-n1)

## At a glance

**App errors: which response broke the app?**
- **App errors** lists the errors your app didn't catch, each with the request that caused it and the reason, for example
  "`name` is null in this response, the app expects String" ([details](#find-the-response-that-broke-the-app)).
- **Resilience check** gives the app bad answers on purpose and shows which ones it can't take
  ([details](#check-how-the-app-takes-bad-answers)).
- Errors are read from the debug console and the Dart VM service, and kept in memory only. Turn it off with
  `flutterIntercept.appErrors`.

**Bad networks**
- The toolbar's network picker slows down or cuts off the app you're debugging (not your Mac): **Offline**,
  **Slow 3G**, **Fast 3G**, **Flaky (20% fail)** or **Custom** latency, bandwidth and failure rate. The status line
  shows it while it's on.
- **Throttle** and **Fault** rules do the same for one endpoint. Faults: connection reset, timeout (the request
  is held until your app gives up), response cut off half-way, and failed lookup (the connection closes without a
  response).

## Find the response that broke the app

You'll go from a red screen to the answer that caused it.

1. Use the app until something fails, for example with `type 'Null' is not a subtype of type 'String'`.
2. Click **App errors** in the filter row (it only appears when there are any).
3. Each error shows its message, how often it came, the line of your code, and the request it points to with the reason.
4. Click the line to open it, or **Show request** to see the answer. The request itself says **Likely caused an app error**.
5. Press **Mock this** to change the answer, fix your model, and try again.

**You should see:** for example "`name` is null in this response, the app expects String; same function `UserApi.me`".

![App errors: each error with the line of code and the request that caused it, and why](../../packages/extension/media/screenshots/app-errors-dark.png)

**Tip:** "possibly related" means the evidence is weak, and an error without a request has nothing to do with your traffic as
far as we can tell. Errors your app catches itself aren't listed. **Hide** the ones you know. When you debug, the IDE may stop
the app at the error first: it's listed once you press **Continue**.

## Check how the app takes bad answers

You'll find out which screens can't handle an error before your users do.

1. Use the app, so that its requests are in the list. Then click **Resilience check** (the shield).
2. Choose the endpoints and the bad answers: **500 error**, **401 unauthorized**, **Timeout**, **Offline**, **Empty answer** or
   **Null fields**.
3. Click **Start** and go on using the app. Each test runs the next time the app asks for that endpoint. For requests the app
   sends when it starts, turn on **Restart the app between tests** (debug mode).
4. Open a cell of the result to see the request or the app error.

**You should see:** a table that says for each endpoint and bad answer whether the app was ok or ended in an error.
**Copy report** copies it as Markdown, with routes but no values.

![Resilience check: endpoints and bad answers in a table, three of them ended in an app error](../../packages/extension/media/screenshots/resilience-check-dark.png)

**Tip:** when you debug, the IDE may stop the app at an error. The check then waits until you press **Continue**.

A bar says that the app is getting bad answers on purpose, and **Stop** ends it at once. Only GET requests with a JSON
answer are offered, and nothing that reaches your server is changed. The check never touches your rules. If two apps run, you
choose which one gets the bad answers. An agent can run the check too; the bar then says so, and **Stop** works the same.

## Simulate a slow, flaky or offline network

You'll check how your app behaves on a bad connection.

1. In the panel toolbar, open **Network**.
2. Pick **Offline**, **Slow 3G**, **Fast 3G** or **Flaky (20% fail)**.
3. Or pick **Custom…**, fill in **Latency (ms)**, **Download (kbps)**, **Upload (kbps)** and **Fail (%)**, and click
   **Apply**.

**You should see:** the picker highlighted, `Network: …` in the status line, and affected rows marked **sim**.

**Tip:** only the app you're debugging is affected, not your Mac. Uploads, WebSocket messages and SSE events are
slowed too, and so are gRPC calls ([details](grpc.md#fail-slow-down-or-block-grpc-calls)). Mocks and blocks still answer as
set. Pick **No throttling** to switch it off; it's easy to forget.

## Slow down or break a single endpoint

You'll make one endpoint slow or failing while the rest of the app stays normal.

1. In **Rules**, click **Add rule** and set the URL, for example `https://jsonplaceholder.typicode.com/posts*`.
2. For a slow endpoint, pick **Throttle** and set **Latency (ms)**, **Download (kbps)**, **Upload (kbps)** or **Fail (%)**.
3. For a failure, pick **Fault** and one of: **Connection reset**, **Timeout (never answered)**,
   **Truncated response** or **DNS failure (host lookup)**.
4. Click **Add rule** and trigger the request.

**You should see:** the row marked **simulated**, with what was applied in the detail pane.

**Tip:** **Timeout** holds the request until your app gives up, so it tests your client timeout. In a
**Throttle** rule, **Download** paces answers and **Upload** paces request bodies; both apply to WebSocket messages and SSE events too.

## Find duplicate requests and N+1

![Issues: 12 stock requests sent one per product, and settings loaded three times, each with its line of code](../../packages/extension/media/screenshots/issues-dark.png)

You'll find requests your app sends for nothing.

1. Use the app for a while, then look at **Issues** in the filter row (it only appears when there are any).
2. Click it. Each line says what happened: the same request sent again (**Duplicate**), or one request per item of a list
   (**N+1**), how many, and what the extra ones cost.
3. Click the file name to jump to the code that sends them, or **Show requests** to list only those.
4. **Hide** an issue that is on purpose. Hidden ones can be shown again.

**You should see:** for example "12 requests in 605 ms · 1.31 s extra, from `StockApi.byProduct`".

**Tip:** a common cause of duplicates is a request started in `build()`, or two widgets that load the same data. Retries
after an error, paging and search while typing are not reported, and a parameter that only gets past a cache (`?_=…`)
doesn't make requests different. With redaction on, agents don't get issues about requests a rule answered or changed.

[Back to the guide](README.md)
