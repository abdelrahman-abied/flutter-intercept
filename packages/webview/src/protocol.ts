// CONTRACTS §3 types come from the proxy package (type-only import: nothing is bundled).
// §4 message types are defined here, verbatim from docs/CONTRACTS.md.
import type { Body, Exchange, GrpcEdit, LearnedPassthroughReason, RequestEdit, ResponseEdit, Rule, RuleAction, StackFrame, WsEdit } from '@flutter-intercept/proxy/types';
import type { NetworkProfile } from '@flutter-intercept/proxy/network';
export type { NetworkProfile } from '@flutter-intercept/proxy/network';

export type {
  Body, BodyEncoding, Exchange, ExchangeState, Matcher, RequestEdit, ResponseEdit, Rule, RuleAction,
  Frame, GraphqlInfo, CorsInfo, Timings, GrpcInfo, GrpcPause, GrpcEdit,
  StackFrame, WsEdit, WsOutgoing, WsPause,
} from '@flutter-intercept/proxy/types';

// host → webview
export type HostMsg =
  | { type: 'snapshot'; exchanges: Exchange[]; rules: Rule[]; status: Status }
  | { type: 'exchange'; exchange: Exchange }
  | { type: 'rules'; rules: Rule[]; notes?: string[] } // notes (§27.9): what "Mock this" left out of the rule it just made
  | { type: 'status'; status: Status }
  | { type: 'removed'; ids: string[] }
  | { type: 'error'; message: string }
  | { type: 'cleared' }
  | { type: 'sent'; id: string } // CONTRACTS §9.3: after a successful 'send'
  // CONTRACTS §10.5
  | { type: 'contract'; results: ContractSummary[] }
  // CONTRACTS §12.7
  | { type: 'recordings'; recordings: RecordingSummary[] }
  | { type: 'authFlows'; flows: AuthFlowSummary[] }
  // CONTRACTS §25.9
  | { type: 'bodySaved'; name?: string } // base name only; absent: `saveReport` was cancelled
  | { type: 'trafficIssues'; issues: TrafficIssue[] }
  // CONTRACTS §26.13 (v0.18.0)
  | { type: 'appErrors'; errors: AppError[] }                          // all of them, oldest first
  | { type: 'openedTraffic'; file: OpenedFile; exchanges: Exchange[]; more?: true } // parts of ≤ 500; `more` on all but the last
  | { type: 'trafficFileClosed'; id: string }
  | { type: 'bodies'; id: string; request?: Body; response?: Body; gone?: true }
  | { type: 'bodyMatches'; seq: number; ids: string[] }                // all matches so far
  | { type: 'faultEndpoints'; endpoints: FaultCandidate[]; canRestart: boolean }
  | { type: 'faultRun'; run?: FaultRun }
  // CONTRACTS §28.8 (v0.20.0)
  | { type: 'noTraffic'; answers: NoTrafficAnswer[] }                  // answer to 'explainNoTraffic'
  | { type: 'report'; id: string; markdown: string }                   // answer to 'makeReport'
  // CONTRACTS §27.9 (v0.19.0)
  | { type: 'apps'; apps: AppInfo[] }                                  // all of them, oldest first
  // CONTRACTS §13.7
  | { type: 'select'; id: string }                                     // focus this exchange (from a notification's "Show")
  | { type: 'exported'; format: ExportFormat; path: string }           // after a successful 'export'
  // CONTRACTS §16.4
  | { type: 'grpcDecoded'; id: string; decoded: GrpcDecoded }          // answer to 'decodeGrpc'
  // CONTRACTS §20.3 (never a path, never the passphrase)
  | { type: 'clientCertificateFile'; role: ClientCertFileRole; file?: { token: string; name: string }; problem?: string } // answer to 'chooseClientCertificateFile'; no file + no problem = cancelled
  | { type: 'clientCertificateSaved'; host: string; problem?: string } // answer to 'addClientCertificate'
  // CONTRACTS §21.8
  | { type: 'collectionEndpoints'; id: string; endpoints: CollectionEndpointView[] }   // answer to 'getCollectionEndpoints'
  | { type: 'collectionExample'; id: string; endpoint: string; name: string; status: number; headers: Record<string, string>; body: string; truncated?: true } // ≤ 256 KB body
  // CONTRACTS §22.10
  | { type: 'storeItems'; id: string; resource: string; offset: number; total: number; items: unknown[]; truncated?: true }; // answer to 'getStoreItems'; pushed again while open
export interface Status {
  proxyRunning: boolean; port?: number; interceptEnabled: boolean; sessions: number;
  lan?: { host: string; port: number; peer?: string }; // present while the LAN listener is open (never the token); peer = the pinned iPhone address
  agent?: AgentStatus;                  // CONTRACTS §8 (never the MCP token)
  networkProfile?: NetworkProfile;      // CONTRACTS §9.3; absent = none
  warnings?: SessionWarning[];          // CONTRACTS §11
  replay?: { recording: string; fallback: 'passthrough' | 'fail' };                          // CONTRACTS §12
  sharedRules?: { file?: string; count: number; problems: string[]; pendingApproval: number; pending?: { name: string; reason: string }[] }; // CONTRACTS §12
  upstreamProxy?: string;               // REVIEW-6 #1: host:port of the upstream proxy in use (never credentials)
  upstreamProxySource?: 'flutterIntercept' | 'http.proxy'; // CONTRACTS §14.6
  tlsPassthrough?: string[];            // CONTRACTS §14.2: hosts passed through undecrypted (tunnels)
  clientCertificates?: { host: string; problem?: string }[]; // CONTRACTS §14.3 (never key material)
  learnedPassthrough?: { host: string; port: number; reason: LearnedPassthroughReason; until?: number }[]; // CONTRACTS §20.2 (until absent = until the proxy stops)
  autoPassthrough?: boolean;            // CONTRACTS §20.7: false = servers are never passed through on their own
  upstreamProxyInsecure?: true;         // REVIEW-6 #1: upstream certificate checks are off
  grpc?: GrpcStatus;                    // CONTRACTS §16.4
  collections?: CollectionStatus[];     // CONTRACTS §21.8
}
/** CONTRACTS §16.4 */
export interface GrpcStatus {
  enabled: boolean;
  decryptHosts: string[];
  /** The proxy's self-check failed: gRPC calls are only seen as undecrypted tunnels. */
  problem?: string;
  /** From the app's generated `*.pb*.dart`. */
  schema?: { methods: number; messages: number; problems: string[] };
  /** CONTRACTS §19.3: iOS simulators that trust the Flutter Intercept CA (opt-in), and whether every TLS gRPC call is decrypted. */
  simulatorTrust?: { devices: { udid: string; name?: string; state: 'trusted' | 'pre-existing' | 'failed'; problem?: string }[]; decryptAll: boolean };
}
export interface AgentStatus { access: string; mcpUrl?: string; clients: number; lastCall?: { tool: string; at: number } }

// webview → host
export type ViewMsg =
  // CONTRACTS §25.9: `part` = a multipart part's index
  | { type: 'saveBody'; id: string; side: 'request' | 'response'; part?: number }
  | { type: 'openBody'; id: string; side: 'request' | 'response'; part?: number }
  | { type: 'compareExchanges'; a: string; b: string }
  // CONTRACTS §26.13 (v0.18.0)
  | { type: 'openErrorSource'; id: string; frame?: number }             // an app error's own line (or another frame)
  | { type: 'sendWsMessage'; id: string; to: 'app' | 'server'; text?: string; base64?: string }
  | { type: 'openTrafficFile' }                                        // the IDE's file picker (HAR)
  | { type: 'openRecording'; id: string }
  | { type: 'closeTrafficFile'; id: string }
  | { type: 'getBodies'; id: string }                                  // host answers 'bodies'
  | { type: 'searchBodies'; seq: number; text: string }                // host answers 'bodyMatches'; '' = stop
  | { type: 'getFaultEndpoints' }                                      // host answers 'faultEndpoints'
  | { type: 'startFaultRun'; endpoints: string[]; cases: FaultCase[]; restart: boolean; app?: string }
  | { type: 'stopFaultRun' }
  // CONTRACTS §28.8 (v0.20.0)
  | { type: 'explainNoTraffic' }                                       // host answers 'noTraffic'
  | { type: 'noTrafficAction'; action: NoTrafficAction }
  | { type: 'openSample' }                                             // made-up traffic, as an opened file
  | { type: 'makeReport'; id: string }                                 // host answers 'report'
  | { type: 'saveReport'; id: string }                                 // the host makes the text again
  | { type: 'ready' }
  | { type: 'resume'; id: string; edit?: RequestEdit | ResponseEdit | GrpcEdit | WsEdit } // GrpcEdit: CONTRACTS §17.2, WsEdit: §26.6
  | { type: 'abort'; id: string }
  | { type: 'setRules'; rules: Rule[] }
  | { type: 'clear' }
  | { type: 'setInterceptEnabled'; enabled: boolean }
  | { type: 'createRuleFromExchange'; id: string; action: RuleAction['kind'] }
  // CONTRACTS §9.3
  | { type: 'send'; request: SendDraft; resentFrom?: string }
  | { type: 'openSource'; id: string; frame?: number }
  | { type: 'copySnippet'; id: string; format: SnippetFormat }
  | { type: 'setNetworkProfile'; profile: NetworkProfile }
  // CONTRACTS §10.5
  | { type: 'pickModel'; id: string }                                  // host shows a model QuickPick, remembers, re-checks
  | { type: 'openViolation'; id: string; index: number }               // opens the model field's line
  | { type: 'mutateField'; id: string; path: string; op: 'null' | 'delete' | 'set'; value?: unknown; valueJson?: string } // rule inserted FIRST; valueJson = byte-exact JSON text
  | { type: 'generateModel'; id: string }                              // host opens untitled Dart model(s)
  | { type: 'generateFixture'; id: string }                            // host opens untitled fixture + test
  // CONTRACTS §12.7
  | { type: 'shareRule'; id: string; shared: boolean }                 // move a rule into / out of .vscode/flutter-intercept.json
  | { type: 'approveSharedRules' }                                     // approve held-back shared rules (map remote / rewrite)
  | { type: 'saveRecording'; name: string; ids?: string[]; redact?: boolean } // default: every finished HTTP exchange shown
  | { type: 'replayRecording'; id?: string; fallback?: 'passthrough' | 'fail' } // id undefined = stop replaying
  | { type: 'diffRecordings'; a: string; b: string }                   // host opens vscode.diff
  | { type: 'deleteRecording'; id: string }
  | { type: 'expireToken'; url: string; count: number }                // preset: sequence [401 × count, passthrough]
  | { type: 'openSharedRules' }                                        // opens .vscode/flutter-intercept.json
  | { type: 'openBodyFile'; path: string; create?: { content: string }; ruleId?: string } // opens a mock body file (creates it, never overwrites); ruleId = resolve in that rule's folder (REVIEW-7 #6)
  // CONTRACTS §13.7
  | { type: 'export'; format: ExportFormat; ids?: string[] }           // host asks redact or not, then a save dialog; ids default = all shown HTTP
  | { type: 'openInNewWindow' }                                        // opens the panel as an editor in its own window
  | { type: 'openScriptFile'; path: string; create?: { content: string }; ruleId?: string } // like openBodyFile, for script rules (.js); create never reuses an existing file (REVIEW-7 #1)
  // CONTRACTS §16.4
  | { type: 'decodeGrpc'; id: string }                                 // host answers 'grpcDecoded'
  // CONTRACTS §20.3
  | { type: 'chooseClientCertificateFile'; role: ClientCertFileRole }   // host answers 'clientCertificateFile'
  | { type: 'addClientCertificate'; host: string; pfx?: string; cert?: string; key?: string; passphrase?: string } // file tokens; host answers 'clientCertificateSaved'
  | { type: 'removeClientCertificate'; host: string }
  | { type: 'forgetLearnedPassthrough'; host?: string; port?: number } // none = all
  // CONTRACTS §21.8
  | { type: 'importCollection' }                                       // host opens the IDE's file picker
  | { type: 'getCollectionEndpoints'; id: string }
  | { type: 'getCollectionExample'; id: string; endpoint: string; name: string }
  | { type: 'updateCollection'; id: string; patch: CollectionPatch }
  | { type: 'removeCollection'; id: string }                           // the IDE confirms; the collection file is kept
  | { type: 'collectionToRule'; id: string; endpoint: string }
  | { type: 'approveCollection'; id: string }
  // CONTRACTS §22.10
  | { type: 'getStoreItems'; id: string; resource: string; offset: number; filter?: string }
  | { type: 'updateStore'; id: string; patch: StorePatch }
  | { type: 'storeSnapshot'; id: string; action: 'save' | 'load' | 'delete'; name?: string } // save without a name → the IDE's input box
  // CONTRACTS §23.2 / §23.3 (the host runs the IDE dialogs; the panel never names a path)
  | { type: 'mockFromTraffic'; source: 'session' | { recording: string } }
  | { type: 'updateExample'; id: string; endpoint: string; status: number; mode?: 'merge' | 'add' } // diff preview + confirm in the IDE
  | { type: 'ignoreDrift'; id: string; endpoint?: string; status?: number };                         // CONTRACTS §21.16: the IDE asks (modal)        // opens the rule editor with a personal copy

/** CONTRACTS §20.3: which file the picker is for. */
export type ClientCertFileRole = 'pfx' | 'cert' | 'key';

/** CONTRACTS §13.5 */
export type ExportFormat = 'openapi' | 'postman' | 'har';

export type SnippetFormat = 'curl' | 'dart_http' | 'dio' | 'grpcurl'; // grpcurl: CONTRACTS §19.2
export interface SendDraft { method: string; url: string; headers?: Record<string, string | string[]>; body?: string; grpc?: { messages?: string[]; messagesJson?: unknown[] } }

/** CONTRACTS §10.5: the contract check of one exchange, as the panel shows it. */
export interface ContractSummary {
  id: string;
  checked: boolean;
  model?: string;
  via: 'retrofit' | 'chopper' | 'source' | 'user' | 'none';
  violations: { path: string; field: string; expected: string; actual: string; severity: 'error' | 'warning'; message: string }[];
  reason?: string;
}

/** CONTRACTS §11: a session-level warning shown as a banner (dismissable per id). */
export interface SessionWarning {
  id: string;           // stable, e.g. "isolate:<sessionId>:<isolateName>"
  kind: 'background-isolate' | 'native-client' | 'web' | 'bypass' | 'other';
  text: string;         // one sentence, e.g. "Requests from background isolate \"worker\" are not intercepted."
  sessionId?: string;
}

/** CONTRACTS §25.4: identical requests sent more than needed, or one request per item of a list (N+1). */
export interface TrafficIssue {
  /** Stable across runs: hash of kind, method, origin, route and call site. */
  id: string;
  kind: 'duplicate' | 'n+1';
  method: string;
  host: string;
  /** Route template without query values, e.g. `/users/{id}`. */
  route: string;
  count: number;
  /** The exchanges, oldest first, at most 200. */
  ids: string[];
  /** First start → last start. */
  windowMs: number;
  /** What all but the first request cost. */
  extraMs: number;
  extraBytes: number;
  /** The call site they share. */
  source?: { exchangeId: string; frame: number; fn: string; location: string };
}

/** CONTRACTS §12.7 */
export interface RecordingSummary { id: string; name: string; createdAt: number; exchanges: number; redacted: boolean; streams?: number; frames?: number; grpc?: number } // streams/frames: CONTRACTS §14.5 (WebSocket / SSE); grpc: §17.4
export interface AuthFlowSummary {
  steps: { exchangeId: string; role: 'unauthorized' | 'refresh' | 'retry' | 'other' }[];
  stampede?: { refreshCalls: number; windowMs: number };
  problem?: string;
}

/** CONTRACTS §16.4: a gRPC call's messages decoded by the host (schema from the app's `*.pb*.dart`, else raw). */
export interface GrpcDecoded {
  /** e.g. `/pkg.Service/Method` → types; absent when the schema doesn't know the method. */
  method?: { requestType: string; responseType: string; clientStreaming: boolean; serverStreaming: boolean; file?: string };
  /** One per `message` frame, same order as `exchange.frames` (other frame kinds skipped). */
  messages: GrpcDecodedMessage[];
  /** `exchange.framesDropped` when decoded (0 = none), so the panel lines messages up with frames exactly. */
  framesDropped: number;
  /** CONTRACTS §17.6: the message a breakpoint holds, decoded in full (≤ 4 MB), while the call is paused on a message. */
  paused?: GrpcDecodedMessage & { index: number };
  /** Example JSON for each type (rule editor "skeleton" button). */
  skeletons?: { request?: string; response?: string };
  problem?: string;
}
export interface GrpcDecodedMessage {
  dir: 'send' | 'receive';
  /** Pretty JSON (schema decode) or raw field tree (`protoc --decode_raw` style). */
  json?: string;
  via: 'schema' | 'raw' | 'none';
  /** First 4 KB as hex. */
  hex: string;
  size: number;
  truncated?: true;
  error?: string;
}

/** CONTRACTS §21.8: a collection linked in the shared file, as the panel shows it (names and origins, never values). */
export interface CollectionStatus {
  id: string;
  name: string;
  file: string;
  format?: 'postman' | 'openapi' | 'swagger' | 'insomnia' | 'bruno';
  enabled: boolean;
  unmatched: 'passthrough' | 'fail';
  endpoints: number;
  mocked: number;
  noExample: number;
  generated: number;
  off: number;
  unresolved: string[];
  origins: string[];
  problems: string[];
  /** CONTRACTS §21.16: answers served limited (risky headers / types removed) until the user approves the collection. */
  limited?: { reasons: string[]; answers: number };
  /** CONTRACTS §21.15: this user's own overlay entries in effect (selected / off / unmatched). */
  overrides: number;
  /** CONTRACTS §21.15: from this session's traffic to the collection's origins (top 20 each, most frequent first). */
  seen?: { notInCollection: { method: string; path: string; count: number }[]; noExample: { endpoint: string; count: number }[] };
  /** CONTRACTS §22.10: the collection's stateful resources. */
  store?: StoreStatus;
  /** CONTRACTS §23.3: the real server's answers no longer look like the examples. */
  drift?: { endpoints: number; line: string };
}

/** CONTRACTS §21.8: one endpoint of a collection (url = origin + path, params as `:name`). */
export interface CollectionEndpointView {
  key: string;
  method: string;
  name: string;
  folder: string[];
  url: string;
  examples: { name: string; status: number; generated?: true; query?: Record<string, string>; /** CONTRACTS §24.2: request-body field names this example is chosen by. */ byBody?: string[] }[];
  selected?: string;
  off?: true;
  unresolved?: string[];
  /** CONTRACTS §21.15: `selected` / `off` come from this user's overlay. */
  overridden?: true;
  /** CONTRACTS §23.3 */
  drift?: DriftView[];
}

/** CONTRACTS §23.3: one difference between the real server's answers and an example (paths and kinds, never values). */
export interface DriftChange {
  kind: 'added' | 'removed' | 'type' | 'nullable' | 'status';
  path: string;
  from?: string;
  to?: string;
}

/** CONTRACTS §23.3 */
export interface DriftView {
  endpoint: string;
  status: number;
  samples: number;
  changes: DriftChange[];
  since: number;
}

/** CONTRACTS §21.7: what `updateCollection` may change (one or more). */
export interface CollectionPatch {
  enabled?: boolean;
  unmatched?: 'passthrough' | 'fail';
  variable?: { name: string; value: string };
  example?: { endpoint: string; name: string };
  off?: { endpoint: string; off: boolean };
  /** CONTRACTS §21.15: 'me' (default) = this user's overlay; 'team' = the shared file. `variable` is always 'team'. */
  scope?: 'me' | 'team';
  /** CONTRACTS §21.15 (scope 'me'): clear this user's overlay — the whole collection, or one endpoint with `endpoint`. */
  reset?: true;
  endpoint?: string;
}

/** CONTRACTS §22.10: a collection's stateful resources, as the panel shows them (counts only, never records). */
export interface StoreStatus {
  enabled: boolean;
  resources: StoreResourceView[];
  /** Snapshot names saved for this collection. */
  snapshots: string[];
  /** The snapshot the data starts from instead of the seed. */
  startsFrom?: string;
  /** The data differs from what it started from (the app or someone changed it). */
  changed: boolean;
  /** CONTRACTS §22.7: this user's own store settings are in effect. */
  overridden?: true;
  problems: string[];
  /** CONTRACTS §24.1: sign-in simulation (sessions only; never a password or token). */
  auth?: StoreAuthStatus;
  /** CONTRACTS §24.3: how `{{$random…}}` values in examples are produced. */
  dynamic?: 'random' | 'seeded' | 'fixed';
}

/** CONTRACTS §24.1 */
export interface StoreAuthStatus {
  /** A login request was found in the collection. */
  available: boolean;
  enabled: boolean;
  login?: string;
  refresh?: string;
  ttlSeconds: number;
  protect: 'declared' | 'all';
  /** Signed-in sessions right now (a count, never tokens). */
  sessions: number;
  problems: string[];
}

/** CONTRACTS §22.10: one resource (e.g. users) of a collection's store. */
export interface StoreResourceView {
  name: string;
  /** "/users/:id" */
  path: string;
  idField: string;
  count: number;
  remembers: boolean;
  detected: boolean;
  overridden?: true;
  generatedSeed?: true;
  problem?: string;
}

/** CONTRACTS §22.10: what `updateStore` may change (data never reaches a file; settings follow `scope`). */
export interface StorePatch {
  resource?: string;
  enabled?: boolean;
  remembers?: boolean;
  idField?: string;
  put?: { item: unknown };
  remove?: { itemId: string };
  replace?: unknown[];
  /** ≤ 5 000 copies of the seed's first record with new ids. */
  generate?: { count: number };
  startsFrom?: string | null;
  scope?: 'me' | 'team';
  reset?: 'data' | 'settings';
  /** CONTRACTS §24.1: settings follow `scope`; `expire` is a data change (signs everyone out). */
  auth?: { enabled?: boolean; ttlSeconds?: number; protect?: 'declared' | 'all'; expire?: 'all' };
  /** CONTRACTS §24.3 */
  dynamic?: 'random' | 'seeded' | 'fixed';
}

/** CONTRACTS §22.10: which store operation answered an exchange. */
export interface StoreOpView {
  resource: string;
  op: 'list' | 'create' | 'get' | 'replace' | 'patch' | 'delete';
  itemId?: string;
}

// ---- CONTRACTS §26 (v0.18.0): mirrors of packages/extension/src/{errors,opened,faults}/types.ts

export interface AppError {
  /** `err-<n>`, unique per host run. */
  id: string;
  /** Host epoch ms of the first occurrence. */
  at: number;
  lastAt: number;
  /** The same error again (same source, message and top app frame) in the same run of the app. */
  count: number;
  sessionId: string;
  /** CONTRACTS §27.2: `Exchange.app` of its session, when that is known. */
  app?: string;
  /** Reported by the Flutter framework (build, layout, gesture…) | uncaught async. */
  source: 'flutter' | 'unhandled';
  /** ≤ 2 000 chars, control characters removed. App-controlled text. */
  message: string;
  /** e.g. `widgets library` */
  library?: string;
  /** The widget the framework names, ≤ 200 chars. */
  widget?: string;
  /** ≤ 60 */
  frames: StackFrame[];
  /** Index into `frames` of the app's own line. */
  appFrame?: number;
  /** ≤ 3, best first; empty = no evidence. */
  links: ErrorLink[];
}

export interface ErrorLink {
  exchangeId: string;
  confidence: 'likely' | 'possible';
  evidence: ErrorEvidence[];
}

export type ErrorEvidence =
  /** The response has (or lacks) the value the error names. Path and Dart type names only, never the value. */
  | { kind: 'value'; path: string; expected?: string; actual: string }
  /** The error quotes this response's body. */
  | { kind: 'quote' }
  | { kind: 'http'; detail: 'status' | 'url' | 'timeout'; status?: number }
  | { kind: 'call'; fn: string }
  | { kind: 'class'; name: string };

export interface OpenedFile {
  id: string;
  /** Base name of the file, or the recording's name. */
  name: string;
  kind: 'har' | 'recording' | 'sample';
  count: number;
  /** Entries that could not be read. */
  skipped: number;
  /** ≤ 5 readable sentences, never file content. */
  problems: string[];
}

// CONTRACTS §28.1 (v0.20.0)
export type NoTrafficReason =
  | 'off'
  | 'web-off'
  | 'no-app'
  | 'started-before'
  | 'attached'
  | 'release'
  | 'test'
  | 'web-server'
  | 'own-browser-profile'
  | 'no-lan'
  | 'launch-failed'
  | 'launch-skipped'
  | 'no-reverse'
  | 'lan-closed'
  | 'wrong-device'
  | 'bypass'
  | 'native-client'
  | 'passthrough'
  | 'filtered'
  | 'nothing-sent'
  | 'unknown';

/** The one button of an answer. `clear-filters` and `show-tunnels` stay in the panel. */
export type NoTrafficAction = 'turn-on' | 'turn-on-web' | 'start-app' | 'restart-app' | 'reconnect' | 'clear-filters' | 'show-tunnels' | 'show-log' | 'guide';

export interface NoTrafficAnswer {
  reason: NoTrafficReason;
  /** There is evidence for this app; false: "maybe". */
  certain: boolean;
  /** What is wrong: one sentence, ≤ 300 characters, no path, serial, IP address, token or query. */
  text: string;
  /** What to do: one sentence. */
  fix?: string;
  action?: NoTrafficAction;
  /** Name of the app it is about, when several run. */
  app?: string;
}

export const FAULT_CASES = ['error-500', 'unauthorized', 'timeout', 'offline', 'empty', 'null-fields', 'wrong-types', 'broken-json'] as const;
export type FaultCase = (typeof FAULT_CASES)[number];
export type FaultState = 'waiting' | 'testing' | 'ok' | 'error' | 'not-applicable' | 'not-called';

export interface FaultResult {
  state: FaultState;
  /** The request that got the bad answer. */
  exchangeId?: string;
  /** The app error it led to. */
  errorId?: string;
}

export interface FaultEndpoint {
  key: string;
  method: string;
  host: string;
  /** `routeTemplate`, no query values. */
  route: string;
  cases: Partial<Record<FaultCase, FaultResult>>;
}

export interface FaultRun {
  state: 'running' | 'done' | 'stopped';
  /** Hot restart before every case. */
  restart: boolean;
  startedAt: number;
  endpoints: FaultEndpoint[];
  /** The debugger has stopped the app: the check waits until it runs again. */
  appStopped?: true;
  /** CONTRACTS §27.2: only this app's requests get bad answers (`Exchange.app`). */
  app?: string;
  /** CONTRACTS §27.3: an agent started it; absent = the user. */
  by?: 'agent';
  /** Why it stopped by itself, e.g. the restart failed. One readable sentence. */
  problem?: string;
}

/** An endpoint the user can choose. */
export interface FaultCandidate {
  key: string;
  method: string;
  host: string;
  route: string;
  count: number;
  /** CONTRACTS §27.2: the app that called it last, when requests name one. */
  app?: string;
}

/** CONTRACTS §27.2: an app that is or was running with interception, as its requests name it (`Exchange.app`). */
export interface AppInfo {
  app: string;
  /** The package's name. */
  name: string;
  /** Readable ("macOS", "Pixel 9"), never a serial or UDID. */
  device: string;
  /** Opaque: the same for the same project on the same device. */
  place: string;
  running: boolean;
}
