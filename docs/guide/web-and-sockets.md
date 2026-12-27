# Flutter Web, WebSockets, SSE and GraphQL

How you work with a Flutter Web app in Chrome, CORS errors, WebSocket messages, event streams and GraphQL operations.

**On this page**

- [At a glance](#at-a-glance)
- [Flutter Web](#flutter-web)
- [Run a Flutter Web app in Chrome](#run-a-flutter-web-app-in-chrome)
- [Get past CORS errors while you develop](#get-past-cors-errors-while-you-develop)
- [Watch WebSocket messages and SSE events](#watch-websocket-messages-and-sse-events)
- [Send, pause and edit WebSocket messages](#send-pause-and-edit-websocket-messages)
- [Answer a WebSocket without its server](#answer-a-websocket-without-its-server)
- [Work with GraphQL operations](#work-with-graphql-operations)

## At a glance

**WebSockets, SSE and GraphQL**
- WebSocket connections and Server-Sent Events streams are recorded message by message, live, in a **Messages**
  tab. Block and fault rules work on sockets.
- **Send a message…** on an open WebSocket, or pause, change and drop its messages with a breakpoint
  ([details](#send-pause-and-edit-websocket-messages)).
- **WebSocket mock**: answer a socket without its server, with messages at the start, replies and repeated messages, written
  by hand or made from a recorded connection ([details](#answer-a-websocket-without-its-server)).
- GraphQL requests show their operation name; filter with `op:getUser` and match rules to one operation.

## Flutter Web

Run your web app on **Chrome** from VS Code as usual. The Chrome that `flutter run` starts uses Flutter
Intercept as its proxy and trusts only its CA (pinned by key); your everyday browser is not touched.

- Browser requests show CORS problems ("No Access-Control-Allow-Origin header…"). Mocks answer their own
  preflights. **Add CORS rule (dev only)** adds the CORS headers to a real API's responses while you develop.
  Your server still needs the right CORS setup for production.
- Chrome's own background requests are hidden; **Show browser traffic** shows them.
- gRPC-Web calls (`GrpcWebClientChannel`) are shown as gRPC calls with their decoded messages; see
  [See gRPC-Web calls from Flutter Web](grpc.md#see-grpc-web-calls-from-flutter-web).
- Everything you open in that debug Chrome window goes through the proxy and is recorded (like any site you
  browse there), so keep it to your app. Launches that use your own Chrome profile (`--user-data-dir`) are not
  intercepted.
- Not intercepted: the `web-server` device (you open the page in your own browser) and release builds.

## Run a Flutter Web app in Chrome

You'll intercept a web build the same way as a mobile one.

1. Pick **Chrome** as the device and press **F5**.
2. Flutter Intercept starts that Chrome with itself as the proxy, trusting only its own CA. Your everyday
   browser isn't touched.
3. Use the app in the Chrome window that opens.

**You should see:** the app's requests in the list. Chrome's own background requests are hidden; click
**Show browser traffic** in the toolbar (it shows how many are hidden) to see them, or filter with
`browser:internal`.

**Tip:** everything you open in that debug Chrome window is recorded, so keep it to your app. If the proxy stops,
the page keeps working without it. For the `web-server` device, click **Copy Chrome Command** in the notice to start
a separate Chrome (a throwaway profile) through Flutter Intercept. Launches with your own Chrome profile
(`--user-data-dir`) aren't intercepted. Turn web interception
off with `flutterIntercept.web.enabled`. More in [Flutter Web](#flutter-web).

## Get past CORS errors while you develop

You'll see why the browser blocks a request and unblock it for local development.

1. Run your web app in Chrome and trigger a call to an API without the right CORS headers.
2. The row gets a **CORS** badge. Select it: the **CORS** section says why a browser blocks it, for example a
   missing `Access-Control-Allow-Origin` header.
3. Click **Add CORS rule (dev only)**, check the origin and route it names, tick
   **Allow credentials (cookies)** only if you need them, and click **Add rule**.
4. Trigger the request again.

**You should see:** a "CORS rule added first: …" notice with **Undo**, the request going through, and the section
saying it was patched by Flutter Intercept.

**Tip:** this only helps during development: your server's CORS setup isn't fixed, and a production build is
still blocked. Find problems with `cors:problem`. Mocks answer their own preflights. In **Rules**, the action is
**CORS (dev only)** with an **Allow origin** field.

## Watch WebSocket messages and SSE events

You'll follow a live socket or event stream message by message.

1. Run an app that opens a WebSocket (`dart:io` `WebSocket` or a package on top of it) or reads a Server-Sent
   Events stream, for example `wss://echo.websocket.org`.
2. Its row has a **WS** or **SSE** badge, and the size column counts messages.
3. Select it and open **Messages (N)** (**Events (N)** for SSE). New messages appear while it shows **live**.
4. Filter with words (`-word` excludes) and, for WebSockets, **All**, **↑ Sent** or **↓ Received**.
5. Click a message to see it; switch **Pretty** / **Raw**, or copy it.

**You should see:** sent and received counts, and how the connection closed (for example "Closed by the server").

**Tip:** filter the list with `kind:ws` or `kind:sse`. Block and **Fault** rules work on sockets, so you can test
reconnects; resend doesn't. Each message keeps up to 64 KB; older ones are dropped on long connections.

## Send, pause and edit WebSocket messages

You'll test what your app does with a message the server rarely sends.

1. Select an open WebSocket (its row shows **WS**) and open **Messages**.
2. Click **Send a message…**, choose **↓ To the app** or **↑ To the server**, write it and send it.
3. To hold messages instead, right-click the row and choose **Break on this**. The rule's address starts with `wss://`. In
   **Rules** you can fill in **Only messages that contain**, for example `"type":"price"`.
4. When a message is held, change it and click **Resume with edit**, or use **Resume unchanged** or **Drop message**.

**You should see:** messages you sent, changed or dropped marked as such in the list.

![A held WebSocket message, edited before the server gets it](../../packages/extension/media/screenshots/websocket-edit-dark.png)

**Tip:** later messages in the same direction wait behind the held one, and the other direction goes on. If a message had
already gone on when you decided, the panel says so and nothing happens to the next one. Agents can send a message when you
allow it (`send_ws_message`), but never hold or change one.

## Answer a WebSocket without its server

You'll develop a live screen while the socket's server is down, or doesn't exist yet.

1. If you have a recorded connection, right-click it and choose **Mock this**. The rule already has the server's first messages
   and an answer for each message your app sent.
2. Otherwise open **Rules**, click **Add rule**, choose **WebSocket mock** and enter an address that starts with `ws://` or
   `wss://`, for example `wss://live.example.com/prices*`.
3. Under **When the connection opens, send**, write the first message, for example `{"type":"welcome"}`.
4. Under **When the app sends a message**, write what the message contains, for example `"type":"subscribe"`, and the answer. The
   first reply that fits is used. **How often** limits a reply, so that the next one takes over.
5. **More** repeats a message (prices every second), closes the connection after a time, or sets the subprotocol.
6. Save the rule and open the screen again: rules apply to new connections.

**You should see:** the connection marked **mocked**, with the messages of both sides under **Messages**. No server was asked.

![The WebSocket mock in the rule editor: a first message, replies and a repeated message](../../packages/extension/media/screenshots/websocket-mock-dark.png)

**Tip:** `{{$.id}}` in an answer is the `id` of the app's message, so request and answer belong together. Write `"id":{{$.id}}` for
a number and `"id":"{{$.id}}"` for a text. A recorded connection can contain tokens: look through the rule before you
**Share** it. A rule with a token in it isn't written to the shared file.

## Work with GraphQL operations

You'll tell GraphQL requests apart on a shared `/graphql` endpoint.

1. Run an app that sends GraphQL, for example `POST https://countries.trevorblades.com/graphql` with the
   operation `CountryByCode`.
2. Each row shows its operation, such as **GQL CountryByCode**.
3. Filter with `op:CountryByCode` (case-insensitive, matches the start of the name; separate several with
   commas).
4. Click **Mock this**, **Block this** or **Break on this** on one operation.

**You should see:** a rule that matches only that operation; its **op** badge in **Rules** shows the name.

**Tip:** for a rule on a GraphQL URL, the editor's **GraphQL operation** field suggests the operations seen so
far. Names are exact and case-sensitive; leave it empty for any operation.

[Back to the guide](README.md)
