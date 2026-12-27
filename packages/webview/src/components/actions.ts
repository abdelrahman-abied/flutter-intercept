// Exchange actions shared by the detail pane and the traffic list's context menu.
import { useApp } from '../context';
import { clipName } from '../collections';
import { contentClassOf } from '../filter';
import type { Exchange, Rule, RuleAction, SnippetFormat } from '../protocol';
import type { MutateOp } from '@flutter-intercept/proxy/types';
import { canResend, describeMutateOp, exchangeById, grpcUnsendable, isOpenedId, SNIPPET_LABEL, snippetFormatsFor, unsendableBody } from '../state';
import { resend as resendExchange } from '../state/composer';
import { corsRuleFor, isNative, NATIVE_READ_ONLY, routeGlob } from '../coverage';
import { newId, splitUrl } from '../util';
import { isWsPattern } from '../ws';
import { isTunnel, TUNNEL_NO_ACTION } from '../connection';
import { expireTokenLabel } from '../scenarios';
import { GRPC_TUNNEL_NO_ACTION, grpcPath, isGrpc, isGrpcTunnel } from '../grpc';
import type { MenuItem } from './bits';

export interface ExchangeActions {
  copy: (format: SnippetFormat) => void;
  resend: () => void;
  editAndResend: () => void;
  openSource: (frame?: number) => void;
  createRule: (kind: RuleAction['kind']) => void;
  /** CONTRACTS §10.5: a mutate rule for this route, inserted first by the host. */
  /** `valueJson` = the user's literal JSON text for `set` (byte-exact on hosts that support it). */
  mutateField: (path: string, op: MutateOp['op'], value?: unknown, valueJson?: string) => void;
  pickModel: () => void;
  openViolation: (index: number) => void;
  generateModel: () => void;
  generateFixture: () => void;
  copyItems: MenuItem[];
  generateItems: MenuItem[];
  /** Everything, for the list's context menu. */
  menuItems: MenuItem[];
  resendDisabled?: string; // reason when "Resend" can't be used
  /** Why each intercept action can't be used for this exchange (absent = it can). */
  off: { mock?: string; block?: string; breakpoint?: string; edit?: string; generate?: string; copy?: string; expire?: string; rules?: string };
  /** CONTRACTS §18: open the rule editor on a new rewrite / script / map remote rule for this route (unsaved). */
  newRule: (kind: TemplateKind) => void;
  /** The "Rewrite / Script / Map remote for this…" menu items. */
  ruleItems: MenuItem[];
  /** CONTRACTS §11.3: insert a dev-only `cors` rule for this route FIRST (undoable); credentials only if asked. */
  addCorsRule: (credentials: boolean) => void;
  /** CONTRACTS §12.3 preset: the next `count` requests to `url` get 401 token_expired, then pass through. */
  expireToken: (url: string, count: number) => void;
  /** CONTRACTS §25.5: diff a resent request with the one it came from; absent when that one is no longer listed. */
  compareWithOriginal?: () => void;
}

/** CONTRACTS §27.1: what "Mock this" makes of a WebSocket. */
export const MOCK_WS_TITLE = 'A mock that answers this WebSocket like the recorded server did: its first messages, then a reply per message of the app';
const WS_NO_RESEND = 'A WebSocket connection can\'t be resent';

/** CONTRACTS §16.2 / §16.5 / §18: what doesn't apply to a gRPC call, and why. */
export const GRPC_OFF = {
  generate: 'Dart models and test fixtures are generated from JSON HTTP responses — not gRPC calls',
  expire: 'The Expire token preset answers HTTP 401 — for gRPC, mock the call with UNAUTHENTICATED instead',
} as const;

/** Why "Mock this" / "Block this" / … can't be used for `ex` (native exchanges are read-only). */
export function interceptOff(ex: Exchange): ExchangeActions['off'] {
  if (isNative(ex)) {
    return { mock: NATIVE_READ_ONLY, block: NATIVE_READ_ONLY, breakpoint: NATIVE_READ_ONLY, edit: NATIVE_READ_ONLY, generate: NATIVE_READ_ONLY, expire: NATIVE_READ_ONLY, rules: NATIVE_READ_ONLY };
  }
  // CONTRACTS §16.5: an undecrypted gRPC tunnel, like any tunnel — only Block applies.
  if (isGrpcTunnel(ex)) {
    const t = GRPC_TUNNEL_NO_ACTION;
    return { mock: t, breakpoint: t, edit: t, generate: t, copy: t, expire: t, rules: t };
  }
  // A gRPC call: every rule (mock → grpcMock) and resend apply (§18); snippets, generators and the preset don't.
  // CONTRACTS §27.5: gRPC-Web too.
  if (isGrpc(ex)) return canResend(ex) ? { ...GRPC_OFF } : { ...GRPC_OFF, edit: 'Wait until the call has finished' };
  // CONTRACTS §14.2: a TLS passthrough tunnel has no request to mock, pause, copy or resend — only Block applies.
  if (isTunnel(ex)) {
    return { mock: TUNNEL_NO_ACTION, breakpoint: TUNNEL_NO_ACTION, edit: TUNNEL_NO_ACTION, generate: TUNNEL_NO_ACTION, copy: TUNNEL_NO_ACTION, expire: TUNNEL_NO_ACTION, rules: TUNNEL_NO_ACTION };
  }
  const off: ExchangeActions['off'] = {};
  if (ex.kind === 'websocket') {
    if (!isWsPattern(ex.url)) off.mock = 'Its address doesn\'t start with ws:// or wss://, which a WebSocket mock needs';
    off.edit = WS_NO_RESEND;
    off.rules = 'Rewrite, script and map remote rules are for HTTP requests and gRPC calls — not WebSocket connections';
  } else if (!canResend(ex)) {
    off.edit = 'Wait until the exchange has finished';
  }
  return off;
}

/** Why "Generate Dart model" can't be used for `ex`, if it can't. */
export function generateModelDisabled(ex: Exchange): string | undefined {
  if (ex.status === undefined) return 'No response to generate a model from';
  if (contentClassOf(ex) !== 'json') return 'The response is not JSON';
  return undefined;
}

/** Why "Generate test fixture" can't be used for `ex`, if it can't. */
export function generateFixtureDisabled(ex: Exchange): string | undefined {
  return ex.status === undefined ? 'No response to build a fixture from' : undefined;
}

/** "GET /users/42" (path without the query) for notices. */
export function routeLabel(ex: Pick<Exchange, 'method' | 'url'>): string {
  return `${ex.method} ${splitUrl(ex.url).path.split('?')[0] || '/'}`;
}

/** The same for a menu or a chip: "GET /v1/me", clipped. */
export const shortRouteLabel = (ex: Pick<Exchange, 'method' | 'url'>): string => clipName(routeLabel(ex), 48);

const COMPARE_OFF = 'This connection was passed through without decryption: there is no request to compare';

export function useExchangeActions(ex: Exchange): ExchangeActions {
  const { state, dispatch, post } = useApp();
  const off = interceptOff(ex);
  const copy = (format: SnippetFormat) => {
    if (off.copy) return;
    post({ type: 'copySnippet', id: ex.id, format });
    dispatch({ type: 'notice', text: `Copied as ${SNIPPET_LABEL[format]}`, short: true });
  };
  const resendDisabled = isNative(ex)
    ? NATIVE_READ_ONLY
    : isGrpcTunnel(ex)
      ? GRPC_TUNNEL_NO_ACTION
    : isGrpc(ex)
      ? (!canResend(ex) ? 'Wait until the call has finished'
        : grpcUnsendable(ex) ? `${grpcUnsendable(ex)} Use “Edit and resend”.` : undefined)
    : isTunnel(ex)
      ? TUNNEL_NO_ACTION
    : ex.kind === 'websocket'
      ? WS_NO_RESEND
      : !canResend(ex)
    ? 'Wait until the exchange has finished'
    : unsendableBody(ex)
      ? 'The original body is binary or truncated — use “Edit and resend”'
      : undefined;
  const resend = () => resendExchange(ex, state, post, (p) => dispatch({ type: 'notice', ...p })); // its body may still be on the way (CONTRACTS §26.10)
  const editAndResend = () => dispatch({ type: 'openComposer', id: ex.id });
  const openSource = (frame?: number) => {
    const f = frame ?? ex.source?.appFrame;
    post(f === undefined ? { type: 'openSource', id: ex.id } : { type: 'openSource', id: ex.id, frame: f });
  };
  const createRule = (requested: RuleAction['kind']) => {
    if (isNative(ex) || (requested !== 'block' && isTunnel(ex))) return;
    // CONTRACTS §16.4 / §27.1: "Mock this" on a gRPC call or a WebSocket makes a mock with what was recorded of it.
    const kind = requested !== 'mock' ? requested : isGrpc(ex) ? 'grpcMock' : ex.kind === 'websocket' ? 'wsMock' : 'mock';
    dispatch({ type: 'awaitRule', kind });
    post({ type: 'createRuleFromExchange', id: ex.id, action: kind });
  };
  const mutateField = (path: string, op: MutateOp['op'], value?: unknown, valueJson?: string) => {
    const what = describeMutateOp(op === 'set' ? { path, op, value, valueJson } : { path, op });
    dispatch({ type: 'awaitRule', kind: 'mutate', label: `${what} in the next ${routeLabel(ex)} responses.` });
    // `value` stays for hosts that predate `valueJson`.
    post(op === 'set'
      ? { type: 'mutateField', id: ex.id, path, op, value, ...(valueJson !== undefined ? { valueJson } : {}) }
      : { type: 'mutateField', id: ex.id, path, op });
  };
  const pickModel = () => post({ type: 'pickModel', id: ex.id });
  const openViolation = (index: number) => post({ type: 'openViolation', id: ex.id, index });
  const generateModel = () => {
    post({ type: 'generateModel', id: ex.id });
    dispatch({ type: 'notice', text: `Generating a Dart model from the recorded ${routeLabel(ex)} responses — it opens in a new editor.`, short: true });
  };
  const generateFixture = () => {
    post({ type: 'generateFixture', id: ex.id });
    dispatch({ type: 'notice', text: `Generating a test fixture for ${routeLabel(ex)} — the JSON and the test open in new editors.`, short: true });
  };
  const addCorsRule = (credentials: boolean) => {
    const rule = corsRuleFor(ex, { credentials });
    if (!rule) return;
    const rules = [rule, ...state.rules];
    const origin = rule.action.kind === 'cors' ? rule.action.allowOrigin : '';
    dispatch({
      type: 'setRules', rules, undoable: true,
      notice: `CORS rule added first: ${origin} may read ${routeGlob(ex.url)} responses, ` +
        `credentials ${credentials ? 'ON (cookies included)' : 'off'} — development only, the server is not fixed.`,
    });
    post({ type: 'setRules', rules });
  };
  const expireToken = (url: string, count: number) => {
    if (off.expire) return;
    dispatch({ type: 'awaitRule', kind: 'sequence', label: expireTokenLabel(url, count) });
    post({ type: 'expireToken', url, count });
  };
  const modelOff = off.generate ?? generateModelDisabled(ex);
  const fixtureOff = off.generate ?? generateFixtureDisabled(ex);
  const copyItems: MenuItem[] = snippetFormatsFor(ex).map((f) => ({
    label: `Copy as ${SNIPPET_LABEL[f]}`, onSelect: () => copy(f), ...(off.copy ? { disabled: true, title: off.copy } : {}),
  }));
  // CONTRACTS §28.3: shown first, copied from there.
  copyItems.push({
    label: 'Report…', separatorBefore: copyItems.length > 0, disabled: isTunnel(ex), title: isTunnel(ex) ? off.copy : 'A text for a colleague: the request, its answer and the app errors it caused. You read it first.',
    onSelect: () => {
      dispatch({ type: 'reportAsked', id: ex.id, label: shortRouteLabel(ex), at: Date.now() });
      post({ type: 'makeReport', id: ex.id });
    },
  });
  const generateItems: MenuItem[] = [
    { label: 'Generate Dart model', onSelect: generateModel, disabled: !!modelOff, title: modelOff ?? 'Dart model classes from every recorded response of this route' },
    { label: 'Generate test fixture', onSelect: generateFixture, disabled: !!fixtureOff, title: fixtureOff ?? 'A JSON fixture and a test that mocks this request' },
  ];
  const newRule = (kind: TemplateKind) => {
    if (off.rules) return;
    dispatch({ type: 'newRuleFrom', rule: ruleTemplateFor(ex, kind) });
  };
  const ruleItems: MenuItem[] = (Object.keys(TEMPLATE_LABEL) as TemplateKind[]).map((k) => {
    return { label: TEMPLATE_LABEL[k], onSelect: () => newRule(k), ...(off.rules ? { disabled: true, title: off.rules } : { title: TEMPLATE_TITLE[k] }) };
  });
  // CONTRACTS §25.5: the older one is the left side of the diff.
  const compare = (a: string, b: string) => post({ type: 'compareExchanges', a, b });
  const original = isTunnel(ex) ? undefined : exchangeById(state, ex.resentFrom);
  const compareWithOriginal = original && (() => compare(original.id, ex.id));
  const picked = exchangeById(state, state.compareId);
  const compareOff = isTunnel(ex) ? COMPARE_OFF : undefined;
  const compareItems: MenuItem[] = [
    ...(picked && picked.id !== ex.id ? [{
      label: `Compare with “${shortRouteLabel(picked)}”`, disabled: !!compareOff, title: compareOff ?? 'Open both in the editor\'s diff (secrets are redacted)',
      onSelect: () => { compare(picked.id, ex.id); dispatch({ type: 'selectForCompare' }); },
    }] : []),
    ...(picked?.id !== ex.id ? [{
      label: 'Select for compare', disabled: !!compareOff, title: compareOff ?? 'Then choose “Compare with …” in the menu of another request',
      onSelect: () => dispatch({ type: 'selectForCompare', id: ex.id }),
    }] : []),
    ...(picked ? [{ label: 'Cancel compare', title: `Forget ${shortRouteLabel(picked)}`, onSelect: () => dispatch({ type: 'selectForCompare' }) }] : []),
    ...(compareWithOriginal ? [{ label: 'Compare with original', title: 'Open this request and the one it was resent from in the editor\'s diff', onSelect: compareWithOriginal }] : []),
  ];
  const mock: MenuItem = { label: 'Mock this', onSelect: () => createRule('mock'), separatorBefore: true, disabled: !!off.mock, title: off.mock ?? (ex.kind === 'websocket' ? MOCK_WS_TITLE : undefined) };
  const last: MenuItem[] = [
    { ...compareItems[0], separatorBefore: true },
    ...compareItems.slice(1),
    { ...generateItems[0], separatorBefore: true },
    generateItems[1],
  ];
  // CONTRACTS §26.7: what works on a request from a file.
  const menuItems: MenuItem[] = isOpenedId(ex.id) ? [
    ...copyItems,
    { label: 'Edit and send…', onSelect: editAndResend, disabled: !!off.edit, title: off.edit, separatorBefore: true },
    mock,
    ...last,
  ] : [
    ...copyItems,
    { label: 'Resend', onSelect: resend, disabled: !!resendDisabled, title: resendDisabled, separatorBefore: true },
    { label: 'Edit and resend…', onSelect: editAndResend, disabled: !!off.edit, title: off.edit },
    ...(ex.source ? [{ label: 'Open source', onSelect: () => openSource(), separatorBefore: true }] : []),
    mock,
    { label: 'Block this', onSelect: () => createRule('block'), disabled: !!off.block, title: off.block },
    { label: 'Break on this', onSelect: () => createRule('breakpoint'), disabled: !!off.breakpoint, title: off.breakpoint },
    ...ruleItems,
    ...last,
  ];
  return {
    copy, resend, editAndResend, openSource, createRule, mutateField, pickModel, openViolation, generateModel, generateFixture,
    copyItems, generateItems, menuItems, resendDisabled, off, addCorsRule, expireToken, newRule, ruleItems, compareWithOriginal,
  };
}

export type TemplateKind = 'rewrite' | 'script' | 'mapRemote';
export const TEMPLATE_LABEL: Record<TemplateKind, string> = {
  rewrite: 'Rewrite this…', script: 'Script for this…', mapRemote: 'Map this to another server…',
};
const TEMPLATE_TITLE: Record<TemplateKind, string> = {
  rewrite: 'A new rewrite rule for this route (headers, trailers, body text) — opens in the rule editor, unsaved',
  script: 'A new script rule for this route — opens in the rule editor, unsaved',
  mapRemote: 'A new Map Remote rule sending this route to another server — opens in the rule editor, unsaved',
};

/** A new rule for `ex`'s route (gRPC: exactly this method) with an empty action of `kind`, for the editor to fill. */
export function ruleTemplateFor(ex: Exchange, kind: TemplateKind): Rule {
  const grpc = isGrpc(ex);
  const url = grpc ? ex.url.split(/[?#]/)[0] : routeGlob(ex.url);
  const action: Rule['action'] = kind === 'rewrite' ? { kind: 'rewrite' } : kind === 'script' ? { kind: 'script', code: '' } : { kind: 'mapRemote', to: '' };
  const what = kind === 'rewrite' ? 'Rewrite' : kind === 'script' ? 'Script' : 'Map';
  return {
    id: newId('rule'), enabled: true, name: `${what} ${grpc ? grpcPath(ex) : routeLabel(ex)}`,
    match: { method: ex.method, url }, action,
  };
}
