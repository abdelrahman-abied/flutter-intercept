# Flutter Intercept guide

Everything Flutter Intercept can do, by subject. For a short introduction, see the [README of the extension](../../packages/extension/README.md).

The guide describes VS Code. In [Android Studio and IntelliJ IDEA](../../packages/intellij/README.md) the traffic view is the same; its README has the
differences. For tests without an editor, see the [command line tool and the GitHub Action](../../packages/cli/README.md).

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | Install, the first run, how it works, requirements, troubleshooting |
| [Look at your traffic](traffic.md) | Filters, details, timing, source code of a request, files, tokens, compare, copy, resend, HAR files, several apps |
| [Change what your app sends and receives](rules.md) | Breakpoints, mocks, blocks, sequences, expired tokens, another server, rewrites, scripts, rules for the team |
| [Work without a test server](collections.md) | Mocks from Postman, OpenAPI, Swagger, Insomnia and Bruno files, remembered data, a fake backend from a session, sign-in |
| [Find what breaks your app](errors.md) | App errors, resilience check, slow and offline networks, duplicate requests and N+1 |
| [Your models and the real API](models.md) | Model check, a broken field on purpose, generated Dart models and fixture tests |
| [Flutter Web, WebSockets, SSE and GraphQL](web-and-sockets.md) | Chrome, CORS, WebSocket messages and mocks, event streams, GraphQL operations |
| [Recordings, exports and CI](recordings.md) | Record and replay, compare recordings, export to OpenAPI, Postman and HAR, integration tests in CI |
| [Certificates, other proxies and native clients](certificates.md) | Pinned hosts, client certificates (mTLS), Charles and other proxies, native clients, requests that bypass the proxy |
| [gRPC](grpc.md) | Messages, mocks, breakpoints, `.proto` files, TLS, metadata, scripts, grpcurl, gRPC-Web |
| [Devices](devices.md) | Android, iOS simulator, macOS, iPhone, a server on your Mac |
| [Use with AI agents](agents.md) | Copilot, Claude Code, Cursor and other clients: connecting, tools, access, example prompts |
| [Settings and commands](settings.md) | Every setting and every command |
| [Limitations](limitations.md) | What isn't intercepted, or works differently |
| [Security](security.md) | What protects your traffic, your computer and your device |

## Tutorials

Short, hands-on walkthroughs, one per feature. Each one says what you'll do, the exact steps, what you should
see, and a tip. The examples use public test APIs such as `jsonplaceholder.typicode.com`; swap in your own
endpoints.

**Getting started**

- [Run your app with interception](getting-started.md#run-your-app-with-interception)

**Look at your traffic**

- [Read the traffic list and request details](traffic.md#read-the-traffic-list-and-request-details)
- [Find requests with filters and search](traffic.md#find-requests-with-filters-and-search)
- [See where a request's time went](traffic.md#see-where-a-requests-time-went)
- [Jump from a request to the code that sent it](traffic.md#jump-from-a-request-to-the-code-that-sent-it)
- [Preview, open and save files](traffic.md#preview-open-and-save-files)
- [Read a token (JWT)](traffic.md#read-a-token-jwt)
- [Compare two requests](traffic.md#compare-two-requests)
- [Copy a request as cURL, Dart or Dio](traffic.md#copy-a-request-as-curl-dart-or-dio)
- [Resend a request, or edit it and resend](traffic.md#resend-a-request-or-edit-it-and-resend)
- [Open a HAR file](traffic.md#open-a-har-file)
- [Tell several running apps apart](traffic.md#tell-several-running-apps-apart)
- [Open the traffic view in its own window](traffic.md#open-the-traffic-view-in-its-own-window)
- [Get notified when requests fail](traffic.md#get-notified-when-requests-fail)

**Change what your app sends and receives**

- [Pause and edit a request or response](rules.md#pause-and-edit-a-request-or-response)
- [Mock a response](rules.md#mock-a-response)
- [Block a request](rules.md#block-a-request)
- [Organize your rules](rules.md#organize-your-rules)
- [Make a rule remove itself](rules.md#make-a-rule-remove-itself)
- [Answer successive requests differently](rules.md#answer-successive-requests-differently)
- [Test token refresh with Expire token](rules.md#test-token-refresh-with-expire-token)
- [Send requests to another server](rules.md#send-requests-to-another-server)
- [Change headers, status or body text](rules.md#change-headers-status-or-body-text)
- [Change requests and responses with a script](rules.md#change-requests-and-responses-with-a-script)
- [Keep a mock body in a file](rules.md#keep-a-mock-body-in-a-file)
- [Share rules with your team](rules.md#share-rules-with-your-team)
- [Approve rules that came from the repo](rules.md#approve-rules-that-came-from-the-repo)

**Work without a test server**

- [Mock your app from a Postman collection or OpenAPI file](collections.md#mock-your-app-from-a-postman-collection-or-openapi-file)
- [Make your mock remember what the app sends](collections.md#make-your-mock-remember-what-the-app-sends)
- [Save and share a data scenario](collections.md#save-and-share-a-data-scenario)
- [Make a fake backend from a session](collections.md#make-a-fake-backend-from-a-session)
- [Keep a collection up to date](collections.md#keep-a-collection-up-to-date)
- [Test sign-in and token refresh without a server](collections.md#test-sign-in-and-token-refresh-without-a-server)
- [Answer differently by request body](collections.md#answer-differently-by-request-body)
- [Use Swagger 2.0, Insomnia or Bruno files](collections.md#use-swagger-20-insomnia-or-bruno-files)

**Find what breaks your app**

- [Find the response that broke the app](errors.md#find-the-response-that-broke-the-app)
- [Check how the app takes bad answers](errors.md#check-how-the-app-takes-bad-answers)
- [Simulate a slow, flaky or offline network](errors.md#simulate-a-slow-flaky-or-offline-network)
- [Slow down or break a single endpoint](errors.md#slow-down-or-break-a-single-endpoint)
- [Find duplicate requests and N+1](errors.md#find-duplicate-requests-and-n1)

**Your models and the real API**

- [Check responses against your models](models.md#check-responses-against-your-models)
- [Break a field on purpose](models.md#break-a-field-on-purpose)
- [Generate a Dart model from traffic](models.md#generate-a-dart-model-from-traffic)
- [Generate a fixture test](models.md#generate-a-fixture-test)

**Flutter Web, WebSockets, SSE and GraphQL**

- [Run a Flutter Web app in Chrome](web-and-sockets.md#run-a-flutter-web-app-in-chrome)
- [Get past CORS errors while you develop](web-and-sockets.md#get-past-cors-errors-while-you-develop)
- [Watch WebSocket messages and SSE events](web-and-sockets.md#watch-websocket-messages-and-sse-events)
- [Send, pause and edit WebSocket messages](web-and-sockets.md#send-pause-and-edit-websocket-messages)
- [Answer a WebSocket without its server](web-and-sockets.md#answer-a-websocket-without-its-server)
- [Work with GraphQL operations](web-and-sockets.md#work-with-graphql-operations)

**Recordings, exports and CI**

- [Record traffic and replay it](recordings.md#record-traffic-and-replay-it)
- [Compare two recordings](recordings.md#compare-two-recordings)
- [Export traffic as OpenAPI or Postman](recordings.md#export-traffic-as-openapi-or-postman)
- [Run integration tests through Flutter Intercept in CI](recordings.md#run-integration-tests-through-flutter-intercept-in-ci)

**Certificates, other proxies and native clients**

- [Let pinned hosts through without decryption](certificates.md#let-pinned-hosts-through-without-decryption)
- [Apps with their own certificate (mTLS)](certificates.md#apps-with-their-own-certificate-mtls)
- [Chain to Charles, Burp or a corporate proxy](certificates.md#chain-to-charles-burp-or-a-corporate-proxy)
- [See requests from native clients and background isolates](certificates.md#see-requests-from-native-clients-and-background-isolates)
- [Route native clients on an Android emulator](certificates.md#route-native-clients-on-an-android-emulator)
- [Find requests that bypass the proxy](certificates.md#find-requests-that-bypass-the-proxy)

**gRPC**

- [See gRPC calls and their messages](grpc.md#see-grpc-calls-and-their-messages)
- [Mock a gRPC call](grpc.md#mock-a-grpc-call)
- [Pause and edit gRPC messages](grpc.md#pause-and-edit-grpc-messages)
- [Change fields in gRPC responses](grpc.md#change-fields-in-grpc-responses)
- [Record, replay and compare gRPC calls](grpc.md#record-replay-and-compare-grpc-calls)
- [Read gRPC messages with .proto files](grpc.md#read-grpc-messages-with-proto-files)
- [Fail, slow down or block gRPC calls](grpc.md#fail-slow-down-or-block-grpc-calls)
- [See inside gRPC over TLS](grpc.md#see-inside-grpc-over-tls)
- [See TLS gRPC on the iOS simulator](grpc.md#see-tls-grpc-on-the-ios-simulator)
- [Change gRPC metadata and trailers](grpc.md#change-grpc-metadata-and-trailers)
- [Change gRPC calls with a script](grpc.md#change-grpc-calls-with-a-script)
- [Send gRPC calls to another server](grpc.md#send-grpc-calls-to-another-server)
- [Resend a gRPC call, or edit it and resend](grpc.md#resend-a-grpc-call-or-edit-it-and-resend)
- [Copy a gRPC call as grpcurl](grpc.md#copy-a-grpc-call-as-grpcurl)
- [See gRPC-Web calls from Flutter Web](grpc.md#see-grpc-web-calls-from-flutter-web)

**Devices**

- [Run on an Android emulator or phone](devices.md#run-on-an-android-emulator-or-phone)
- [Run on the iOS simulator or macOS](devices.md#run-on-the-ios-simulator-or-macos)
- [Run on a physical iPhone](devices.md#run-on-a-physical-iphone)
- [Call a server on your Mac from the app](devices.md#call-a-server-on-your-mac-from-the-app)

**Use with AI agents**

- [Connect an AI agent](agents.md#connect-an-ai-agent)
- [Teach your agent the workflow and give it tasks](agents.md#teach-your-agent-the-workflow-and-give-it-tasks)
- [Control what agents can see and do](agents.md#control-what-agents-can-see-and-do)
- [Let agents check models and verify changes](agents.md#let-agents-check-models-and-verify-changes)
- [Let agents read sockets, GraphQL and CORS](agents.md#let-agents-read-sockets-graphql-and-cors)
- [Let agents record, replay and run scenarios](agents.md#let-agents-record-replay-and-run-scenarios)
- [Let agents export, time and take screenshots](agents.md#let-agents-export-time-and-take-screenshots)
- [Let agents work with gRPC calls](agents.md#let-agents-work-with-grpc-calls)
- [Let agents mock from a collection](agents.md#let-agents-mock-from-a-collection)
