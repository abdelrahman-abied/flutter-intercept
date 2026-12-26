export { InterceptProxy } from './intercept-proxy';
export { lanIPv4Addresses } from './lan';
export {
  matches,
  ruleFromExchange,
  compileMatcher,
  isInvalidMatcher,
  isSafeRegexSource,
  ruleProblem,
  RuleFromExchangeError,
  // v0.6.0 (CONTRACTS §12)
  pickSequenceStep,
  mapRemoteUrl,
  parseMapTarget,
  pathTemplate,
  routeTemplate,
  isIdSegment,
  MAX_BODY_REPLACEMENTS,
  // v0.7.0 (CONTRACTS §13.4)
  MAX_SCRIPT_BYTES,
  SCRIPT_TEMPLATE,
  // v0.10.0 (CONTRACTS §16.2)
  GRPC_ACTIONS,
  grpcApplicable,
  grpcMockProblem,
  // v0.11.0 (CONTRACTS §17)
  grpcEditProblem,
  GRPC_EDIT_MAX_BYTES,
  // v0.12.0 (CONTRACTS §18)
  GRPC_REWRITE_RESERVED,
  GRPC_TRAILER_RESERVED,
  targetsProxy,
  GRPC_STATUS_MESSAGE_MAX_BYTES,
  // v0.18.0 (CONTRACTS §26.6)
  MAX_MATCH_MESSAGE_CHARS,
  pausesWebSocketMessages,
  wsEditProblem,
  wsOutgoingProblem,
  WS_HOLD_MAX_BYTES,
  WS_SEND_MAX_BYTES,
  // v0.19.0 (CONTRACTS §27.1)
  WS_MOCK_LIMITS,
  wsMockProblem,
  wsMockRuleProblem,
} from './rules';
export type { PickedStep, StepAction } from './rules';
export { requestBodyHash, grpcMessageHash } from './replay';
export { parseUpstreamProxy, parseNoProxy } from './upstream-proxy';
export type { UpstreamProxyConfig } from './upstream-proxy';
// v0.8.0 (CONTRACTS §14)
export { parseHostPattern, parseHostPatterns, hostPatternProblem, matchesHostPattern } from './hosts';
export type { HostPattern, HostPatternProblem } from './hosts';
export { loadClientCertificate } from './intercept-proxy';
export { MAX_REPLAY_GAP_MS } from './replay-stream';
export { IDLE_SOCKET_TIMEOUT_MS } from './idle';
export { detectGraphql, graphqlOperationNames, scanOperations } from './graphql';
export type { GraphqlDetection, GraphqlOperationRef, GraphqlRequest } from './graphql';
export { diagnoseCors, isPreflight, isCorsRequest, preflightResponseHeaders, corsResponseHeaders } from './cors';
export type { CorsOptions } from './cors';
export { isBrowserInternal, BROWSER_SERVICE_HOSTS } from './browser';
export type { RuleFromExchangeErrorCode } from './rules';
export type {
  AgentView,
  Body,
  BodyEncoding,
  Exchange,
  ExchangeState,
  InterceptProxyOptions,
  Matcher,
  RequestEdit,
  ResponseEdit,
  Rule,
  RuleAction,
  FaultKind,
  Frame,
  GraphqlInfo,
  CorsInfo,
  MutateOp,
  SequenceStep,
  RewriteSpec,
  ReplayEntry,
  ReplayOptions,
  SendRequest,
  SourceInfo,
  StackFrame,
  Timings,
  ScriptRequest,
  ScriptResponse,
  ClientCertificate,
  LearnedPassthrough,
  LearnedPassthroughReason,
  GrpcInfo,
  GrpcPause,
  GrpcEdit,
  GrpcProxyCodec,
  GrpcScriptMessage,
  GrpcScriptStatus,
  HandlerFallback,
  HandlerRequest,
  HandlerResponse,
  RequestHandler,
  WsEdit,
  WsMockMessage,
  WsMockReply,
  WsOutgoing,
  WsPause,
} from './types';
// v0.10.0 (CONTRACTS §16.2)
export {
  GRPC_CODE_NAMES,
  GRPC_CONNECT_TIMEOUT_MS,
  GRPC_CONNECT_TIMEOUT_MAX_MS,
  isGrpcContentType,
  parseGrpcPath,
  parseGrpcTimeout,
  encodeGrpcMessage,
  decodeGrpcMessage,
  frameMessage,
  GRPC_BREAKER_EVENT,
  GRPC_BREAKER_WINDOW_MS,
  GRPC_HOOK_CAP_BYTES,
  GRPC_HELD_TOTAL_CAP_BYTES,
} from './grpc';
export type { GrpcBreakerEvent } from './grpc';
// CONTRACTS §19.4: the shared node-free metadata / limits module (also `@flutter-intercept/proxy/grpc-meta`)
export * as grpcMeta from './grpc-meta';
export { grpcCodeName, isLoopbackHostname, isThisMachine, mapTargetProblem, reservedGrpcMetadataProblem, scriptTemplate } from './grpc-meta';
// v0.13.0 (CONTRACTS §19.1)
export { grpcWebVariant, parseGrpcWebTrailers } from './grpc-web';
export type { GrpcWebVariant } from './grpc-web';
export type { GrpcSupport } from './silent';
export { NETWORK_PRESETS, NO_PROFILE, presetProfile, describeProfile } from './network';
export type { NetworkProfile, NetworkPreset, NetworkPresetId } from './network';
export { parseDartStack, pickAppFrame, toSourceInfo, FRAMEWORK_PACKAGES } from './source';
export { parsePath, formatPath, selectPath, applyOps } from './jsonpath';
export type { PathSegment } from './jsonpath';
