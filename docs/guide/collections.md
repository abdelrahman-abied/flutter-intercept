# Work without a test server

How your app gets its answers from a Postman, OpenAPI, Swagger, Insomnia or Bruno file, from remembered data, or from a recorded session.

**On this page**

- [At a glance](#at-a-glance)
- [Mock your app from a Postman collection or OpenAPI file](#mock-your-app-from-a-postman-collection-or-openapi-file)
- [Make your mock remember what the app sends](#make-your-mock-remember-what-the-app-sends)
- [Save and share a data scenario](#save-and-share-a-data-scenario)
- [Make a fake backend from a session](#make-a-fake-backend-from-a-session)
- [Keep a collection up to date](#keep-a-collection-up-to-date)
- [Test sign-in and token refresh without a server](#test-sign-in-and-token-refresh-without-a-server)
- [Answer differently by request body](#answer-differently-by-request-body)
- [Use Swagger 2.0, Insomnia or Bruno files](#use-swagger-20-insomnia-or-bruno-files)

## At a glance

**Mock from a collection: no test server needed**
- Point Flutter Intercept at your team's Postman collection (v2.0 / v2.1), OpenAPI 3 or Swagger 2.0 document (JSON or
  YAML), Insomnia export (v4 JSON / v5 YAML) or Bruno collection (`bruno.json` or `opencollection.yml`): every request in it is answered from its
  saved examples, while the app keeps calling its real URLs. OpenAPI and Swagger operations without an example get a
  body generated from the schema.
- Pick which example answers (an error case, for instance), or let examples with different saved request bodies match
  automatically (for example **Wrong password**). Postman `{{$random…}}` placeholders fill in made-up values at answer
  time (**New every time**, **Same every run** or **Fixed**). What you change stays on your computer until you choose
  **Save for the team**; the link itself lives in `.vscode/flutter-intercept.json`.
- A request with no example answers 501 with **Mock it with a rule**; the Collections tab lists the requests your app
  sent that the collection doesn't have.
- Answers that would redirect, set cookies or serve HTML are sent without those parts until you approve the
  collection once. Your own rules always run first.

**Collections that remember**
- REST resources in a collection (`GET`/`POST /todos`, `GET`/`PUT`/`PATCH`/`DELETE /todos/:id`, including nested
  resources) are found automatically and remember what your app sends in memory. `POST` adds a record, `GET` lists and
  reads the current data, `PUT` / `PATCH` change it and `DELETE` removes it; examples decide the status, headers,
  fields and list wrapper, and ids keep their type. A chosen example still wins.
- Switch an expanded collection row from **Requests** to **Data** to inspect, filter, edit, add or delete records,
  click **Reset data**, or save and load named snapshots in `.vscode/flutter-intercept/snapshots/` (secrets blanked)
  to share a scenario with the team.

**Fake backend from traffic & out-of-date collections**
- One click (**Make a fake backend from this session** in **Collections**, or **Make a fake backend** on any
  recording) turns real traffic into a working, remembering collection: credentials are always removed and personal
  data is replaced by default (review the file before committing).
- While running against the real server, linked collections (even ones turned off for you) flag **Out of date**
  examples when the server adds, removes or changes fields or returns a new status, with **Update example** (diff
  preview before saving), **Add as a new example** and **Ignore**.

**Sign-in simulation**
- Collections with a login request gain an optional **Sign-in** switch in **Data** (off by default). Any login is
  accepted (no password is ever read, stored or kept) and returns fresh expiring tokens (JWT-shaped when your example
  uses a JWT). Protected requests answer `401` without a valid token, refresh and logout work, and **Sign everyone
  out** expires access tokens while keeping refresh tokens so you can test token refresh.

## Mock your app from a Postman collection or OpenAPI file

![Collections tab: a Postman collection with its requests, the example that answers each, and what it lacks](../../packages/extension/media/screenshots/collections-dark.png)

You'll run your app with no test server: its requests are answered from your team's Postman collection.

1. Open the **Collections** tab and click **Mock from a collection…** (or run **Flutter Intercept: Mock from a
   Collection…**). Pick the collection file. A file outside the project is copied in; choose **Copy without
   credentials** unless you need its auth settings.
2. If the collection uses `{{baseUrl}}`, click **Set baseUrl…** and pick your API's address from the list (it offers
   the hosts your app already called).
3. Run your app with interception. Requests to that API are now answered from the saved examples.
4. Open the collection's row: pick another example for a request (for example **Wrong password** for the login) and
   hot restart to see your error screen.

**You should see:** the requests marked **mocked**, each request detail naming the collection, and "N mocked" in the
collection's row. A request with no saved example answers 501 and offers **Mock it with a rule**.

**Tip:** picking an example, turning a request off or switching **Not in the collection** to **Fail** is for you only
("N changes for you"); **Save for the team** writes it to `.vscode/flutter-intercept.json`, **Reset** puts the team's
settings back. If a line says some answers are limited, click **Review & approve**: until then, answers that would
redirect, set cookies or serve HTML are sent without those parts. OpenAPI documents work the same way; operations
without an example answer a body generated from the schema (marked **generated**).

## Make your mock remember what the app sends

![Data in the Collections tab: what the app created, the remembered resources, sign-in and made-up values](../../packages/extension/media/screenshots/remembered-data-dark.png)

You'll create, edit and delete items in your app and see the collection remember them, with no backend running.

1. Link a collection that has list and item routes (for example `GET /todos`, `POST /todos`, `GET /todos/:id`,
   `PATCH /todos/:id`, `DELETE /todos/:id`), as in
   [Mock your app from a Postman collection or OpenAPI file](#mock-your-app-from-a-postman-collection-or-openapi-file).
2. Expand the collection in the **Collections** tab. A line shows what it remembers, for example
   `Remembers what the app sends: todos 2`.
3. Run your app and create, edit or delete an item. Switch the expanded row from **Requests** to **Data** and click a
   resource name (such as `todos`) to see the live table.
4. Click **Edit**, **Delete** or **Add** to change records as JSON, or switch to **JSON** view. Click **Reset data** to
   put everything back to the starting examples.

**You should see:** `POST` adds a record with an id matching your example's type (integer, UUID or string), the next
`GET` includes it, and each request detail reads `Answered by collection "…" · created todos 3`.

**Tip:** picking a specific example under **Requests** (such as a `404` or `500`) still wins over remembered data until
you click **Reset**. `PATCH` takes a JSON object or a JSON Patch (`application/json-patch+json`). Under **Data**, you can untick **remembers** for one resource or fix its **id field** (for you
only until **Save for the team**). Remembered data lives in memory and resets when the proxy stops.

## Save and share a data scenario

You'll save the collection's current remembered data as a named snapshot file your whole team can reuse.

1. Put the collection's remembered data into the state you want, by using the app or by editing records under **Data**
   (for example an empty cart or a full checkout).
2. In the collection's expanded row, open **Snapshots ▾** and click **Save…**.
3. Type a short name (lower-case letters, digits or `-`, such as `checkout`) and press Enter.
4. Later, open **Snapshots ▾ → Load › checkout** to jump back to that data, or **Delete › checkout…** to remove the
   file.

**You should see:** a new file at `.vscode/flutter-intercept/snapshots/<collection>/checkout.json`, ready to commit
with your project. Secret-looking fields and token-like values are blanked automatically.

**Tip:** to make a collection start from a saved snapshot instead of its examples, ask an agent (`set_store` with
`startsFrom`) or set `"snapshot": "checkout"` under `"stores"` in `.vscode/flutter-intercept.json`; clicking **Start
from the examples** switches back for you. In CI, pass `--collection-snapshot checkout`.

## Make a fake backend from a session

You'll turn a single run against the real server into a working fake backend you can use offline.

1. Run your app against the real server and walk through the screens you want to work on.
2. Open the **Collections** tab and click **Make a fake backend from this session** (if you already have collections,
   open **More → Make a fake backend from this session**, or run **Flutter Intercept: Make a Fake Backend from This
   Session…**).
3. Tick the servers to include (your app's JSON APIs are preselected; third-party services are unticked), name the
   collection, and choose **Replace e-mails, phone numbers and addresses** (recommended) or **Keep them as recorded**.
4. Choose **Fall back to the real server** or **Offline: fail what wasn't recorded**.

**You should see:** a new collection file under `.vscode/flutter-intercept/collections/` opens for review, it is linked
in `.vscode/flutter-intercept.json`, and a line reports how many requests it answers and which resources it remembers
(for example `api.example.com (recorded) answers 23 requests · remembers users, orders`).

**Tip:** credentials, auth headers, cookies and signed URL tokens are always removed and personal data is replaced by
default, but other fields in example bodies are real data from the server. Review the file before committing it. You
can build one from any saved recording too (**Recordings → Make a fake backend**).

## Keep a collection up to date

![Out of date: the real server's answer has a new field, a changed type and a field that is gone](../../packages/extension/media/screenshots/out-of-date-dark.png)

You'll spot when the real server's answers no longer match your collection's examples and update the file safely.

1. Run your app against the real server with your collection linked (this works even when the collection is turned
   **Off (for me)**).
2. After the server answers a route differently several times (added, removed, retyped or newly nullable fields, or a
   status the endpoint has no example for), open the **Collections** tab.
3. Click the **Out of date: …** line on the collection (or the **out of date** badge on an endpoint under **Requests**)
   to see which fields changed.
4. Click **Update example** to open a side-by-side diff of the team's file and confirm (or open **▾ → Add as a new
   example** to keep the old one; for a new status, **Add as a new example** is the main button). Click **Ignore** to
   hide a difference until the server changes again.

**You should see:** only that example updated in the collection file (for Postman and OpenAPI JSON), with credentials
removed from the server's values and the rest of the file untouched.

**Tip:** OpenAPI YAML files and generated examples aren't edited automatically: **Update example** offers **Copy the
updated example** so you can paste it yourself. Turn these checks off with `flutterIntercept.collectionDrift`.

## Test sign-in and token refresh without a server

You'll make login issue fresh expiring tokens, block unauthenticated requests with `401`, and test your app's refresh
flow offline.

1. Link a collection that includes a login request (for example `POST /auth/login`; refresh and logout routes such as
   `POST /auth/refresh` and `POST /auth/logout` are picked up automatically).
2. Expand the collection, switch to **Data**, and turn on **Sign-in: off — any login is accepted when on**.
3. Optionally change **tokens last … s** (60–86 400 seconds) and choose whether **those the collection marks** or
   **all** requests require a token.
4. Run your app: protected requests without a valid `Authorization: Bearer` token get `401`, signing in returns a fresh
   token (JWT-shaped when your login example uses a JWT), and authenticated requests succeed.
5. Click **Sign everyone out** to expire every access token while keeping refresh tokens valid, then trigger another
   request in your app.

**You should see:** request details note `needs sign-in (no token)`, `signed in`, `token expired` or `token refreshed`,
the **Auth** tab shows the 401 → refresh → retry timeline, and **Signed in: N sessions** updates live.

**Tip:** no password is ever read, stored or checked: any login succeeds unless an
[example chosen by request body](#answer-differently-by-request-body) (such as **Wrong password**) matches first.
Sign-in stays active even if you turn remembered data off for yourself.

## Answer differently by request body

You'll have one endpoint return different examples based on what your app sends in the request body, without switching
examples by hand.

1. Save two or more examples on an endpoint whose saved request bodies differ, for example a Postman `POST /login`
   request with a default **OK** example and a **Wrong password** example whose saved request body has a different
   value (OpenAPI paired `requestBody` and response `examples`, and Bruno request bodies, work the same way).
2. Link the collection and expand it under **Requests**. A line under the endpoint shows which request fields trigger
   each example (for example `“Wrong password” answers when the request's email matches`).
3. Send a request from your app whose JSON or form-encoded body matches those fields.

**You should see:** Flutter Intercept answers with the matching example automatically, and falls back to the default
example (or remembered data) when none matches.

**Tip:** picking an example in the dropdown for yourself overrides body matching until you click **Reset**. Examples
whose only differing fields are blank secret fields or `{{variables}}` aren't matched by body (a note on the collection
says why). Example bodies and headers can also use Postman placeholders such as `{{$randomUUID}}`, `{{$isoTimestamp}}`
and `{{$randomEmail}}`. Choose **New every time**, **Same every run** or **Fixed** under **Data → Made-up values**.

## Use Swagger 2.0, Insomnia or Bruno files

You'll mock your app from a Swagger 2.0 file, an Insomnia export or a Bruno folder the same way as Postman or OpenAPI 3.

1. Keep your Swagger 2.0 file (JSON or YAML), Insomnia export (v4 JSON or v5 YAML) or Bruno folder inside your Flutter
   project.
2. Open the **Collections** tab and click **Mock from a collection…** (or run **Flutter Intercept: Mock from a
   Collection…**).
3. Choose the Swagger or Insomnia file. For Bruno choose `bruno.json` or `opencollection.yml` inside its folder, or the
   YAML file of a collection exported as one file.
4. If an Insomnia or Bruno collection defines environments, pick the environment that holds your server URLs when
   prompted (only its URL variables are used; values aren't shown).

**You should see:** the collection listed with a **Swagger 2.0**, **Insomnia** or **Bruno** badge, its requests
answered from saved examples (or schema-generated bodies for Swagger 2.0), and REST resources remembering what the app
sends.

**Tip:** Swagger 2.0 files, Insomnia files and Bruno folders must already be inside the project (they aren't copied in
from outside). Bruno scripts, tests, secret variables (`vars:secret`, `secret: true`) and `.env` files are never read, and edits
inside the Bruno folder reload automatically. Insomnia Nunjucks tags (`{% ... %}`) are never evaluated.

[Back to the guide](README.md)
