# Your models and the real API

How you check responses against your Dart models, change a field in real responses, and generate models and tests from traffic.

**On this page**

- [At a glance](#at-a-glance)
- [Check responses against your models](#check-responses-against-your-models)
- [Break a field on purpose](#break-a-field-on-purpose)
- [Generate a Dart model from traffic](#generate-a-dart-model-from-traffic)
- [Generate a fixture test](#generate-a-fixture-test)

## At a glance

**Model check: your models vs the real API**
- Every JSON response is checked against your json_serializable / freezed models: the generated
  `_$UserFromJson` in `*.g.dart`, which is exactly what runs on it.
- A field that would make `fromJson` throw (a `null` in a non-nullable field, a string where an `int` belongs,
  an unknown enum value) is shown on the request and as an error on that field in your model file.
- Requests are matched to models through Retrofit / Chopper declarations or the call stack; pick one yourself
  with **Check against a model…**. Turn it off with `flutterIntercept.contractCheck`.

**Break a field on purpose**
- Right-click a field in a response: **Make null in next responses**, **Remove from next responses** or
  **Change value…**. Or add a **Mutate JSON** rule. The real response reaches your app with that change. This works
  on decoded gRPC response messages too.

**Generate code**
- **Generate Dart model** (freezed, json_serializable or plain, matching your project) from every recorded
  sample of a route, and **Generate test fixture** (JSON fixtures + a http_mock_adapter / MockClient / mocktail
  test). Both open as unsaved editors.

## Check responses against your models

You'll find the field of a real response that would make your `fromJson` throw.

1. Use json_serializable or freezed models with their generated `*.g.dart` files. Nothing else to set up.
2. Run the app, select a JSON response such as `GET https://jsonplaceholder.typicode.com/users/3`, and open
   **Response**.
3. **Model check** names the model and how it was found (a Retrofit or Chopper declaration, or the call site),
   then says **matches the model** or lists the errors and warnings.
4. Click a problem to open that field in your model file.
5. Wrong model, or none? Click **Check against a model…** (or **Check against a different model…**) and pick a
   class, a `List<…>`, **Don't check this route** or **Forget my choice (map automatically)**.

**You should see:** a **model** badge on rows with problems, the field marked in the JSON tree, and the error on
the field in your model file, for example
`email is null in GET /users/1 → type 'Null' is not a subtype of type 'String' in type cast`.

**Tip:** filter with `contract:error` (or `warning`, `ok`, `unchecked`). Turn it off with
`flutterIntercept.contractCheck`.

## Break a field on purpose

You'll let the real response through with one field changed, to reproduce a crash and test your fix.

1. Select a JSON response and open **Response**.
2. Right-click a field in the JSON tree (or move to it with the arrow keys and press **Shift+F10**).
3. Pick **Make null in next responses** or **Remove from next responses**.
4. Or pick **Change value…**, type a JSON value such as `"42"`, `1.0` or `[]`, and click
   **Apply to next responses**.
5. Inside a list, **Make null in every item** and **Remove from every item** change that field in all items.
6. Trigger the request again.

**You should see:** a "Rule added: …" notice with **Undo**, and your app receiving the changed field.

**Tip:** the change applies until you disable or delete the rule in **Rules**. There it's a **Mutate JSON** rule:
add more paths with **+ Add change**. Numbers keep their exact form (`1.0` stays a double). **Copy JSON path**
copies a field's path. A mocked response can't be changed this way; edit the mock instead.

## Generate a Dart model from traffic

You'll turn real responses into model classes.

1. Make the app call the endpoint a few times, ideally with different data.
2. Select one of the responses and click **Generate…** → **Generate Dart model** (also in the row's right-click
   menu).
3. The model opens in a new, unsaved editor. Save it in your project; for freezed or json_serializable, run
   `dart run build_runner build`.

**You should see:** every recorded response of that route merged into one model, in your project's style
(freezed, json_serializable or plain). Fields seen only sometimes are optional; fields seen as `null` are
nullable; nested objects get their own classes.

**Tip:** the more varied the samples, the better the nullability. The item is disabled for non-JSON responses.

## Generate a fixture test

You'll turn a recorded request into a test that doesn't need the server.

1. Select a finished request and click **Generate…** → **Generate test fixture**.
2. The JSON fixture and a test open in new editors. Save them under `test/`.
3. Adjust the test to call your repository or service and check what matters.

**You should see:** a test that uses http_mock_adapter (Dio), `package:http`'s `MockClient` or mocktail for a
Retrofit interface, depending on your project's dev dependencies.

**Tip:** secrets in the recorded traffic are always redacted in fixtures. Check the rest of the data before you
commit them.

[Back to the guide](README.md)
