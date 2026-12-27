/**
 * The webview's messages (CONTRACTS §4 ViewMsg), one handler per type (QUALITY-1 Q3: replaces the controller's switch).
 * Each handler validates its message, acts through the controller and answers on `reply`; a throw becomes an `error`
 * message (InterceptController.handle). Host obligations per message are documented on InterceptController.
 */
import type { Exchange, Rule, SendRequest, WsEdit } from '@flutter-intercept/proxy';
// REVIEW-14 #5: the proxy's own key format (`[v6]:port`); the subpath doesn't load the proxy (PERF-1 #1).
import { learnedKeyOf } from '@flutter-intercept/proxy/learned-meta';
import { ruleFromExchange, wsEditProblem } from '@flutter-intercept/proxy/rules';
import { SNIPPET_FORMATS } from '../codegen/snippets';
import { HOST_ACTIONS } from '../debug/noTraffic';
import { scriptFileOf, scriptTemplate } from '../rules/scriptFile';
import type { InterceptController, Sink } from './controller';
import {
  CERT_FILE_ROLES,
  CERT_TOKEN_EXPIRED,
  CERT_TOKEN_RE,
  CLIENT_CERT_UI_MISSING,
  MAX_CERT_HOST_CHARS,
  MAX_CERT_PASSPHRASE_CHARS,
  MAX_CERT_TOKENS,
  type ClientCertUi,
} from './clientCertUi';
import { grpcMockRuleFromExchange, grpcResendMessages, resolveGrpcEdit, resolveSendGrpc } from './grpcHost';
import type { ViewMsg } from './protocol';
import { LINK_ID, SNAPSHOT_NAME, STORE_LIMITS } from '../mocks/types';
import { SnapshotCancelled } from '../mocks/core';
import { isOpenedId } from '../opened';
import { checkBodyFile, checkId, checkRuleId, checkScriptFile, fail, isInt, isObj, MAX_BODY_FILE_BYTES, MAX_SCRIPT_BYTES, onlyKeys, sanitizeGrpcSendHeaders, validateBodyIds, validateBodyTarget, validateBodySearch, validateComparePair, validateEdit, validateErrorSource, validateFaultRun, validateRule, validateSendDraft, validateWsOutgoing } from './validate';
import { contractSummary, heldMessage, needsOwnCertificate, readOnlyReason, recordingSummary, RULE_KINDS, ruleFromExchangeErrorMessage, snippetFor, tunnelBlockRule, uiExchange, wsMessageKey } from './views';

/** A host name (or IP literal) as the proxy keys learned passthrough entries (`host:port`). */
const LEARNED_HOST = /^[a-z0-9._\-:[\]]{1,260}$/i;

function certUiOrThrow(c: InterceptController): ClientCertUi {
  if (!c.deps.clientCertUi) throw new Error(CLIENT_CERT_UI_MISSING);
  return c.deps.clientCertUi;
}

function checkCertToken(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !CERT_TOKEN_RE.test(v)) fail('addClientCertificate', `${field} must be a file token from chooseClientCertificateFile`);
  return v;
}

/** One handler per ViewMsg type. */
export type ViewHandlers = { [K in ViewMsg['type']]: (msg: Extract<ViewMsg, { type: K }>, reply: Sink) => Promise<void> | void };

export function createViewHandlers(c: InterceptController): ViewHandlers {
  return {
    ready: async (msg, reply) => {
      c.readyCount++;
      c.resetCollectionViews(reply); // CONTRACTS §21.8: the panel asks again for what it opens
      c.forgetSearch(reply);
      c.flush();
      c.send(reply, c.snapshot());
      c.sendAppErrors(reply); // CONTRACTS §26.4
      c.sendApps(reply); // CONTRACTS §27.2
      const current = c.deps.host.getExchanges();
      const results = current.flatMap((e) => {
        const r = c.contractResults.get(e.id);
        return r ? [contractSummary(r)] : [];
      });
      if (results.length) c.send(reply, { type: 'contract', results });
      for (const e of current) c.maybeCheck(e);
      c.sendAuthFlows(reply);
      c.sendTrafficIssues(reply); // CONTRACTS §25.4
      c.sendFaultRun(reply); // CONTRACTS §26.9
      c.sendOpenedTraffic(reply); // CONTRACTS §26.7: up to 500 requests now, the rest in parts
      if (c.deps.recordings) {
        try {
          c.send(reply, { type: 'recordings', recordings: (await c.deps.recordings.list()).map(recordingSummary) });
        } catch (e) {
          c.deps.log?.(`listing recordings failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return;
    },
    resume: async (msg, reply) => {
      // CONTRACTS §17.2: a paused gRPC call takes a GrpcEdit
      const id = liveId(checkId(msg.id, 'resume'), "can't be resumed");
      const ex = c.exchange(id);
      if (ex?.kind === 'grpc' && ex.grpcPause) {
        c.deps.host.resume(id, resolveGrpcEdit(ex, msg.edit, c.deps.grpc));
        return;
      }
      // CONTRACTS §26.6: a held WebSocket message; `at` names it, so a decision that comes too late never hits the next one
      if (ex?.kind === 'websocket') {
        const edit = wsEdit(msg.edit);
        c.deps.host.resume(id, edit);
        // too late: this panel waits for an answer, and the change it missed may have reached it before its click
        if (edit?.at && heldMessage(ex) !== wsMessageKey(edit.at)) c.send(reply, { type: 'exchange', exchange: uiExchange(c.exchange(id) ?? ex) });
        return;
      }
      const phase = ex?.state === 'paused-request' ? 'request' : ex?.state === 'paused-response' ? 'response' : undefined;
      c.deps.host.resume(id, validateEdit(msg.edit, phase));
      return;
    },
    abort: async (msg, reply) => {
      c.deps.host.abort(liveId(checkId(msg.id, 'abort'), "can't be aborted"));
      return;
    },
    setRules: async (msg, reply) => {
      c.applyRules(msg.rules);
      return;
    },
    clear: async (msg, reply) => {
      c.clear();
      return;
    },
    setInterceptEnabled: async (msg, reply) => {
      if (typeof msg.enabled !== 'boolean') fail('setInterceptEnabled', 'enabled must be a boolean');
      await c.deps.setEnabled(msg.enabled);
      c.broadcastStatus();
      return;
    },
    createRuleFromExchange: async (msg, reply) => {
      if (!RULE_KINDS.has(msg.action)) fail('createRuleFromExchange', `unknown rule action ${JSON.stringify(msg.action)}`);
      const id = checkId(msg.id, 'createRuleFromExchange');
      const ex = c.exchangeOrThrow(id);
      const ro = readOnlyReason(ex);
      if (ro) throw new Error(`Can't create a rule from this request: ${ro}.`);
      // CONTRACTS §27.1: the mock of a WebSocket is a server; §26.6: a breakpoint made from one pauses its messages
      const action = ex.kind === 'websocket' && msg.action === 'mock' ? 'wsMock' : msg.action;
      if (action === 'wsMock' && ex.kind !== 'websocket') throw new Error("Can't create a WebSocket mock from this request: it isn't a WebSocket connection.");
      if (ex.kind === 'tunnel' && action !== 'block') {
        const what = action === 'mock' ? 'a mock' : action === 'grpcMock' ? 'a gRPC mock' : 'a breakpoint';
        throw new Error(
          ex.grpcTunnel
            ? "Can't mock or pause this gRPC connection: it is TLS that isn't decrypted, so it can only be blocked (or failed with a fault rule). Add the host to flutterIntercept.grpc.decryptHosts if the app trusts the Flutter Intercept CA in debug."
            : needsOwnCertificate(ex)
              ? `Can't create ${what} rule from this connection: the server asks for the app's own client certificate, so it is passed through without decryption and can only be blocked (or failed with a fault rule). Add the certificate (Add client certificate…) to decrypt it.`
              : `Can't create ${what} rule from a passed-through TLS connection: it isn't decrypted, so it can only be blocked (or failed with a fault rule). Remove the host from flutterIntercept.tlsPassthrough to mock it.`,
        );
      }
      // CONTRACTS §16.2 / §17.2: gRPC calls get gRPC mocks, blocks and breakpoints; HTTP mocks don't apply to them.
      if (ex.kind === 'grpc' && action === 'mock') {
        throw new Error("Can't create an HTTP mock rule from a gRPC call: use a gRPC mock instead.");
      }
      if (action === 'grpcMock' && ex.kind !== 'grpc') throw new Error("Can't create a gRPC mock from this request: it isn't a gRPC call.");
      let rule: Rule;
      const notes: string[] = [];
      try {
        rule = validateRule(
          ex.kind === 'tunnel'
            ? tunnelBlockRule(ex, c.newRuleId())
            : action === 'grpcMock'
              ? grpcMockRuleFromExchange(ex, c.newRuleId(), c.deps.grpc)
              : ruleFromExchange(ex, action, c.newRuleId(), (text) => notes.push(text)),
        );
      } catch (e) {
        throw new Error(ruleFromExchangeErrorMessage(e, action === 'grpcMock' ? 'gRPC mock' : action === 'wsMock' ? 'WebSocket mock' : action));
      }
      c.applyRules([rule, ...c.deps.host.getRules()], { to: reply, notes });
      return;
    },
    send: async (msg, reply) => {
      const web = typeof msg.resentFrom === 'string' && !!c.exchange(msg.resentFrom)?.grpc?.web;
      let request = validateSendDraft(msg.request, web);
      if (msg.resentFrom !== undefined) {
        const fromId = checkId(msg.resentFrom, 'send');
        const from = c.exchange(fromId);
        // REVIEW-12 #4: without its record the LAN check can't be made: refuse
        if (!from) throw new Error(isOpenedId(fromId) ? "Can't resend this request: its file is no longer open." : "Can't resend this request: its recorded exchange is no longer available (cleared or evicted).");
        const ro = from && readOnlyReason(from);
        if (ro) throw new Error(`Can't resend this request: ${ro}.`);
        if (from?.kind === 'tunnel') throw new Error("Can't resend a passed-through TLS connection: its request was never decrypted.");
        // CONTRACTS §18.4: resending a gRPC call unchanged sends its recorded request messages
        if (from?.kind === 'grpc' && !request.grpc) {
          try {
            request = { ...request, grpc: { messages: grpcResendMessages(from) }, ...(request.headers ? { headers: sanitizeGrpcSendHeaders(request.headers) } : {}) };
          } catch (e) {
            throw new Error(`Can't resend this gRPC call: ${(e as Error).message}.`);
          }
        }
        // CONTRACTS §27.5: the proxy knows a gRPC-Web call by the original's record, and has none of an opened file's call
        if (web && request.grpc && isOpenedId(fromId)) {
          request = { ...request, headers: { ...request.headers, 'content-type': `application/grpc-web${from.grpc?.web === 'text' ? '-text' : ''}+proto` } };
        }
      }
      if (request.grpc) {
        if (request.body !== undefined) throw new Error('A gRPC call has no body.');
        request = { ...request, grpc: resolveSendGrpc(request.url, request.grpc, c.deps.grpc, web) };
      }
      if (!c.deps.host.send) throw new Error('This proxy build cannot send requests.');
      // CONTRACTS §26.7: live traffic never refers to a request of an opened file; the proxy doesn't know it either
      const live = msg.resentFrom && !isOpenedId(msg.resentFrom) ? { resentFrom: msg.resentFrom } : {};
      const { id } = await c.deps.host.send({ ...(request as SendRequest), initiator: 'editor', ...live });
      c.send(reply, { type: 'sent', id });
      return;
    },
    openSource: async (msg, reply) => {
      const ex = c.exchangeOrThrow(checkId(msg.id, 'openSource'));
      const frames = ex.source?.frames ?? [];
      if (!frames.length) {
        throw new Error(
          ex.initiator
            ? 'No source for this request: it was sent from the editor or an agent, not by the app.'
            : 'No source for this request: its stack trace has not arrived (source capture may be off, or the app was launched before it was turned on).',
        );
      }
      const frame = msg.frame ?? ex.source?.appFrame;
      if (frame === undefined) throw new Error('No app call site was found in this request\'s stack trace. Pick a frame to open.');
      if (!isInt(frame, 0, frames.length - 1)) fail('openSource', `frame must be an index 0–${frames.length - 1}`);
      if (!c.deps.openSource) throw new Error('Opening source is not available in this editor.');
      await c.deps.openSource(ex, frame);
      return;
    },
    copySnippet: async (msg, reply) => {
      if (!SNIPPET_FORMATS.includes(msg.format)) fail('copySnippet', `unknown format ${JSON.stringify(msg.format)}`);
      const ex = c.exchangeOrThrow(checkId(msg.id, 'copySnippet'));
      if (!c.deps.copyToClipboard) throw new Error('Copying is not available in this editor.');
      // The user's own clipboard: unredacted (CONTRACTS §9.3).
      await c.deps.copyToClipboard(snippetFor(ex, msg.format, { grpc: c.deps.grpc, projectRoot: c.deps.projectRoot?.() }));
      return;
    },
    setNetworkProfile: async (msg, reply) => {
      c.setNetworkProfile(msg.profile);
      return;
    },
    pickModel: async (msg, reply) => {
      // The choice is for the app's route and its next answers; opened traffic isn't checked.
      await c.pickModel(c.exchangeOrThrow(liveId(checkId(msg.id, 'pickModel'), "isn't checked against a model")));
      return;
    },
    openViolation: async (msg, reply) => {
      const id = liveId(checkId(msg.id, 'openViolation'), "isn't checked against a model");
      const r = c.contractResults.get(id);
      if (!r) throw new Error('This request has no contract check result (yet).');
      if (!isInt(msg.index, 0, Math.max(0, r.violations.length - 1)) || !r.violations.length) fail('openViolation', 'index is out of range');
      const v = r.violations[msg.index];
      if (!v.file) throw new Error(`The source file of model ${v.model} is unknown.`);
      if (!c.deps.openLocation) throw new Error('Opening files is not available in this editor.');
      await c.deps.openLocation(v.file, v.line ?? 1);
      return;
    },
    mutateField: async (msg, reply) => {
      c.mutateField(c.exchangeOrThrow(checkId(msg.id, 'mutateField')), msg);
      return;
    },
    generateModel: async (msg, reply) => {
      await c.generateModel(c.exchangeOrThrow(checkId(msg.id, 'generateModel')));
      return;
    },
    // ---- CONTRACTS §12.7
    generateFixture: async (msg, reply) => {
      await c.generateFixture(c.exchangeOrThrow(checkId(msg.id, 'generateFixture')));
      return;
    },
    shareRule: async (msg, reply) => {
      if (typeof msg.shared !== 'boolean') fail('shareRule', 'shared must be a boolean');
      await c.shareRule(checkId(msg.id, 'shareRule'), msg.shared);
      return;
    },
    approveSharedRules: async (msg, reply) => {
      await c.approveSharedRules();
      return;
    },
    openSharedRules: async (msg, reply) => {
      if (!c.deps.openSharedRules) throw new Error('Shared rules need a workspace folder (.vscode/flutter-intercept.json).');
      await c.deps.openSharedRules();
      return;
    },
    openBodyFile: async (msg, reply) => {
      const p = checkBodyFile(msg.path, 'openBodyFile', 'path');
      let create: { content: string } | undefined;
      if (msg.create !== undefined) {
        if (!isObj(msg.create)) fail('openBodyFile', 'create must be an object {content}');
        onlyKeys(msg.create, ['content'], 'openBodyFile.create');
        const content = msg.create.content;
        if (typeof content !== 'string') fail('openBodyFile', 'create.content must be a string');
        if (Buffer.byteLength(content, 'utf8') > MAX_BODY_FILE_BYTES) fail('openBodyFile', 'create.content must be at most 5 MB');
        create = { content };
      }
      const ruleId = checkRuleId(msg.ruleId, 'openBodyFile');
      if (!c.deps.openBodyFile) throw new Error('Opening body files is not available in this editor.');
      await c.deps.openBodyFile(p, create, ruleId);
      return;
    },
    saveRecording: async (msg, reply) => {
      await c.saveRecording(msg);
      return;
    },
    replayRecording: async (msg, reply) => {
      await c.replayRecording(msg.id === undefined ? undefined : checkId(msg.id, 'replayRecording'), msg.fallback);
      return;
    },
    diffRecordings: async (msg, reply) => {
      const { recordings } = c.recordingsOrThrow();
      if (!c.deps.openDiff) throw new Error('Comparing recordings is not available in this editor.');
      const a = checkId(msg.a, 'diffRecordings');
      const b = checkId(msg.b, 'diffRecordings');
      if (a === b) fail('diffRecordings', 'pick two different recordings');
      const [ra, rb] = await Promise.all([recordings.load(a), recordings.load(b)]);
      await c.deps.openDiff(ra, rb);
      return;
    },
    deleteRecording: async (msg, reply) => {
      await c.deleteRecording(checkId(msg.id, 'deleteRecording'));
      return;
    },
    // ---- CONTRACTS §13.7
    expireToken: async (msg, reply) => {
      c.expireToken(msg.url, msg.count);
      return;
    },
    export: async (msg, reply) => {
      const file = await c.exportTraffic(msg.format, msg.ids);
      if (file) c.send(reply, { type: 'exported', format: msg.format, path: file });
      return;
    },
    openScriptFile: async (msg, reply) => {
      const p = checkScriptFile(msg.path, 'openScriptFile', 'path');
      const ruleId = checkRuleId(msg.ruleId, 'openScriptFile');
      let create: { content: string } | undefined;
      if (msg.create !== undefined) {
        if (!isObj(msg.create)) fail('openScriptFile', 'create must be an object {content}');
        onlyKeys(msg.create, ['content'], 'openScriptFile.create');
        const content = msg.create.content;
        if (typeof content !== 'string') fail('openScriptFile', 'create.content must be a string');
        if (Buffer.byteLength(content, 'utf8') > MAX_SCRIPT_BYTES) fail('openScriptFile', 'create.content must be at most 256 KB');
        // Empty content: the starter template, naming the rule that uses this file (if one does).
        const owner = c.deps.host.getRules().find((r) => (ruleId !== undefined ? r.id === ruleId : scriptFileOf(r) === p));
        create = { content: content.trim() ? content : scriptTemplate(owner) };
      }
      if (!c.deps.openScriptFile) throw new Error('Opening script files is not available in this editor.');
      await c.deps.openScriptFile(p, create, ruleId);
      return;
    },
    // ---- CONTRACTS §16.4
    openInNewWindow: async (msg, reply) => {
      if (!c.deps.openInNewWindow) throw new Error('Opening the traffic view in a new window is not available in this editor.');
      await c.deps.openInNewWindow();
      return;
    },
    decodeGrpc: async (msg, reply) => {
      const id = checkId(msg.id, 'decodeGrpc');
      c.send(reply, { type: 'grpcDecoded', id, decoded: c.decodeGrpc(id) });
      return;
    },
    // ---- CONTRACTS §20.3 (never a path or the passphrase in a reply or a log line)
    chooseClientCertificateFile: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'role'], 'chooseClientCertificateFile');
      if (!CERT_FILE_ROLES.includes(msg.role)) fail('chooseClientCertificateFile', 'role must be "pfx", "cert" or "key"');
      const ui = certUiOrThrow(c);
      let file: { token: string; name: string } | undefined;
      try {
        file = await ui.choose(msg.role);
      } catch (e) {
        c.send(reply, { type: 'clientCertificateFile', role: msg.role, problem: e instanceof Error ? e.message : String(e) });
        return;
      }
      if (!file) {
        c.send(reply, { type: 'clientCertificateFile', role: msg.role });
        return;
      }
      // The token is bound to this view (CONTRACTS §20.3).
      let mine = c.certTokens.get(reply);
      if (!mine) c.certTokens.set(reply, (mine = new Set()));
      mine.add(file.token);
      while (mine.size > MAX_CERT_TOKENS) mine.delete(mine.values().next().value as string);
      c.send(reply, { type: 'clientCertificateFile', role: msg.role, file: { token: file.token, name: file.name } });
    },
    addClientCertificate: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'host', 'pfx', 'cert', 'key', 'passphrase'], 'addClientCertificate');
      if (typeof msg.host !== 'string' || msg.host.length > MAX_CERT_HOST_CHARS) fail('addClientCertificate', 'host must be a host name pattern');
      const pfx = checkCertToken(msg.pfx, 'pfx');
      const cert = checkCertToken(msg.cert, 'cert');
      const key = checkCertToken(msg.key, 'key');
      if (msg.passphrase !== undefined && (typeof msg.passphrase !== 'string' || msg.passphrase.length > MAX_CERT_PASSPHRASE_CHARS)) {
        fail('addClientCertificate', `passphrase must be a string of at most ${MAX_CERT_PASSPHRASE_CHARS} characters`);
      }
      const ui = certUiOrThrow(c);
      const host = msg.host;
      const mine = c.certTokens.get(reply);
      const tokens = [pfx, cert, key].filter((t): t is string => t !== undefined);
      if (tokens.some((t) => !mine?.has(t))) {
        c.send(reply, { type: 'clientCertificateSaved', host, problem: CERT_TOKEN_EXPIRED });
        return;
      }
      let problem: string | undefined;
      try {
        ({ problem } = await ui.add({ host, ...(pfx ? { pfx } : {}), ...(cert ? { cert } : {}), ...(key ? { key } : {}), ...(msg.passphrase ? { passphrase: msg.passphrase } : {}) }));
      } catch (e) {
        problem = e instanceof Error ? e.message : String(e);
      }
      if (!problem) for (const t of tokens) mine?.delete(t);
      c.send(reply, { type: 'clientCertificateSaved', host, ...(problem ? { problem } : {}) });
    },
    removeClientCertificate: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'host'], 'removeClientCertificate');
      if (typeof msg.host !== 'string' || !msg.host.trim() || msg.host.length > MAX_CERT_HOST_CHARS) fail('removeClientCertificate', 'host must be a host name pattern');
      // REVIEW-14 #4: the IDE confirms natively; cancelled = nothing changed, no reply (the panel has nothing pending and
      // the list in Status stays as it is).
      await certUiOrThrow(c).remove(msg.host);
    },
    forgetLearnedPassthrough: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'host', 'port'], 'forgetLearnedPassthrough');
      if (msg.host !== undefined && (typeof msg.host !== 'string' || !LEARNED_HOST.test(msg.host))) fail('forgetLearnedPassthrough', 'host must be a host name');
      if (msg.port !== undefined && !isInt(msg.port, 1, 65535)) fail('forgetLearnedPassthrough', 'port must be 1–65535');
      if (msg.port !== undefined && msg.host === undefined) fail('forgetLearnedPassthrough', 'port needs a host');
      const h = c.deps.host;
      if (!h.forgetLearnedPassthrough) throw new Error("Forgetting learned hosts isn't available here.");
      if (msg.host === undefined) {
        h.forgetLearnedPassthrough();
        return;
      }
      // REVIEW-14 #5: the proxy's key form — `[v6]:port` for IPv6, `host:port` otherwise, a bare host = every port.
      h.forgetLearnedPassthrough(learnedKeyOf(msg.host, msg.port));
    },
    // CONTRACTS §21.8
    importCollection: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type'], 'importCollection');
      await collectionsOrThrow(c).importInteractive();
    },
    getCollectionEndpoints: (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id'], 'getCollectionEndpoints');
      collectionsOrThrow(c);
      c.watchCollection(checkCollectionId(msg.id, 'getCollectionEndpoints'), reply);
    },
    getCollectionExample: (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'endpoint', 'name'], 'getCollectionExample');
      const id = checkCollectionId(msg.id, 'getCollectionExample');
      const endpoint = checkCollectionText(msg.endpoint, 'endpoint', MAX_ENDPOINT_KEY, 'getCollectionExample');
      const name = checkCollectionText(msg.name, 'name', MAX_EXAMPLE_NAME, 'getCollectionExample');
      const x = collectionsOrThrow(c).example(id, endpoint, name);
      c.send(reply, { type: 'collectionExample', id, endpoint, name, status: x.status, headers: x.headers, body: x.body, ...(x.truncated ? { truncated: true as const } : {}) });
    },
    updateCollection: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'patch'], 'updateCollection');
      const id = checkCollectionId(msg.id, 'updateCollection');
      if (!isObj(msg.patch)) fail('updateCollection', 'patch must be an object');
      // the service checks every field of the patch (CONTRACTS §21.7)
      await collectionsOrThrow(c).update(id, msg.patch);
    },
    removeCollection: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id'], 'removeCollection');
      await collectionsOrThrow(c).removeWithConfirmation(checkCollectionId(msg.id, 'removeCollection'));
    },
    collectionToRule: (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'endpoint'], 'collectionToRule');
      const id = checkCollectionId(msg.id, 'collectionToRule');
      const endpoint = checkCollectionText(msg.endpoint, 'endpoint', MAX_ENDPOINT_KEY, 'collectionToRule');
      const rule = validateRule(collectionsOrThrow(c).toRule(id, endpoint));
      // §21.8 decision: a new personal rule, first among the personal rules (as createRuleFromExchange); `rules` follows
      c.applyRules([rule, ...c.deps.host.getRules()]);
    },
    approveCollection: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id'], 'approveCollection');
      const id = checkCollectionId(msg.id, 'approveCollection');
      const svc = collectionsOrThrow(c);
      // CONTRACTS §21.16: only the IDE's own modal approves (agents have no path here)
      if (!svc.approveWithConfirmation) throw new Error('Approving a collection is not available here.');
      await svc.approveWithConfirmation(id);
    },
    // CONTRACTS §22.10
    getStoreItems: (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'resource', 'offset', 'filter'], 'getStoreItems');
      const id = checkCollectionId(msg.id, 'getStoreItems');
      const resource = checkCollectionText(msg.resource, 'resource', MAX_RESOURCE_NAME, 'getStoreItems');
      if (!isInt(msg.offset, 0, STORE_LIMITS.recordsPerResource)) fail('getStoreItems', `offset must be 0–${STORE_LIMITS.recordsPerResource}`);
      if (msg.filter !== undefined && (typeof msg.filter !== 'string' || msg.filter.length > MAX_STORE_FILTER)) fail('getStoreItems', `filter must be a string (at most ${MAX_STORE_FILTER} characters)`);
      storeOrThrow(c);
      c.watchStoreItems(id, resource, msg.offset, msg.filter?.trim() || undefined, reply);
    },
    updateStore: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'patch'], 'updateStore');
      const id = checkCollectionId(msg.id, 'updateStore');
      if (!isObj(msg.patch)) fail('updateStore', 'patch must be an object');
      // the service checks every field of the patch (CONTRACTS §22.10)
      await storeOrThrow(c).updateStore!(id, msg.patch);
    },
    storeSnapshot: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'action', 'name'], 'storeSnapshot');
      const id = checkCollectionId(msg.id, 'storeSnapshot');
      if (msg.action !== 'save' && msg.action !== 'load' && msg.action !== 'delete') fail('storeSnapshot', 'action must be "save", "load" or "delete"');
      if (msg.name !== undefined && (typeof msg.name !== 'string' || !SNAPSHOT_NAME.test(msg.name))) fail('storeSnapshot', 'name must be 1–40 lower-case letters, digits or "-"');
      if (msg.name === undefined && msg.action !== 'save') fail('storeSnapshot', `${msg.action} needs a name`);
      try {
        await storeOrThrow(c).storeSnapshot!(id, msg.action, msg.name);
      } catch (e) {
        if (e instanceof SnapshotCancelled) return; // the user closed the name prompt
        throw e;
      }
    },
    // CONTRACTS §23.2: the host runs the dialogs (the panel never names a path); the panel shows the result line
    mockFromTraffic: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'source'], 'mockFromTraffic');
      let source: { session: Record<string, never> } | { recording: string };
      if (msg.source === 'session') source = { session: {} };
      else if (isObj(msg.source)) {
        onlyKeys(msg.source as unknown as Record<string, unknown>, ['recording'], 'mockFromTraffic.source');
        source = { recording: checkId((msg.source as { recording?: unknown }).recording, 'mockFromTraffic') };
        if (source.recording.length > MAX_RECORDING_ID) fail('mockFromTraffic', 'recording must be a recording id');
      } else fail('mockFromTraffic', 'source must be "session" or {recording}');
      const svc = collectionsOrThrow(c);
      if (!svc.mockFromTrafficInteractive) throw new Error('Making a fake backend from traffic is not available here.');
      try {
        await svc.mockFromTrafficInteractive(source);
      } finally {
        c.refreshCollectionViews();
      }
    },
    // CONTRACTS §23.4: diff preview + the user's confirmation in the IDE; `merge` needs an example of that status (§24.9)
    updateExample: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'endpoint', 'status', 'mode'], 'updateExample');
      const id = checkCollectionId(msg.id, 'updateExample');
      const endpoint = checkCollectionText(msg.endpoint, 'endpoint', MAX_ENDPOINT_KEY, 'updateExample');
      if (!isInt(msg.status, 100, 599)) fail('updateExample', 'status must be 100–599');
      if (msg.mode !== undefined && msg.mode !== 'merge' && msg.mode !== 'add') fail('updateExample', 'mode must be "merge" or "add"');
      const svc = collectionsOrThrow(c);
      if (!svc.updateExampleInteractive) throw new Error('Updating an example is not available here.');
      try {
        await svc.updateExampleInteractive(id, endpoint, msg.status, msg.mode ?? 'merge');
      } finally {
        c.refreshCollectionViews();
      }
    },
    // CONTRACTS §23.3 / §24.9: without endpoint = every finding of the collection
    ignoreDrift: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id', 'endpoint', 'status'], 'ignoreDrift');
      const id = checkCollectionId(msg.id, 'ignoreDrift');
      const endpoint = msg.endpoint === undefined ? undefined : checkCollectionText(msg.endpoint, 'endpoint', MAX_ENDPOINT_KEY, 'ignoreDrift');
      if (msg.status !== undefined && !isInt(msg.status, 100, 599)) fail('ignoreDrift', 'status must be 100–599');
      if (msg.status !== undefined && endpoint === undefined) fail('ignoreDrift', 'status needs an endpoint');
      const svc = collectionsOrThrow(c);
      if (!svc.ignoreDrift) throw new Error('Ignoring a difference is not available here.');
      await svc.ignoreDrift(id, endpoint, msg.status);
      c.refreshCollectionViews();
    },
    // ---- CONTRACTS §25.9 (untrusted: ids, side and part are checked first)
    saveBody: async (msg, reply) => {
      const name = await c.saveBody(validateBodyTarget(msg, 'saveBody'));
      if (name) c.send(reply, { type: 'bodySaved', name });
    },
    openBody: async (msg) => {
      await c.openBody(validateBodyTarget(msg, 'openBody'));
    },
    compareExchanges: async (msg) => {
      const { a, b } = validateComparePair(msg);
      await c.compareExchanges(a, b);
    },
    // ---- CONTRACTS §26.13
    openErrorSource: async (msg) => {
      const { id, frame } = validateErrorSource(msg);
      await c.openErrorSource(id, frame);
    },
    sendWsMessage: (msg) => {
      const { id, message } = validateWsOutgoing(msg);
      const ex: Exchange = c.exchangeOrThrow(liveId(id, "can't get another message"));
      if (ex.kind !== 'websocket') throw new Error('Messages can only be sent on a WebSocket connection.');
      if (!c.deps.host.sendWsMessage) throw new Error('This proxy build cannot send WebSocket messages.');
      c.deps.host.sendWsMessage(id, message);
    },
    // CONTRACTS §28.8: filled in by the work packages of 0.20.0.
    explainNoTraffic: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type'], 'explainNoTraffic');
      c.send(reply, { type: 'noTraffic', answers: await c.whyNoTraffic('panel', reply) });
    },
    noTrafficAction: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'action'], 'noTrafficAction');
      const action = HOST_ACTIONS.find((a) => a === msg.action);
      if (!action) fail('noTrafficAction', `action must be one of ${HOST_ACTIONS.join(', ')}`);
      await c.noTrafficAction(action, 'panel', reply);
    },
    openSample: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type'], 'openSample');
      await c.openSample(reply);
    },
    makeReport: (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id'], 'makeReport');
      const id = checkId(msg.id, 'makeReport');
      c.send(reply, { type: 'report', id, markdown: c.reportOf(id) });
    },
    saveReport: async (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id'], 'saveReport');
      const name = await c.saveReport(checkId(msg.id, 'saveReport'));
      c.send(reply, name ? { type: 'bodySaved', name } : { type: 'bodySaved' }); // the dialog waits for either
    },
    openTrafficFile: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type'], 'openTrafficFile');
      await c.openTrafficFile();
    },
    openRecording: async (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id'], 'openRecording');
      const id = checkId(msg.id, 'openRecording');
      if (id.length > MAX_RECORDING_ID) fail('openRecording', 'id must be a recording id');
      await c.openRecordingFile(id);
    },
    closeTrafficFile: (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type', 'id'], 'closeTrafficFile');
      if (typeof msg.id !== 'string' || !OPENED_FILE_ID.test(msg.id)) fail('closeTrafficFile', 'id must be the id of an opened file');
      c.closeTrafficFile(msg.id);
    },
    getBodies: (msg, reply) => c.sendBodies(validateBodyIds(msg), reply),
    searchBodies: (msg, reply) => {
      const { seq, text } = validateBodySearch(msg);
      c.searchBodies(seq, text, reply);
    },
    getFaultEndpoints: (msg, reply) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type'], 'getFaultEndpoints');
      c.send(reply, { type: 'faultEndpoints', ...c.faultCheckOrThrow().endpoints() });
    },
    startFaultRun: (msg) => c.faultCheckOrThrow().start(validateFaultRun(msg, c.deps.apps?.list())),
    stopFaultRun: (msg) => {
      onlyKeys(msg as unknown as Record<string, unknown>, ['type'], 'stopFaultRun');
      c.faultCheckOrThrow().stop();
    },
  };
}

/** What opened/store.ts gives out. */
const OPENED_FILE_ID = /^f\d{1,15}$/;

/** CONTRACTS §26.7: what only works on a request the app is making. */
function liveId(id: string, what: string): string {
  if (isOpenedId(id)) throw new Error(`This request is from an opened file: it ${what}.`);
  return id;
}

/** CONTRACTS §26.6: rebuilt from the checked fields. */
function wsEdit(edit: unknown): WsEdit | undefined {
  const problem = wsEditProblem(edit);
  if (problem) throw new Error(problem);
  if (edit === undefined || edit === null) return undefined;
  const { text, base64, drop } = edit as WsEdit;
  const given = (edit as WsEdit).at;
  const at = given ? { at: { dir: given.dir, index: given.index } } : {};
  if (drop) return { drop, ...at };
  return { ...at, ...(text !== undefined ? { text } : {}), ...(base64 !== undefined ? { base64 } : {}) };
}

const MAX_ENDPOINT_KEY = 8 * 1024 + 32;
const MAX_RECORDING_ID = 200;
const MAX_EXAMPLE_NAME = 1000;

function collectionsOrThrow(c: InterceptController): NonNullable<InterceptController['deps']['collections']> {
  if (!c.deps.collections) throw new Error('Mocking from a collection needs the Flutter project folder open.');
  return c.deps.collections;
}

const MAX_RESOURCE_NAME = 100;
const MAX_STORE_FILTER = 200;

function storeOrThrow(c: InterceptController): NonNullable<InterceptController['deps']['collections']> {
  const svc = collectionsOrThrow(c);
  if (!svc.storeItems || !svc.updateStore || !svc.storeSnapshot) throw new Error("Stateful mocks aren't available here.");
  return svc;
}

function checkCollectionId(v: unknown, where: string): string {
  if (typeof v !== 'string' || !LINK_ID.test(v)) fail(where, 'id must be a collection id such as "shop-api"');
  return v;
}

function checkCollectionText(v: unknown, field: string, max: number, where: string): string {
  if (typeof v !== 'string' || !v || v.length > max) fail(where, `${field} must be a non-empty string (at most ${max} characters)`);
  return v;
}
