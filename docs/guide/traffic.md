# Look at your traffic

How you read, filter, compare, copy and resend the requests in the **Traffic** tab.

**On this page**

- [At a glance](#at-a-glance)
- [Read the traffic list and request details](#read-the-traffic-list-and-request-details)
- [Find requests with filters and search](#find-requests-with-filters-and-search)
- [See where a request's time went](#see-where-a-requests-time-went)
- [Jump from a request to the code that sent it](#jump-from-a-request-to-the-code-that-sent-it)
- [Preview, open and save files](#preview-open-and-save-files)
- [Read a token (JWT)](#read-a-token-jwt)
- [Compare two requests](#compare-two-requests)
- [Copy a request as cURL, Dart or Dio](#copy-a-request-as-curl-dart-or-dio)
- [Resend a request, or edit it and resend](#resend-a-request-or-edit-it-and-resend)
- [Open a HAR file](#open-a-har-file)
- [Tell several running apps apart](#tell-several-running-apps-apart)
- [Open the traffic view in its own window](#open-the-traffic-view-in-its-own-window)
- [Get notified when requests fail](#get-notified-when-requests-fail)

## At a glance

**Live traffic list**
- Every request shows its method, status, host, path, time, size and state (paused, mocked, blocked, error).
- Filter by URL text, method, status class (2xx–5xx, errors) or paused only. The text box also takes filters:
  `m:POST`, `s:4xx`, `s:error`, `t:json`, `body:"token"`, `h:authorization`, `state:mocked`, `src:login_page.dart`,
  `grpc:unavailable` (prefix any of them with `-` to exclude).
- Keyboard navigation and a resizable detail pane.
- **Issues** counts requests your app could avoid: the same request sent again, and one request per item of a list
  (N+1), with the line of code that sends them ([details](errors.md#find-duplicate-requests-and-n1)).
- Each request shows the **screen** that was open when the app sent it, and a line marks where the app was restarted.
- **Several apps at once**: with two or more running, each has a button that shows only its requests
  ([details](#tell-several-running-apps-apart)).

**Where a request came from**
- The detail pane shows the line of your code that made the request (for example
  `CatalogApi.fetchAlbum  lib/api/catalog_api.dart:37`). **Open source** jumps there; expand it for the whole
  stack. Works with `package:http`, `HttpClient` and Dio (including interceptors).
- In profile builds Dio requests get no call site, and columns are missing (AOT stacks are shorter).
- Turn it off with `flutterIntercept.captureSource`.

**Request and response details**
- Headers and bodies. gzip/deflate/br are decoded and JSON shows as a collapsible tree.
- Previews for images and SVG, the parts of an uploaded form (text, images, files), and the pages of PDF files. **Open**
  shows an image or PDF in its viewer; **Save…** writes any body, or one part of an upload, to a file
  ([details](#preview-open-and-save-files)).
- **Decode** shows what a JWT says, and whether it had expired when it was sent
  ([details](#read-a-token-jwt)).
- **Compare** puts two requests side by side in VS Code's diff editor, secrets hidden
  ([details](#compare-two-requests)).
- **Open file…** shows a HAR file or a saved recording in the same view ([details](#open-a-har-file)).

**Copy and resend**
- **Copy as cURL**, **Copy as Dart (http)** or **Copy as Dio** from the detail pane or a row's right-click menu;
  **Copy as grpcurl** for gRPC calls.
- **Resend** a request unchanged, or **Edit and resend** it. The new request is listed with a link to the original.
  gRPC calls too ([details](grpc.md#resend-a-grpc-call-or-edit-it-and-resend)).

**Timing and windows**
- A **Waterfall** column shows where each request's time went: DNS, connect, TLS, sending, waiting for the server
  and downloading, plus time held at a breakpoint or added by a simulated network. The **Timing** tab has the numbers
  and says when a connection was reused.
- A notification tells you when a request fails while the panel is hidden (`flutterIntercept.notifications`).
- **Open in new window** moves the traffic view into a window of its own, for a second screen.

## Read the traffic list and request details

You'll inspect what your app sent and what the server answered.

1. Each row shows **Method**, **Status**, **Path** with its **State** (paused, mocked, blocked, error), **Host**,
   **Time**, **Size** and a **Waterfall**.
2. Click a row, or move with the arrow keys, **Home**, **End**, **Page Up** and **Page Down**. Press **Enter** to
   move focus into the details and **Esc** to close them.
3. Switch between the **Request** and **Response** tabs. Each shows **Headers** and **Body**.
4. Drag the splitter between the list and the details to resize them.
5. Warnings share one line above the list. Click **Show all** to read every one of them in full.

**You should see:** JSON as a collapsible tree, compressed bodies already decoded, and a preview for images.

**Tip:** right-click a row (or press **Shift+F10**) for the same actions as the detail pane. In a small pane the buttons
are shortened (**Mock** instead of **Mock this**); hover one to see what it does. **Clear traffic** (the bin icon) empties
the list; requests still in flight stay.

## Find requests with filters and search

You'll narrow a busy list down to the requests you care about.

1. Type in the **Filter** box: plain words match the URL, for example `todos`.
2. Add filters, separated by spaces:
   - `m:POST` (method), `s:404`, `s:4xx` or `s:error` (status);
   - `t:json` (also `html`, `image`, `text`, `xml`, `binary`, `grpc`, `other`);
   - `body:token` or `body:"a phrase"`, `h:authorization` or `h:name=value`;
   - `state:paused` (also `mocked`, `blocked`, `error`, `simulated`, `resent`), `src:login_page.dart`, `screen:/cart`,
     `app:shop` or `app:"Pixel 9"` (with several apps at once);
   - `contract:error` (also `warning`, `ok`, `unchecked`): the [model check](models.md#check-responses-against-your-models);
   - `kind:ws` (also `sse`, `http`, `tunnel`, `grpc`), `op:getUser` (GraphQL), `cors:problem` (also `ok`,
     `preflight`, `patched`), `captured:native`, `browser:internal` (or `app`);
   - `grpc:unavailable` (a gRPC status name or code `0`–`16`; also `error`, `pending`, `stream`).
3. Put `-` in front of any word or filter to exclude it, for example `-s:2xx`.
4. Or use the row next to it: **All methods**, the **2xx** to **5xx** and **err** toggles, and **paused only**.

**You should see:** the status line shows how many exchanges are listed and how many are shown.

**Tip:** after a restart of the app, **Since last restart** hides what came before. Hover the filter box for the syntax; an invalid filter is marked and explained there. **Clear filters**
(next to the toggles) resets everything.

## See where a request's time went

You'll find out whether a slow request waits on the network, the server or the download.

1. Make sure **Waterfall** is on in the panel toolbar.
2. Look at the **Waterfall** column: each bar sits where the request started and is split into phases. Hover it for
   the numbers.
3. Select a request and open the **Timing** tab.

**You should see:** rows for DNS, connect, TLS, sending, waiting (time to first byte) and downloading, plus time held
at a breakpoint or added by a simulated network, and the total. A reused connection is marked, with no DNS, connect
or TLS.

**Tip:** a long **waiting** phase is the server; long DNS, connect or TLS on every request means connections aren't
reused. Mocked requests only show the delay you set. HAR exports carry the same timings.

## Jump from a request to the code that sent it

You'll find the line of your code behind a request.

1. Select a request. Under the title, **Called from** shows the function and file, for example
   `CatalogApi.fetchAlbum  lib/api/catalog_api.dart:37`.
2. Click **Open source** to open that line in the editor.
3. Click **All frames** to see the whole stack; click any frame to open it. SDK and library frames are dimmed.

**You should see:** works for `package:http`, `HttpClient` and Dio, including interceptors.

**Tip:** filter by file with `src:catalog_api.dart`. In profile builds Dio requests have no call site. Turn
recording off with `flutterIntercept.captureSource`.

## Preview, open and save files

![An uploaded form: its JSON part, a preview of the attached photo and a PDF file, each with Open and Save](../../packages/extension/media/screenshots/previews-dark.png)

You'll look at the files your app uploads and downloads.

1. Select a request that uploads a form with a file, and open **Request**.
2. Each part is a row with its field name, file name, type and size. Text and images are shown right there.
3. Click **Open** next to an image or a PDF to see it in full, or **Save…** to keep it.
4. Select a response that is an image, an SVG or a PDF. An SVG has **Preview** and **Source**; a PDF shows a card with
   **Show pages**, **Open** and **Save…**.

**You should see:** the image in an editor tab, or the PDF in your PDF viewer. **Save…** asks for a place first and
suggests the file's own name.

**Tip:** **Save…** works for every body, also JSON and binary ones, and writes it decoded, as your app got it. If the
file would end up in git, you're asked first: it holds data from your traffic.

**Note:** an SVG that repeats its own parts very many times, or an image over 100 megapixels, isn't drawn, because it could
freeze the panel. The panel says so, and you can still read an SVG's source or save the file. The same goes for a PDF page
that is too complex. PDF pages don't show form fields, comments and some kinds of pictures and fonts; **Open** shows them all.

## Read a token (JWT)

![Decode under an Authorization header: the token expired 3 minutes before the request, with its header and claims](../../packages/extension/media/screenshots/jwt-dark.png)

You'll check what a token says without pasting it into a website.

1. Select a request with an `Authorization: Bearer …` header, or a response with a token in its JSON.
2. Click **Decode** next to the token.

**You should see:** the token's header and claims, and its times next to the request's, such as "expired 3 min before
this request".

**Tip:** the signature isn't checked, and the decoded text stays in the panel: it isn't saved, copied or given to agents.

## Compare two requests

You'll find out why one call worked and another didn't.

1. Right-click the first request and choose **Select for compare**.
2. Right-click the second one and choose **Compare with "GET /v1/me"**.
3. For a request you resent, click **Compare with original** in its details.

**You should see:** both requests side by side in the diff editor: URL, headers, status and bodies. Values that change
every time (dates, trace ids) are left out.

**Tip:** secrets are hidden. `[redacted, differs]` on both sides means the two values are not the same, for example a new
token.

## Copy a request as cURL, Dart or Dio

You'll reproduce a request outside the app.

1. Select a request and open **Copy as…** in the detail pane (or right-click the row).
2. Pick **Copy as cURL**, **Copy as Dart (http)** or **Copy as Dio**.

**You should see:** a short "Copied as …" notice; paste the snippet into a terminal, a test or a bug report.

**Tip:** the snippet contains real headers, including auth tokens. Check it before sharing. gRPC calls copy as
`grpcurl` instead: see [Copy a gRPC call as grpcurl](grpc.md#copy-a-grpc-call-as-grpcurl).

## Report a request

You'll give a colleague everything about a request that went wrong.

1. Select the request, open **Copy** and choose **Report…**.
2. Read the text. It has the method and URL, the status, the headers that matter, both bodies (cut after 4,000 characters),
   the app errors the answer caused, and a cURL command.
3. Click **Copy** and paste it into an issue or a chat, or click **Save…** for a Markdown file.

**You should see:** `[redacted]` in place of passwords, tokens and cookies that were recognised.

**Tip:** nobody can recognise every secret. Read the text before you send it. Connections that are passed on without
decryption have no report.

## Resend a request, or edit it and resend

You'll replay a request without touching the app.

1. Select a finished request, for example `POST https://jsonplaceholder.typicode.com/todos`.
2. Click **Resend** to send it again unchanged.
3. Or click **Edit and resend**, change the method, URL, headers or body, and click **Send**
   (**Ctrl/Cmd+Enter**).

**You should see:** a new row marked **resent**, selected once recorded, with a link back to the original.

**Tip:** resent requests go through the proxy like app traffic, so your rules and the network profile apply.
**Resend** is disabled for binary or truncated bodies; use **Edit and resend**. gRPC calls are resent from their
recorded messages: see [Resend a gRPC call, or edit it and resend](grpc.md#resend-a-grpc-call-or-edit-it-and-resend).

## Open a HAR file

You'll look at traffic from a browser, another tool or a teammate next to your own.

1. Click **Open file…** in the toolbar (or run **Flutter Intercept: Open HAR File…**) and pick a `.har` file. For a saved
   recording, click **Open** in the **Recordings** tab.
2. Filter it, read it, copy from it, generate a model or a fixture, or **Mock this**.
3. Compare one of its requests with a live one: **Select for compare**, go **Back to live**, then **Compare with…**.

**You should see:** a bar that says an opened file is shown. Live traffic goes on meanwhile.

**Tip:** a file can be up to 100 MB. Its requests never get into exports, recordings, issues or what agents see. HAR files often
hold passwords and tokens, so think before you share one.

## Tell several running apps apart

You'll run two apps, or one app on two devices, without mixing up their requests.

1. Start both with Flutter Intercept, for example on an emulator and on macOS.
2. The filter row shows a button for each app, with the number of its requests. Click one to see only that app.
3. Or type `app:shop` or `app:"Pixel 9"` in the filter box.

**You should see:** the app's name in the request details, on the lines that mark a restart, and at each app error.

![Two apps at once: a button for each, and the line where one was restarted](../../packages/extension/media/screenshots/two-apps-dark.png)

**Tip:** with one app nothing changes. Flutter Web and native clients don't say which app they are, so their requests have
no name.

## Open the traffic view in its own window

You'll move the traffic view to a second screen while the code stays in the main window.

1. In the panel's title bar, click **Open Traffic in New Window** (or run it from the Command Palette).
2. Drag the new window to another screen.

**You should see:** the same traffic, rules and recordings in a window of its own, with the request list and the
details side by side when it's wide enough.

**Tip:** **Open Traffic in Editor** opens it as an editor tab instead. Both copies stay in sync with the bottom
panel. Moving editors to a new window needs VS Code 1.85 or newer; older versions keep the tab.

## Get notified when requests fail

You'll hear about failing requests even when the traffic panel is closed.

1. Close or hide the panel and use the app.
2. When a request fails (a network error or a 5xx), a notification names it.
3. Click **Show** to open the panel at that request, or **Turn off** to stop the notifications.

**You should see:** at most one notification every 10 seconds; failures in between are grouped
("3 requests failed — latest: …").

**Tip:** set `flutterIntercept.notifications` to `all` to include 4xx responses, or `off`. A gRPC call that ends
with any status except `OK` or `CANCELLED` counts as failed. Failures you caused yourself (mocks, blocks, faults,
offline) are never reported.

[Back to the guide](README.md)
