/**
 * Agent suite (FI_SUITE=agent): the agent tools that launch/drive the app, against samples/demo_app in
 * place, in a real VS Code with the real Dart-Code. Devices: FI_AGENT_DEVICES (default "macos").
 *
 * Per device: get_status → launch_app → wait_for_request(GET users/1) → add_mock(users/1) →
 * hot_restart → the restarted app prints the mocked body → remove_rule → stop_app.
 * v0.3.0 (MCP door): get_request_source, get_body_shape, get_request snippets, resend_request (and its origin
 * refusal), simulate_network (global profile + url-scoped fault with times:1), add_mock with ttlMs.
 * v0.4.0 (MCP door): check_contract on the demo's Retrofit/json_serializable User (clean, then with add_mutation
 * nulling the required email → error at $.email), assert_traffic pass + fail, generate_model,
 * generate_fixture_test, MCP resources (list, templates, read) and prompts (list, get).
 * v0.5.0 (MCP door, the demo's coverage batch against local WebSocket / SSE servers): get_frames on the WebSocket echo (both directions, binary
 * summarised, paging) and the SSE stream, list_requests kind / graphqlOperation, a mock matched by graphqlOperation
 * (a decoy for another operation never matches), get_status warnings for the background isolates (cleared on stop).
 * v0.6.0 (MCP door, CONTRACTS §12.7): expire_token on users/1 (401, then the real 200 after the count) and add_sequence
 * on users/3 (500, then passthrough) across two hot restarts, a recording of each run and diff_recordings between them
 * (status changes), replay_recording with fallback "fail" (users/1 answered from the recording without any rule, an
 * unrecorded endpoint fails), get_auth_flows, and add_map_remote of users/1 to a local server started by the suite.
 *
 * v0.10.0 (MCP door, CONTRACTS §16.4; opt-in FI_AGENT_GRPC=1 with scripts/e2e/grpc_server running): the demo's gRPC
 * GetOrder call listed (kind "grpc"), decoded (get_request / get_frames), get_grpc_schema, add_grpc_mock (JSON messages,
 * times 1; an error status) after hot restarts, assert_traffic expect.grpcStatus, get_status grpc.
 * v0.14.0 (MCP door, CONTRACTS §20; opt-in FI_AGENT_MTLS=1 with scripts/e2e/mtls_server.mjs running): the demo's mTLS
 * calls pass through once learned, then are decrypted with a client certificate added in user settings.
 * v0.15.0 (MCP door, CONTRACTS §21.15 #6): import a collection written into the workspace, set baseUrl, the exchange's
 * `collection` field, an example switched by request id (for me: no repo diff), reset, seen.notInCollection.
 * v0.16.0 (MCP door, CONTRACTS §22.11): stateful mocks on GET/POST /todos + GET/PATCH/DELETE /todos/:id — the app's
 * POST remembered (collection.store.op "create"), its next GET reads it, set_store {items: []} / generate / shape /
 * reset "data", a snapshot round trip without secrets, read-only refuses set_store, no repo diff from "me" changes.
 *
 * Two paths, chosen automatically:
 *  - "lm":     the extension registered `flutter_intercept_*` (lead wiring + package.json
 *              languageModelTools present) → every step goes through `vscode.lm.invokeTool`.
 *  - "direct": not wired yet → every step goes through our LmTool objects (src/agent/lmTools.ts
 *              `makeLmTool`, built with the REAL vscode LanguageModelToolResult/TextPart/MarkdownString)
 *              on top of a small AgentTools adapter over the real AppLauncher (src/agent/launch.ts) and
 *              the extension's public API (rules, exchanges). Only VS Code's registration is skipped.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import type { AddressInfo } from 'net';
import * as vscode from 'vscode';
import { WebSocketServer } from 'ws';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { createAppLauncher } from '../../../src/agent/launch';
import { lmToolName, makeLmTool, LmVscode, registerLmTools } from '../../../src/agent/lmTools';
import { AgentTools, AgentToolError, ToolName } from '../../../src/agent/types';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { activateBoth, freePort, outputOf, registerOutputTracker, RunOutcome, sleep, waitFor } from './helpers';

/** Values the demo app sends in headers on GET users/1: must never appear in any tool output. */
const SECRETS = ['demo-secret-123', 'demo-key-456'];
/** The home folder in a text, also as JSON writes it (`C:\\Users`) and as a URL does (`C:/Users`, `/c:/Users`). */
const namesHome = (text: string): boolean => {
  const home = os.homedir();
  const low = text.toLowerCase();
  return [home, JSON.stringify(home).slice(1, -1), home.replace(/\\/g, '/')].some((h) => low.includes(h.toLowerCase()));
};
/** A path to compare: `/` everywhere, and on Windows, which ignores it, no upper case (VS Code writes `d:`, Node `D:`). */
const slashed = (p: string): string => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p);
/** On Windows a removed folder stays until its last watcher let go of it (EPERM, EBUSY): tried again for up to 5 s, then the error counts. */
const whenFree = async (act: () => void): Promise<void> => {
  for (const until = Date.now() + 5_000; ; await sleep(200)) {
    try {
      return act();
    } catch (e) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '') || Date.now() > until) throw e;
      console.log(`[suite] waiting: ${(e as NodeJS.ErrnoException).code}`);
    }
  }
};

const USERS1 = 'https://jsonplaceholder.typicode.com/users/1';
// The demo's Retrofit request (label retrofit_user) has its own endpoint, so the users/1 cases above only see dio_user.
const USERS3 = 'https://jsonplaceholder.typicode.com/users/3';

/**
 * Local servers for the v0.5.0 case (no public rate limits): a WebSocket echo at `/ws` (text and binary echoed
 * as received) and an SSE stream at `/sse` (ten `event: time` events, 200 ms apart). Loopback only; the demo
 * reaches them as `localhost` through the proxy (also from the Android emulator: rewriteLocalhost).
 */
async function startCoverageServers(): Promise<{ port: number; wsUrl: string; sseUrl: string; close(): Promise<void> }> {
  const timers = new Set<ReturnType<typeof setInterval>>();
  const server = http.createServer((req, res) => {
    if (!req.url?.startsWith('/sse')) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(': fi-suite\n\n');
    let n = 0;
    const t = setInterval(() => {
      n++;
      res.write(`event: time\nid: ${n}\ndata: ${new Date().toISOString()}\n\n`);
      if (n >= 10) {
        clearInterval(t);
        timers.delete(t);
        res.end();
      }
    }, 200);
    timers.add(t);
    req.on('close', () => {
      clearInterval(t);
      timers.delete(t);
    });
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (sock) => sock.on('message', (data, isBinary) => sock.send(data, { binary: isBinary })));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    wsUrl: `ws://localhost:${port}/ws`,
    sseUrl: `http://localhost:${port}/sse`,
    close: async () => {
      for (const t of timers) clearInterval(t);
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function globToRegExp(glob: string): RegExp {
  return new RegExp('^' + glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}

export async function runAgentSuite(): Promise<RunOutcome[]> {
  const results: RunOutcome[] = [];
  let unansweredRestarts = 0;
  registerOutputTracker();
  const { api } = await activateBoth();
  const cfg = vscode.workspace.getConfiguration('flutterIntercept');
  await cfg.update('port', await freePort(), vscode.ConfigurationTarget.Global);
  await cfg.update('enabled', true, vscode.ConfigurationTarget.Global);
  await sleep(10_000); // Flutter daemon device discovery

  const sessions = new Map<string, vscode.DebugSession>();
  vscode.debug.onDidStartDebugSession((s) => sessions.set(s.id, s));
  const launcher = createAppLauncher({ log: (m) => console.log(`[agent] ${m}`) });

  // ---- AgentTools adapter over the real launcher + the extension API (stands in for B's AgentApi) ----
  const direct: AgentTools = {
    access: 'readWrite',
    onDidCall: () => ({ dispose: () => undefined }),
    async call(tool: ToolName, input: Record<string, any>, signal?: AbortSignal) {
      switch (tool) {
        case 'get_status':
          return { proxyRunning: api.proxyHost.running, port: api.proxyHost.port, sessions: launcher.sessions(), exchangeCount: api.getExchanges().length };
        case 'launch_app':
          return launcher.launch(input);
        case 'stop_app':
          return launcher.stop(input.sessionId);
        case 'hot_restart':
          return launcher.hotRestart(input.sessionId);
        case 'wait_for_request': {
          const since = typeof input.sinceMs === 'number' ? input.sinceMs : Date.now();
          const re = globToRegExp(String(input.url));
          const end = Date.now() + Math.min(Number(input.timeoutMs ?? 30_000), 120_000);
          while (Date.now() < end && !signal?.aborted) {
            const hit = api
              .getExchanges()
              .find((e: Exchange) => e.startedAt >= since && re.test(e.url) && (!input.method || e.method === input.method) && !['pending', 'paused-request', 'paused-response'].includes(e.state));
            if (hit) return { id: hit.id, method: hit.method, url: hit.url, status: hit.status, state: hit.state };
            await sleep(200);
          }
          return { timedOut: true };
        }
        case 'add_mock': {
          const rule: Rule = {
            id: `agent-${Date.now()}`,
            enabled: true,
            name: `[agent] ${input.name ?? 'mock'}`,
            match: { url: String(input.url), ...(input.method ? { method: String(input.method) } : {}) },
            action: { kind: 'mock', status: input.status ?? 200, headers: { 'content-type': 'application/json' }, body: typeof input.body === 'string' ? input.body : JSON.stringify(input.body) },
          };
          api.setRules([rule, ...api.getRules()]);
          return { ruleId: rule.id };
        }
        case 'remove_rule': {
          const before = api.getRules();
          api.setRules(before.filter((r) => r.id !== input.ruleId));
          return { removed: before.length !== api.getRules().length };
        }
        default:
          throw new AgentToolError(`${tool} is not part of this suite's adapter`, 'invalid');
      }
    },
  };

  const lm = (vscode as any).lm as { tools?: readonly { name: string }[]; invokeTool?: (...a: any[]) => Thenable<any> } | undefined;
  const wired = (lm?.tools ?? []).map((t) => t.name).filter((n) => n.startsWith('flutter_intercept_'));
  let viaLm = wired.includes('flutter_intercept_launch_app') && typeof lm?.invokeTool === 'function';
  let path = viaLm ? 'lm (extension wiring)' : 'direct';
  console.log(`[suite] agent: vscode ${vscode.version}, lm.invokeTool=${typeof lm?.invokeTool}, lm.registerTool=${typeof (vscode as any).lm?.registerTool}, wired flutter_intercept tools=${wired.length} -> path ${viaLm ? 'lm' : 'direct'}`);
  const realVs = vscode as unknown as LmVscode;
  const suiteSubs: { dispose(): unknown }[] = [];
  if (!viaLm && typeof (vscode as any).lm?.registerTool === 'function' && typeof lm?.invokeTool === 'function') {
    // Not wired yet: register OUR tools from the suite (src/agent/lmTools.ts registerLmTools over the
    // adapter) and drive them through vscode.lm.invokeTool if this VS Code accepts that.
    const reg = registerLmTools({ subscriptions: suiteSubs }, { tools: direct, log: (m) => console.log(`[agent] ${m}`) });
    try {
      const cts = new vscode.CancellationTokenSource();
      const r = await lm.invokeTool(lmToolName('get_status'), { input: {}, toolInvocationToken: undefined }, cts.token);
      JSON.parse((r.content ?? []).map((p: any) => p.value ?? '').join(''));
      viaLm = true;
      path = `lm (suite-registered ${reg.registered.length} tools via registerLmTools)`;
    } catch (e) {
      console.log(`[suite] agent: invokeTool on suite-registered tools failed (${(e as Error).message}); using direct LmTool objects`);
    }
  }
  console.log(`[suite] agent: path = ${path}`);

  /** Runs one tool through the chosen path; returns the parsed JSON result and the prepared messages. */
  async function tool(name: ToolName, input: Record<string, unknown> = {}): Promise<{ result: any; prepared?: any }> {
    const cts = new vscode.CancellationTokenSource();
    try {
      if (viaLm) {
        const r = await lm!.invokeTool!(lmToolName(name), { input, toolInvocationToken: undefined }, cts.token);
        const text = (r.content ?? []).map((p: any) => p.value ?? '').join('');
        allOutputs.push(text);
        return { result: JSON.parse(text) };
      }
      const t = makeLmTool(name, { tools: direct, vscode: realVs });
      const prepared = await t.prepareInvocation({ input }, cts.token);
      const r: any = await t.invoke({ input }, cts.token);
      if (!(r instanceof (vscode as any).LanguageModelToolResult)) throw new Error('invoke did not return a vscode.LanguageModelToolResult');
      const part = r.content[0];
      if (!(part instanceof (vscode as any).LanguageModelTextPart)) throw new Error('result part is not a vscode.LanguageModelTextPart');
      return { result: JSON.parse(part.value), prepared };
    } finally {
      cts.dispose();
    }
  }

  const allOutputs: string[] = [];
  const allDevices = (process.env.FI_AGENT_DEVICES || 'macos').split(',').filter(Boolean);
  // FI_AGENT_ONLY=apps: only the case with two apps at once.
  const devices = process.env.FI_AGENT_ONLY === 'apps' ? [] : allDevices;
  for (const dev of devices) {
    const out: RunOutcome = { name: `AGENT ${dev} launch → wait → mock + hot restart → stop (${path})`, output: '', proxyHits: [], failures: [], ms: 0 };
    const t0 = Date.now();
    const f = out.failures;
    let sessionId: string | undefined;
    try {
      const status0 = (await tool('get_status')).result;
      if (!Array.isArray(status0.sessions)) f.push(`get_status: ${JSON.stringify(status0)}`);

      const since = Date.now();
      const launched = await tool('launch_app', { deviceId: dev });
      sessionId = launched.result.sessionId;
      if (!sessionId) f.push(`launch_app: ${JSON.stringify(launched.result)}`);
      if (launched.prepared && !/Launch the app/.test(launched.prepared.confirmationMessages?.title ?? '')) f.push(`launch_app confirmation: ${JSON.stringify(launched.prepared)}`);
      if (launched.result.intercepted === false) f.push('session was not intercepted');
      console.log(`[suite] agent launch_app -> ${JSON.stringify(launched.result)} in ${Date.now() - since} ms`);

      const status1 = (await tool('get_status')).result;
      if (!status1.sessions?.some((s: any) => s.id === sessionId)) f.push(`get_status sessions: ${JSON.stringify(status1.sessions)}`);

      const waited = (await tool('wait_for_request', { url: USERS1, method: 'GET', sinceMs: since, timeoutMs: 120_000 })).result;
      if (waited.timedOut || waited.status !== 200) f.push(`wait_for_request: ${JSON.stringify(waited)}`);
      console.log(`[suite] agent wait_for_request -> ${JSON.stringify(waited).slice(0, 160)} at +${Date.now() - since} ms`);
      if (viaLm && waited.id) {
        const detail = (await tool('get_request', { id: waited.id })).result;
        const auth = JSON.stringify(detail.requestHeaders ?? {});
        if (!/"authorization":\s*"\[redacted\]"/i.test(auth)) f.push(`get_request Authorization not redacted: ${auth.slice(0, 200)}`);
        if (!/"x-api-key":\s*"\[redacted\]"/i.test(auth)) f.push(`get_request X-Api-Key not redacted: ${auth.slice(0, 200)}`);
      }

      const mock = await tool('add_mock', { url: USERS1, method: 'GET', status: 200, body: { mocked: 'agent' }, name: 'users/1' });
      const ruleId = mock.result.ruleId;
      if (mock.prepared && !String(mock.prepared.confirmationMessages?.message?.value ?? '').includes('Mock GET')) f.push(`add_mock confirmation: ${JSON.stringify(mock.prepared)}`);
      const session = sessions.get(sessionId!);
      const from = session ? outputOf(session).length : 0;
      const restarted = (await tool('hot_restart', { sessionId })).result;
      if (restarted.restarted !== 1) f.push(`hot_restart: ${JSON.stringify(restarted)}`);
      if (session) {
        await waitFor(() => /DEMO_RESULT dio_user 200 ms=\d+ \{"mocked":"agent"\}/.test(outputOf(session).slice(from)) || undefined, 90_000, 250).catch(() =>
          f.push('restarted app did not print the mocked users/1 body'),
        );
        out.output = outputOf(session)
          .slice(from)
          .split(/\r?\n/)
          .filter((l) => /DEMO_RESULT dio_user |Restarted application/.test(l))
          .join('\n');
      } else f.push('session object not seen');
      const removed = (await tool('remove_rule', { ruleId })).result;
      if (!removed.removed) f.push(`remove_rule: ${JSON.stringify(removed)}`);

      const stopped = (await tool('stop_app', { sessionId })).result;
      if (stopped.stopped !== 1) f.push(`stop_app: ${JSON.stringify(stopped)}`);
      sessionId = undefined;
      if (launcher.sessions().length) f.push(`sessions left: ${JSON.stringify(launcher.sessions())}`);
      out.mode = `session launched+stopped, mocked body seen after hot restart`;
    } catch (e) {
      f.push(`exception: ${(e as Error).message}`);
    } finally {
      if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
    }
    out.ms = Date.now() - t0;
    results.push(out);
    console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? `\n         ${f.join('\n         ')}` : ''}\n${out.output}`);
  }
  // ---------------- MCP door (real @modelcontextprotocol/sdk client, Streamable HTTP) ----------------
  const mcpAccess = (api as any).mcp as { url?: string; token(): Thenable<string | undefined> } | undefined;
  if (!mcpAccess) {
    results.push({ name: 'AGENT MCP', output: '', proxyHits: [], failures: ['api.mcp missing: FI_TEST_EXPOSE_MCP_TOKEN not applied'], ms: 0 });
  } else {
    await waitFor(() => mcpAccess.url || undefined, 30_000, 200).catch(() => undefined);
    const url = mcpAccess.url!;
    const token = (await mcpAccess.token())!;
    const connect = async () => {
      const client = new Client({ name: 'fi-agent-suite', version: '0.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return client;
    };
    let client: Client | undefined;
    const mcpCall = async (name: ToolName, args: Record<string, unknown> = {}): Promise<{ result: any; isError: boolean; text: string }> => {
      // A wait gets the time it asks for; every other tool must answer within the client's own limit, as for a real agent.
      const timeout = typeof args.timeoutMs === 'number' ? args.timeoutMs + 30_000 : undefined;
      const r: any = await client!.callTool({ name, arguments: args }, undefined, timeout ? { timeout } : undefined);
      const text = (r.content ?? []).map((c: any) => c.text ?? '').join('');
      allOutputs.push(text);
      let result: any;
      try {
        result = JSON.parse(text);
      } catch {
        result = { text };
      }
      // Dart-Code sometimes never answers a hot restart that did happen (docs/PLAN.md, v0.17.0). The tool says to check
      // the app's requests, and every case does: its next wait_for_request only takes a request of the restarted app.
      if (name === 'hot_restart' && r.isError && /no answer from the debugger after \d+ s \(the app may still have restarted/.test(text)) {
        unansweredRestarts++;
        console.log(`[suite] note: ${text.slice(0, 200)}`);
        return { result, isError: false, text };
      }
      return { result, isError: !!r.isError, text };
    };

    // Auth: no token -> 401.
    {
      const out: RunOutcome = { name: 'AGENT MCP auth: no token -> 401, server bound to 127.0.0.1', output: '', proxyHits: [], failures: [], ms: 0 };
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' });
      if (res.status !== 401) out.failures.push(`no-token status ${res.status}`);
      const bad = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body: '{}' });
      if (bad.status !== 401) out.failures.push(`wrong-token status ${bad.status}`);
      if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url)) out.failures.push(`url ${url}`);
      out.mode = `no token ${res.status}, wrong token ${bad.status}, ${url}`;
      results.push(out);
      console.log(`[suite] ${out.failures.length ? 'FAIL' : 'ok  '} ${out.name}${out.failures.length ? '\n         ' + out.failures.join('\n         ') : ''}`);
    }

    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} over MCP: launch → wait → mock + hot restart → get_request → remove → stop`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      let sessionId: string | undefined;
      try {
        client = await connect();
        const st = await mcpCall('get_status');
        if (st.isError || !Array.isArray(st.result.sessions)) f.push(`get_status: ${st.text.slice(0, 200)}`);
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) f.push(`launch_app: ${l.text.slice(0, 200)}`);
        const w = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: since, timeoutMs: 120_000 });
        if (w.isError || w.result.timedOut || w.result.status !== 200) f.push(`wait_for_request: ${w.text.slice(0, 200)}`);
        const m = await mcpCall('add_mock', { url: USERS1, method: 'GET', status: 200, body: { mocked: 'mcp' }, name: 'users/1 via mcp' });
        const ruleId = m.result.ruleId;
        if (m.isError || !ruleId) f.push(`add_mock: ${m.text.slice(0, 200)}`);
        const restartAt = Date.now();
        const h = await mcpCall('hot_restart', { sessionId });
        if (h.isError || h.result.restarted !== 1) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
        const w2 = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: restartAt, timeoutMs: 90_000 });
        if (w2.isError || w2.result.timedOut) f.push(`wait after restart: ${w2.text.slice(0, 200)}`);
        const g = await mcpCall('get_request', { id: w2.result.id, includeBodies: true });
        const view = JSON.stringify(g.result);
        if (g.isError || !view.includes('mocked') || !view.includes('mcp')) f.push(`get_request body: ${view.slice(0, 300)}`);
        if (g.result.state !== 'mocked') f.push(`get_request state ${g.result.state}`);
        if (!/"authorization":\s*"\[redacted\]"/i.test(view)) f.push(`MCP get_request Authorization not redacted: ${view.slice(0, 300)}`);
        out.output = `get_request state=${g.result.state} requestHeaders=${JSON.stringify(g.result.requestHeaders ?? {}).slice(0, 200)} body=${JSON.stringify(g.result.responseBody ?? '').slice(0, 120)}`;
        const r = await mcpCall('remove_rule', { ruleId });
        if (r.isError || r.result.removed !== true) f.push(`remove_rule: ${r.text.slice(0, 200)}`);
        const s2 = await mcpCall('stop_app', { sessionId });
        if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
        else sessionId = undefined;
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.3.0 tools (CONTRACTS §9.5) over MCP against the real AgentApi + proxy: source, body shape, snippets,
    // resend (origin-restricted), network profile, url-scoped fault with times:1 (spent rule removed by the
    // host), add_mock with ttlMs (expiry removes it without traffic).
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.3.0 tools over MCP: source, shape, snippet, resend, simulate_network, times/ttlMs`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      let sessionId: string | undefined;
      const notes: string[] = [];
      const rulesNow = async () => ((await mcpCall('list_rules')).result.rules ?? []) as Rule[];
      const gone = async (ruleId: string, ms: number) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (!(await rulesNow()).some((r) => r.id === ruleId)) return true;
          await sleep(250);
        }
        return false;
      };
      try {
        client = await connect();
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
        const w = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: since, timeoutMs: 120_000 });
        if (w.isError || w.result.timedOut || w.result.status !== 200) throw new Error(`wait_for_request: ${w.result.error ? `error "${String(w.result.error).slice(0, 400)}" ` : ""}${w.text.slice(0, 200)}`);
        const id = w.result.id as string;

        // get_request_source: the trace may arrive just after the exchange completes.
        let src: any;
        for (let i = 0; i < 20; i++) {
          src = (await mcpCall('get_request_source', { id })).result;
          if (src.available) break;
          await sleep(250);
        }
        if (!src?.available) f.push(`get_request_source: ${JSON.stringify(src).slice(0, 300)}`);
        else {
          if (!/^lib\/.+\.dart$/.test(src.appFrame?.path ?? '')) f.push(`get_request_source appFrame.path not project-relative lib/…: ${JSON.stringify(src.appFrame)}`);
          if (!(src.appFrame?.line > 0)) f.push(`get_request_source appFrame.line: ${JSON.stringify(src.appFrame)}`);
          if (namesHome(JSON.stringify(src))) f.push('get_request_source leaks an absolute home path');
          notes.push(`source ${src.appFrame?.path}:${src.appFrame?.line} (${src.appFrame?.fn})`);
        }

        // get_body_shape: jsonplaceholder users/1.
        const shape = await mcpCall('get_body_shape', { id });
        const sh = shape.result.shape;
        if (shape.isError || sh?.id !== 'integer' || typeof sh?.address !== 'object' || sh?.email !== 'string') f.push(`get_body_shape: ${shape.text.slice(0, 300)}`);
        if (shape.text.length > 4000) f.push(`get_body_shape result too large: ${shape.text.length} chars`);
        if (/Leanne|Sincere@april\.biz/.test(shape.text)) f.push('get_body_shape returned values');

        // get_request snippets (redacted view).
        for (const fmt of ['curl', 'dart_http', 'dio']) {
          const g = await mcpCall('get_request', { id, snippet: fmt, includeBodies: false });
          const snip = String(g.result.snippet ?? '');
          if (g.isError || !snip.includes('jsonplaceholder.typicode.com/users/1')) f.push(`get_request snippet ${fmt}: ${g.text.slice(0, 200)}`);
          if (!snip.includes('[redacted]')) f.push(`snippet ${fmt} has no [redacted] auth header: ${snip.slice(0, 300)}`);
        }

        // resend_request: same origin works and is recorded as the agent's; another origin is refused.
        const rs = await mcpCall('resend_request', { id });
        const newId = rs.result.id as string | undefined;
        if (rs.isError || !newId) f.push(`resend_request: ${rs.text.slice(0, 200)}`);
        else {
          let g: any;
          for (let i = 0; i < 120; i++) {
            g = (await mcpCall('get_request', { id: newId, includeBodies: false })).result;
            if (g.state && !['pending', 'paused-request', 'paused-response'].includes(g.state)) break;
            await sleep(250);
          }
          if (g?.state !== 'completed' || g?.status !== 200 || g?.initiator !== 'agent' || g?.resentFrom !== id) f.push(`resent exchange: ${JSON.stringify(g).slice(0, 300)}`);
          notes.push(`resent ${id} -> ${newId} ${g?.state} ${g?.status}`);
          // CONTRACTS §25.8: compared with the original, still redacted; an agent sent one of them, so "differs" is never said
          const cmp = await mcpCall('get_request', { id: newId, compareWith: id, includeBodies: false });
          const diff = String(cmp.result.diff ?? '');
          if (cmp.isError || !diff.startsWith('[an agent or a rule had a part') || diff.includes('[redacted, differs]') || Buffer.byteLength(diff) > 16 * 1024) f.push(`compareWith the original: ${cmp.text.slice(0, 300)}`);
        }
        const same = await mcpCall('get_request', { id, compareWith: id, includeBodies: false });
        if (same.isError || !String(same.result.diff).startsWith('No difference')) f.push(`compareWith itself: ${same.text.slice(0, 200)}`);
        const unknown = await mcpCall('get_request', { id, compareWith: 'no-such-id' });
        if (!unknown.isError || !/no recorded exchange/.test(unknown.text)) f.push(`compareWith an unknown id: ${unknown.text.slice(0, 200)}`);
        const foreign = await mcpCall('resend_request', { id, edit: { url: 'https://example.com/' } });
        if (!foreign.isError || !/must keep the original origin/.test(foreign.text)) f.push(`resend to a foreign origin not refused: ${foreign.text.slice(0, 200)}`);
        // REVIEW-3 #1: an exchange a rule handled (here: a mocked one) is never resent.
        const mk = await mcpCall('add_mock', { url: 'https://jsonplaceholder.typicode.com/users/2', body: { m: 1 }, times: 1 });
        const restart2 = Date.now();
        await mcpCall('hot_restart', { sessionId });
        const mw = await mcpCall('wait_for_request', { url: 'https://jsonplaceholder.typicode.com/users/2', sinceMs: restart2, timeoutMs: 60_000 });
        if (mw.result.state === 'mocked') {
          const rm = await mcpCall('resend_request', { id: mw.result.id });
          if (!rm.isError || !/handled by rule/.test(rm.text)) f.push(`resend of a mocked exchange not refused: ${rm.text.slice(0, 200)}`);
        } else f.push(`users/2 was not mocked: ${mw.text.slice(0, 200)}`);
        if (mk.result.ruleId) await mcpCall('remove_rule', { ruleId: mk.result.ruleId });

        // Global network profile: visible in get_status and in the UI status.
        const slow = await mcpCall('simulate_network', { profile: 'slow-3g' });
        if (slow.isError || slow.result.profile?.label !== 'Slow 3G') f.push(`simulate_network slow-3g: ${slow.text.slice(0, 200)}`);
        const st = (await mcpCall('get_status')).result;
        if (st.networkProfile?.preset !== 'slow-3g') f.push(`get_status networkProfile: ${JSON.stringify(st.networkProfile)}`);
        if ((api.controller.status() as any).networkProfile?.preset !== 'slow-3g') f.push('UI status lacks the network profile');
        const none = await mcpCall('simulate_network', { profile: 'none' });
        if (none.isError || none.result.profile?.kind !== 'none') f.push(`simulate_network none: ${none.text.slice(0, 200)}`);
        if ((api.controller.status() as any).networkProfile) f.push('UI status still shows a profile after "none"');

        // url-scoped fault, times: 1 → the next users/1 fails, then the host removes the spent rule.
        const fault = await mcpCall('simulate_network', { url: USERS1, method: 'GET', fault: 'reset', times: 1 });
        const faultRule = fault.result.ruleId as string | undefined;
        if (fault.isError || !faultRule) f.push(`simulate_network fault: ${fault.text.slice(0, 200)}`);
        else {
          const r = (await rulesNow()).find((x) => x.id === faultRule);
          if (!r || r.times !== 1 || !r.name?.startsWith('[agent] ') || (r.action as any).fault !== 'reset') f.push(`fault rule: ${JSON.stringify(r)}`);
          const restartAt = Date.now();
          const h = await mcpCall('hot_restart', { sessionId });
          if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
          const wf = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: restartAt, timeoutMs: 90_000 });
          if (wf.isError || wf.result.timedOut || wf.result.state !== 'blocked' || !wf.result.simulated) f.push(`faulted users/1: ${wf.text.slice(0, 300)}`);
          if (!(await gone(faultRule, 10_000))) f.push('spent fault rule (times: 1) was not removed');
          notes.push(`fault -> ${wf.result.state} "${wf.result.simulated ?? ''}"`);
        }

        // add_mock with ttlMs: expires (and is removed) without any traffic.
        const m = await mcpCall('add_mock', { url: 'https://jsonplaceholder.typicode.com/never-called*', body: { x: 1 }, ttlMs: 2000 });
        const mockRule = m.result.ruleId as string | undefined;
        if (m.isError || !mockRule) f.push(`add_mock ttlMs: ${m.text.slice(0, 200)}`);
        else if (!(await gone(mockRule, 15_000))) f.push('expired add_mock rule (ttlMs: 2000) was not removed');

        const s2 = await mcpCall('stop_app', { sessionId });
        if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
        else sessionId = undefined;
        out.output = notes.join('; ');
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await mcpCall('simulate_network', { profile: 'none' }).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.4.0 (CONTRACTS §10.6) over MCP: the demo's Retrofit `UsersApi.getUser` → json_serializable `User`
    // (label retrofit_user). check_contract on the real response (clean), add_mutation nulls the required
    // `email` → the app's fromJson throws and check_contract reports an error at $.email in lib/models/user.dart;
    // assert_traffic pass + fail; generate_model / generate_fixture_test; resources and prompts.
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.4.0 over MCP: check_contract, add_mutation, assert_traffic, codegen, resources, prompts`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      let sessionId: string | undefined;
      let ruleId: string | undefined;
      const notes: string[] = [];
      const noAbsolute = (what: string, text: string) => {
        if (namesHome(text) || /"file":\s*"(\/|[A-Za-z]:)/.test(text)) f.push(`${what} leaks an absolute path: ${text.slice(0, 300)}`);
      };
      try {
        client = await connect();
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
        // retrofit_user: GET users/3 through UsersApi.getUser.
        const both = await mcpCall('assert_traffic', { url: USERS3, method: 'GET', sinceMs: since, withinMs: 120_000, expect: { count: { min: 1 }, status: 200 } });
        if (both.isError || !both.result.pass) throw new Error(`assert_traffic (startup): ${both.text.slice(0, 300)}`);
        const id = both.result.ids.at(-1) as string;

        // check_contract on the real response: mapped to User (Retrofit annotations or the stack trace), no errors.
        let cc: any;
        for (let i = 0; i < 20; i++) {
          cc = await mcpCall('check_contract', { id });
          if (!cc.isError && cc.result.results?.[0]?.checked) break;
          await sleep(250); // the model index may still be building
        }
        const r0 = cc.result.results?.[0];
        if (cc.isError || !r0?.checked || r0.model !== 'User' || !['retrofit', 'source'].includes(r0.via) || r0.errors !== 0) f.push(`check_contract (clean): ${cc.text.slice(0, 400)}`);
        noAbsolute('check_contract', cc.text);
        notes.push(`clean: ${r0?.model} via ${r0?.via}, ${r0?.errors} errors`);

        // generate_model from the recorded samples of GET /users/{id}.
        const gm = await mcpCall('generate_model', { id });
        const files = (gm.result.files ?? []) as { path: string; content: string }[];
        const dart = files.map((x) => x.content).join('\n');
        const balanced = (o: string, c: string) => dart.split(o).length === dart.split(c).length;
        if (gm.isError || !files.length || !/class User\b/.test(dart) || !/fromJson/.test(dart) || !/email/.test(dart) || !balanced('{', '}') || !balanced('(', ')')) {
          f.push(`generate_model: ${gm.text.slice(0, 400)}`);
        }
        if (files.some((x) => !/^[\w./-]+\.dart$/.test(x.path) || x.path.startsWith('/'))) f.push(`generate_model paths: ${files.map((x) => x.path).join(', ')}`);
        notes.push(`model: ${files.map((x) => x.path).join(', ')} (${gm.result.samples} samples, ${gm.result.style})`);

        // generate_fixture_test: JSON fixture + test file, redacted.
        const gf = await mcpCall('generate_fixture_test', { ids: [id] });
        const ff = (gf.result.files ?? []) as { path: string; content: string }[];
        const fixture = ff.find((x) => x.path.endsWith('.json'));
        const test = ff.find((x) => x.path.endsWith('_test.dart'));
        if (gf.isError || !fixture || !test || !/void main\(/.test(test.content)) f.push(`generate_fixture_test: ${gf.text.slice(0, 400)}`);
        else {
          try {
            JSON.parse(fixture.content);
          } catch {
            f.push(`fixture is not JSON: ${fixture.content.slice(0, 200)}`);
          }
        }

        // add_mutation: null the required email of users/3 → retrofit_user's fromJson throws.
        const mu = await mcpCall('add_mutation', { url: USERS3, method: 'GET', ops: [{ path: '$.email', op: 'null' }], name: 'email null' });
        ruleId = mu.result.ruleId;
        if (mu.isError || !ruleId) throw new Error(`add_mutation: ${mu.text.slice(0, 200)}`);
        const r = (await mcpCall('list_rules')).result.rules.find((x: Rule) => x.id === ruleId);
        if (!r || r.action?.kind !== 'mutate' || !r.name?.startsWith('[agent] ')) f.push(`mutate rule: ${JSON.stringify(r)}`);
        const session = sessions.get(sessionId!);
        const from = session ? outputOf(session).length : 0;
        const restartAt = Date.now();
        const h = await mcpCall('hot_restart', { sessionId });
        if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
        const mutated = await mcpCall('assert_traffic', {
          url: USERS3,
          method: 'GET',
          sinceMs: restartAt,
          withinMs: 90_000,
          expect: { count: { min: 1 }, status: 200, json: [{ path: '$.email', type: 'null' }, { path: '$.username', type: 'string' }] },
        });
        if (mutated.isError || !mutated.result.pass) f.push(`assert_traffic (mutated, should pass): ${mutated.text.slice(0, 400)}`);
        if (session) {
          await waitFor(() => /DEMO_RESULT retrofit_user ERR/.test(outputOf(session).slice(from)) || undefined, 60_000, 250).catch(() =>
            f.push(`retrofit_user did not fail on the mutated response: ${outputOf(session).slice(from).split(/\r?\n/).filter((x) => x.includes('retrofit_user')).join(' | ').slice(0, 300)}`),
          );
        }
        const mid = (mutated.result.ids ?? []).at(-1) as string | undefined;
        const g = mid ? (await mcpCall('get_request', { id: mid, includeBodies: false })).result : undefined;
        if (!g?.simulated) f.push(`mutated exchange has no simulated label: ${JSON.stringify(g).slice(0, 200)}`);
        const cm = mid ? await mcpCall('check_contract', { id: mid }) : undefined;
        const r1 = cm?.result.results?.[0];
        const v = (r1?.violations ?? []).find((x: any) => x.path === '$.email');
        if (!cm || cm.isError || !r1?.checked || !(r1.errors >= 1) || !v || v.severity !== 'error' || v.field !== 'email' || v.file !== 'lib/models/user.dart' || !(v.line > 0)) {
          f.push(`check_contract (mutated) should report $.email: ${cm?.text.slice(0, 500)}`);
        }
        if (cm) noAbsolute('check_contract (mutated)', cm.text);
        notes.push(`mutated: ${v?.message ?? '?'} @ ${v?.file}:${v?.line}`);

        // assert_traffic failure: readable, and never echoes response values.
        const bad = await mcpCall('assert_traffic', {
          url: USERS3,
          method: 'GET',
          sinceMs: restartAt,
          expect: { status: 404, count: { exact: 2 }, json: [{ path: '$.username', equals: 'nobody' }, { path: '$.missing' }] },
        });
        const ft = (bad.result.failures ?? []).join('\n');
        if (bad.isError || bad.result.pass !== false || !/expected 404/.test(ft) || !/\$\.username does not equal/.test(ft) || !/\$\.missing not found/.test(ft) || !/count: expected exactly 2/.test(ft)) {
          f.push(`assert_traffic (should fail): ${bad.text.slice(0, 500)}`);
        }
        if (/Bret|Sincere@april\.biz|Leanne|Samantha|Nathan@yesenia\.net|Clementine/.test(bad.text)) f.push(`assert_traffic failure echoes response values: ${ft.slice(0, 300)}`);

        // Resources and prompts (same redacted views as the tools).
        const res = await client.listResources();
        const uris = res.resources.map((x) => x.uri);
        if (!uris.includes('intercept://rules') || !uris.includes('intercept://paused') || !uris.some((u) => u.startsWith('intercept://exchange/'))) f.push(`resources/list: ${uris.slice(0, 5).join(', ')}`);
        const tpl = (await client.listResourceTemplates()).resourceTemplates.map((x) => x.uriTemplate).sort();
        if (tpl.join(' ') !== 'intercept://contract/{id} intercept://exchange/{id}') f.push(`resources/templates/list: ${tpl.join(', ')}`);
        const read = async (uri: string) => {
          const c = (await client!.readResource({ uri })).contents[0] as { text?: string };
          allOutputs.push(c.text ?? '');
          return JSON.parse(c.text ?? 'null');
        };
        // dio_user (users/1) carries the demo's secret headers: the resource view must redact them.
        const dioId = (await mcpCall('list_requests', { url: USERS1, method: 'GET', limit: 1 })).result.items?.[0]?.id as string;
        const exr = await read(`intercept://exchange/${encodeURIComponent(dioId)}`);
        if (exr?.id !== dioId || !/"authorization":\s*"\[redacted\]"/i.test(JSON.stringify(exr.requestHeaders ?? {}))) f.push(`read exchange: ${JSON.stringify(exr).slice(0, 300)}`);
        const rr = await read('intercept://rules');
        if (!rr?.rules?.some((x: Rule) => x.id === ruleId)) f.push(`read rules: ${JSON.stringify(rr).slice(0, 200)}`);
        if (mid) {
          const cr = await read(`intercept://contract/${encodeURIComponent(mid)}`);
          if (!cr?.results?.[0]?.violations?.some((x: any) => x.path === '$.email')) f.push(`read contract: ${JSON.stringify(cr).slice(0, 300)}`);
        }
        const prompts = (await client.listPrompts()).prompts.map((x) => x.name).sort();
        if (prompts.join(' ') !== 'build-api-layer-from-traffic debug-failing-request test-error-states verify-change') f.push(`prompts/list: ${prompts.join(', ')}`);
        const pr = await client.getPrompt({ name: 'test-error-states', arguments: { url: USERS1 } });
        const ptext = String((pr.messages[0]?.content as { text?: string })?.text ?? '');
        if (!ptext.includes(USERS1) || !/add_mutation/.test(ptext)) f.push(`prompts/get: ${ptext.slice(0, 200)}`);

        const rm = await mcpCall('remove_rule', { ruleId });
        if (rm.isError || rm.result.removed !== true) f.push(`remove_rule: ${rm.text.slice(0, 200)}`);
        else ruleId = undefined;
        const s2 = await mcpCall('stop_app', { sessionId });
        if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
        else sessionId = undefined;
        out.output = notes.join('; ');
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        if (ruleId) await mcpCall('remove_rule', { ruleId }).catch(() => undefined);
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.5.0 (CONTRACTS §11.5) over MCP, on the demo's coverage batch (lib/coverage.dart, runs once after the
    // first batch and again on hot restart): ws_echo (a text + a binary message, echoed), sse_events (three `time`
    // events) — both against the suite's local servers via --dart-define=WS_URL / SSE_URL (set through
    // `dart.flutterRunAdditionalArgs` for this case) — gql_country (POST GraphQL CountryByCode to the public API; its
    // status doesn't matter: detection and the mock rule don't need the network), isolate_todo / compute_todo (HTTP
    // from background isolates "demo_worker" / "demo_compute": with flutterIntercept.backgroundIsolates "warn" they
    // are not intercepted → a session warning; the default "intercept" is covered by the devices suite, check I).
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.5.0 over MCP: get_frames (WS + SSE), graphqlOperation filter + rule, isolate warnings`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      let sessionId: string | undefined;
      const ruleIds: string[] = [];
      const notes: string[] = [];
      const GQL = 'https://countries.trevorblades.com/graphql';
      /** Polls list_requests until `pick` finds an item (or the time is up). */
      const findItem = async (input: Record<string, unknown>, pick: (i: any) => boolean, ms: number): Promise<any | undefined> => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const l = await mcpCall('list_requests', { ...input, limit: 50 });
          const hit = (l.result.items ?? []).find(pick);
          if (hit) return hit;
          await sleep(500);
        }
        return undefined;
      };
      const final = (i: any) => !['pending', 'paused-request', 'paused-response'].includes(i.state);
      const dartCfg = vscode.workspace.getConfiguration('dart');
      const runArgsBefore = dartCfg.inspect<string[]>('flutterRunAdditionalArgs')?.globalValue;
      const fiCfg = vscode.workspace.getConfiguration('flutterIntercept');
      let servers: Awaited<ReturnType<typeof startCoverageServers>> | undefined;
      try {
        await fiCfg.update('backgroundIsolates', 'warn', vscode.ConfigurationTarget.Global);
        servers = await startCoverageServers();
        await dartCfg.update(
          'flutterRunAdditionalArgs',
          [...(runArgsBefore ?? []), `--dart-define=WS_URL=${servers.wsUrl}`, `--dart-define=SSE_URL=${servers.sseUrl}`],
          vscode.ConfigurationTarget.Global,
        );
        const onPort = new RegExp(`:${servers.port}/`);
        client = await connect();
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);

        // WebSocket: one exchange per connection; frames in both directions, binary summarised.
        const wsItem = await findItem({ kind: 'websocket', sinceMs: since }, (i) => onPort.test(i.url) && final(i), 120_000);
        if (!wsItem) f.push(`no finished WebSocket exchange for ${servers.wsUrl} (list_requests kind:"websocket")`);
        else {
          const g = await mcpCall('get_request', { id: wsItem.id, includeBodies: false });
          if (g.isError || g.result.kind !== 'websocket' || !(g.result.frameCount >= 3)) f.push(`get_request (ws): ${g.text.slice(0, 300)}`);
          const fr = await mcpCall('get_frames', { id: wsItem.id });
          const frames = (fr.result.frames ?? []) as any[];
          const sentText = frames.some((x) => x.dir === 'send' && x.kind === 'text' && x.text === 'hello from demo_app');
          const echoedText = frames.some((x) => x.dir === 'receive' && x.kind === 'text' && x.text === 'hello from demo_app');
          const sentBin = frames.some((x) => x.dir === 'send' && x.kind === 'binary' && x.text === '[binary 6 bytes]');
          const echoedBin = frames.some((x) => x.dir === 'receive' && x.kind === 'binary' && x.size === 6);
          if (fr.isError || !sentText || !echoedText || !sentBin || !echoedBin) f.push(`get_frames (ws) both directions: ${fr.text.slice(0, 600)}`);
          if (!frames.every((x, n) => n === 0 || x.index === frames[n - 1].index + 1)) f.push('get_frames indexes are not consecutive');
          // Paging: since = next of a 1-frame page.
          const p1 = await mcpCall('get_frames', { id: wsItem.id, limit: 1 });
          const p2 = await mcpCall('get_frames', { id: wsItem.id, since: p1.result.next, limit: 1 });
          if (p2.isError || p2.result.frames?.[0]?.index !== p1.result.next) f.push(`get_frames paging: ${p1.text.slice(0, 150)} / ${p2.text.slice(0, 150)}`);
          notes.push(`ws ${wsItem.id}: ${frames.length} frames (${frames.map((x) => `${x.dir[0]}:${x.kind}`).join(' ')})`);
        }

        // SSE: events with names.
        const sseItem = await findItem({ kind: 'sse', sinceMs: since }, (i) => onPort.test(i.url), 60_000);
        if (!sseItem) f.push(`no SSE exchange for ${servers.sseUrl} (list_requests kind:"sse")`);
        else {
          let events: any[] = [];
          for (let i = 0; i < 40 && events.filter((x) => x.event === 'time').length < 1; i++) {
            events = ((await mcpCall('get_frames', { id: sseItem.id })).result.frames ?? []) as any[];
            if (!events.some((x) => x.event === 'time')) await sleep(500);
          }
          if (!events.some((x) => x.kind === 'event' && x.event === 'time' && x.dir === 'receive')) f.push(`get_frames (sse): ${JSON.stringify(events).slice(0, 300)}`);
          notes.push(`sse ${sseItem.id}: ${events.length} events (${[...new Set(events.map((x) => x.event))].join(', ')})`);
        }

        // GraphQL: filter by operation name.
        // Any outcome of the public API counts (200, 429, an error): only detection is checked.
        const gq = await findItem({ graphqlOperation: 'CountryByCode', sinceMs: since }, (i) => i.url === GQL && final(i), 90_000);
        if (!gq || gq.graphqlOperation !== 'CountryByCode') f.push(`list_requests graphqlOperation: ${JSON.stringify(gq)}`);
        else {
          notes.push(`gql live: ${gq.status ?? gq.state}`);
          const g = await mcpCall('get_request', { id: gq.id, includeBodies: false });
          if (g.result.graphql?.operationName !== 'CountryByCode' || g.result.graphql?.operationType !== 'query') f.push(`get_request graphql: ${g.text.slice(0, 300)}`);
        }
        const none = await mcpCall('list_requests', { graphqlOperation: 'NoSuchOperation', sinceMs: since });
        if (none.isError || none.result.total !== 0) f.push(`list_requests graphqlOperation (none): ${none.text.slice(0, 200)}`);

        // Warnings: the background isolates are named.
        let warnings: any[] = [];
        for (let i = 0; i < 60; i++) {
          warnings = ((await mcpCall('get_status')).result.warnings ?? []) as any[];
          if (warnings.some((w) => w.kind === 'background-isolate' && /demo_worker|demo_compute/.test(w.text))) break;
          await sleep(1000);
        }
        if (!warnings.some((w) => w.kind === 'background-isolate' && /demo_worker|demo_compute/.test(w.text))) f.push(`get_status warnings (background isolate): ${JSON.stringify(warnings).slice(0, 300)}`);
        notes.push(`warnings: ${warnings.map((w) => w.kind).join(', ') || 'none'}`);

        // A rule by graphqlOperation: a decoy for another operation never matches; the CountryByCode mock does.
        const decoy = await mcpCall('add_block', { url: GQL, method: 'POST', graphqlOperation: 'SomeOtherOperation', name: 'decoy' });
        if (decoy.isError || !decoy.result.ruleId) throw new Error(`add_block (decoy): ${decoy.text.slice(0, 200)}`);
        ruleIds.push(decoy.result.ruleId);
        const mk = await mcpCall('add_mock', {
          url: GQL,
          method: 'POST',
          graphqlOperation: 'CountryByCode',
          body: { data: { country: { name: 'Mockland', capital: 'Mock City', currency: 'MCK' } } },
          name: 'gql mock',
        });
        if (mk.isError || !mk.result.ruleId) throw new Error(`add_mock (graphqlOperation): ${mk.text.slice(0, 200)}`);
        ruleIds.push(mk.result.ruleId);
        const rules = (await mcpCall('list_rules')).result.rules as Rule[];
        if (rules[0]?.id !== mk.result.ruleId || rules[0]?.match.graphqlOperation !== 'CountryByCode') f.push(`list_rules: ${JSON.stringify(rules.slice(0, 2)).slice(0, 300)}`);
        // v0.19.0 (CONTRACTS §27.4): the socket's server made up. The demo waits 15 s for its echo, so the connection stays open.
        const wsMock = await mcpCall('add_ws_mock', { url: servers.wsUrl, onOpen: [{ text: 'welcome from the mock' }], replies: [{ messages: [{ text: 'answer from the mock' }], times: 1 }], name: 'ws mock' });
        if (wsMock.isError || !wsMock.result.ruleId) throw new Error(`add_ws_mock: ${wsMock.text.slice(0, 300)}`);
        ruleIds.push(wsMock.result.ruleId);
        const session = sessions.get(sessionId!);
        const from = session ? outputOf(session).length : 0;
        const restartAt = Date.now();
        const h = await mcpCall('hot_restart', { sessionId });
        if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
        const mocked = await findItem({ kind: 'websocket', sinceMs: restartAt }, (i) => onPort.test(i.url) && i.state === 'pending', 60_000);
        if (!mocked) f.push('no open WebSocket after the restart');
        else {
          const toServer = await mcpCall('send_ws_message', { id: mocked.id, to: 'server', text: 'x' });
          if (!toServer.isError || !/a mock answers this connection/.test(toServer.text)) f.push(`send_ws_message to the server of a mock: ${toServer.text.slice(0, 200)}`);
          const sent = await mcpCall('send_ws_message', { id: mocked.id, to: 'app', text: 'sent by the agent' });
          if (sent.isError || sent.result.sent !== true) f.push(`send_ws_message: ${sent.text.slice(0, 200)}`);
          const got = ((await mcpCall('get_frames', { id: mocked.id })).result.frames ?? []) as any[];
          for (const text of ['welcome from the mock', 'answer from the mock', 'sent by the agent']) {
            if (!got.some((x) => x.dir === 'receive' && x.text === text)) f.push(`the app did not get "${text}": ${JSON.stringify(got).slice(0, 400)}`);
          }
          notes.push(`ws mock: ${got.length} frames`);
        }
        const w2 = await mcpCall('wait_for_request', { url: GQL, method: 'POST', sinceMs: restartAt, timeoutMs: 120_000 });
        if (w2.isError || w2.result.timedOut) f.push(`wait_for_request (gql after restart): ${w2.text.slice(0, 200)}`);
        else if (w2.result.matchedRuleId !== mk.result.ruleId || w2.result.state !== 'mocked') f.push(`graphqlOperation mock did not match: ${w2.text.slice(0, 300)}`);
        if (session) {
          await waitFor(() => /DEMO_RESULT gql_country 200 .*Mockland/.test(outputOf(session).slice(from)) || undefined, 60_000, 250).catch(() =>
            f.push(`the app did not get the GraphQL mock: ${outputOf(session).slice(from).split(/\r?\n/).filter((x) => x.includes('gql_country')).join(' | ').slice(0, 300)}`),
          );
        }
        notes.push(`gql mock → ${w2.result.state} (${w2.result.matchedRuleId === mk.result.ruleId ? 'rule matched' : 'no match'})`);

        for (const id of ruleIds.splice(0)) {
          const rm = await mcpCall('remove_rule', { ruleId: id });
          if (rm.isError || rm.result.removed !== true) f.push(`remove_rule ${id}: ${rm.text.slice(0, 200)}`);
        }
        // v0.19.0 (CONTRACTS §27.3): the resilience check from an agent, with a restart before the case.
        const before = await mcpCall('get_resilience_check');
        const endpoint = (before.result.endpoints ?? []).find((x: any) => /\/users\//.test(x.route)) ?? before.result.endpoints?.[0];
        if (before.isError || !before.result.canRestart || !endpoint) f.push(`get_resilience_check: ${before.text.slice(0, 300)}`);
        else {
          let run = await mcpCall('run_resilience_check', { endpoints: [endpoint.key], cases: ['error-500', 'wrong-types', 'broken-json'], restart: true, waitMs: 30_000 });
          for (let i = 0; i < 8 && !run.isError && (run.result.check ?? run.result).state === 'running'; i++) run = await mcpCall('get_resilience_check', { waitMs: 30_000 });
          const check = run.result.check ?? run.result;
          const tried = ['error-500', 'wrong-types', 'broken-json'].map((c) => check.results?.[0]?.cases?.[c]?.state); // CONTRACTS §28.4
          if (run.isError || check.state !== 'done' || tried.some((t) => !t || t === 'not-called')) f.push(`run_resilience_check: ${run.text.slice(0, 500)}`);
          notes.push(`check ${endpoint.method} ${endpoint.route}: ${tried}`);
        }
        const s2 = await mcpCall('stop_app', { sessionId });
        if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
        else sessionId = undefined;
        // The session ended: its warnings are cleared.
        let left: any[] = [];
        for (let i = 0; i < 20; i++) {
          left = ((await mcpCall('get_status')).result.warnings ?? []) as any[];
          if (!left.some((w) => w.kind === 'background-isolate')) break;
          await sleep(500);
        }
        if (left.some((w) => w.kind === 'background-isolate')) f.push(`warnings not cleared after stop_app: ${JSON.stringify(left).slice(0, 200)}`);
        out.output = notes.join('; ');
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        for (const id of ruleIds) await mcpCall('remove_rule', { ruleId: id }).catch(() => undefined);
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
        await dartCfg.update('flutterRunAdditionalArgs', runArgsBefore, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
        await fiCfg.update('backgroundIsolates', undefined, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
        await servers?.close().catch(() => undefined);
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.19.0 (CONTRACTS §27.2, §27.3) over MCP: the demo on two devices at once (FI_AGENT_DEVICES with two of them): two apps with
    // their own requests, a restart of one leaves the other alone, and so does a resilience check for one.
    if (allDevices.length > 1) {
      const pair = allDevices.slice(0, 2);
      const out: RunOutcome = { name: `AGENT ${pair.join(' + ')} v0.19.0 over MCP: two apps at once`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      const ids: string[] = [];
      const notes: string[] = [];
      try {
        client = await connect();
        const since = Date.now();
        const appsNow = async () => ((await mcpCall('get_status')).result.apps ?? []) as { app: string; name: string; device: string; running: boolean }[];
        const apps: string[] = [];
        for (const dev of pair) {
          const l = await mcpCall('launch_app', { deviceId: dev });
          if (l.isError || !l.result.sessionId) throw new Error(`launch_app ${dev}: ${l.text.slice(0, 200)}`);
          ids.push(l.result.sessionId);
          // Which app is this session's: the one that wasn't there. With one app there is no list; then it is read from the requests.
          const end = Date.now() + 120_000;
          for (let found = false; !found && Date.now() < end; await sleep(1000)) {
            const known = new Set(api.getExchanges().filter((e: Exchange) => e.startedAt >= since && e.app).map((e: Exchange) => e.app!));
            const fresh = [...known].find((x) => !apps.includes(x));
            if (fresh) found = !!apps.push(fresh);
          }
        }
        if (apps.length !== 2) throw new Error(`apps from the requests: ${JSON.stringify(apps)}`);
        const list = await appsNow();
        if (list.length !== 2 || !list.every((x) => x.running && apps.includes(x.app)) || new Set(list.map((x) => x.device)).size !== 2) f.push(`get_status apps: ${JSON.stringify(list)}`);
        notes.push(list.map((x) => `${x.name} on ${x.device}`).join(', '));
        const of = async (app: string, from: number) => (await mcpCall('list_requests', { app, url: USERS1, sinceMs: from, limit: 50 })).result;
        for (const app of apps) {
          const l = await of(app, since);
          if (!(l.total > 0) || l.items.some((i: any) => i.app !== app)) f.push(`list_requests app ${app}: ${JSON.stringify(l).slice(0, 300)}`);
        }
        await sleep(20_000); // both have done what they do at the start
        const restartAt = Date.now();
        const h = await mcpCall('hot_restart', { sessionId: ids[1] });
        if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
        for (let i = 0; i < 60 && !((await of(apps[1], restartAt)).total > 0); i++) await sleep(500);
        if (!((await of(apps[1], restartAt)).total > 0)) f.push('the restarted app sent nothing');
        if ((await of(apps[0], restartAt)).total > 0) f.push('the other app was restarted too');

        await sleep(20_000);
        const key = ((await mcpCall('get_resilience_check')).result.endpoints ?? []).find((e: any) => /\/users\//.test(e.route))?.key;
        const checkAt = Date.now();
        let run = await mcpCall('run_resilience_check', { app: apps[1], endpoints: [key], cases: ['error-500'], restart: true, waitMs: 45_000 });
        if (!run.isError && run.result.state === 'running') run = await mcpCall('get_resilience_check', { waitMs: 45_000 });
        const check = run.result.check ?? run.result;
        const tried = check.results?.[0]?.cases?.['error-500'];
        if (run.isError || check.state !== 'done' || check.app !== apps[1] || !tried?.requestId) f.push(`run_resilience_check: ${run.text.slice(0, 500)}`);
        const asked = api.getExchanges().find((e: Exchange) => e.id === tried?.requestId);
        if (asked?.app !== apps[1] || asked?.status !== 500) f.push(`the bad answer went to ${asked?.app} (${asked?.status})`);
        if ((await of(apps[0], checkAt)).total > 0) f.push('the check restarted the other app');
        notes.push(`check of ${apps[1].split(':')[0]} only: ${tried?.state}`);

        const s = await mcpCall('stop_app', { sessionId: ids.shift() });
        if (s.isError) f.push(`stop_app: ${s.text.slice(0, 200)}`);
        let left = await appsNow();
        for (let i = 0; i < 20 && left.find((x) => x.app === apps[0])?.running !== false; i++) {
          await sleep(500);
          left = await appsNow();
        }
        if (left.find((x) => x.app === apps[0])?.running !== false || left.find((x) => x.app === apps[1])?.running !== true) f.push(`after stop_app of one: ${JSON.stringify(left)}`);
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        for (const id of ids) await launcher.stop(id).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
      }
      out.output = notes.join('; ');
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.6.0 (CONTRACTS §12.7) over MCP: scenarios, recordings, replay, diff, map remote.
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.6.0 over MCP: expire_token, add_sequence, save/replay/diff recordings, add_map_remote`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      let sessionId: string | undefined;
      const ruleIds: string[] = [];
      const notes: string[] = [];
      const TODOS1 = 'https://jsonplaceholder.typicode.com/todos/1';
      const USERS_GLOB = 'https://jsonplaceholder.typicode.com/users/*';
      // The local backend for add_map_remote: answers every path with a recognisable user (never echoes headers).
      const mapped: { path: string; host?: string }[] = [];
      const local = http.createServer((req, res) => {
        mapped.push({ path: req.url ?? '', host: req.headers.host });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":1,"name":"Mapped Local","email":"local@example.com"}');
      });
      /** Hot restart, then the first finished request to `url` that started after it. */
      const restartAndWait = async (urls: string[]): Promise<{ at: number; got: Record<string, any> }> => {
        const at = Date.now();
        const h = await mcpCall('hot_restart', { sessionId });
        if (h.isError) throw new Error(`hot_restart: ${h.text.slice(0, 200)}`);
        const got: Record<string, any> = {};
        for (const u of urls) {
          const w = await mcpCall('wait_for_request', { url: u, method: 'GET', sinceMs: at, timeoutMs: 120_000 });
          if (w.isError || w.result.timedOut) throw new Error(`wait_for_request ${u}: ${w.text.slice(0, 200)}`);
          got[u] = w.result;
        }
        return { at, got };
      };
      try {
        await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
        const localPort = (local.address() as AddressInfo).port;
        client = await connect();
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
        const w0 = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: since, timeoutMs: 120_000 });
        if (w0.isError || w0.result.timedOut || w0.result.status !== 200) throw new Error(`first users/1: ${w0.text.slice(0, 200)}`);

        // Scenario rules: users/1 gets one 401 (expired token), users/3 one 500; then the real server answers.
        const et = await mcpCall('expire_token', { url: USERS1, count: 1 });
        if (et.isError || !et.result.ruleId) throw new Error(`expire_token: ${et.text.slice(0, 200)}`);
        ruleIds.push(et.result.ruleId);
        const sq = await mcpCall('add_sequence', { url: USERS3, method: 'GET', steps: [{ kind: 'mock', status: 500, body: { error: 'boom' } }, { kind: 'passthrough' }], then: 'last' });
        if (sq.isError || !sq.result.ruleId) throw new Error(`add_sequence: ${sq.text.slice(0, 200)}`);
        ruleIds.push(sq.result.ruleId);

        const run1 = await restartAndWait([USERS1, USERS3]);
        const u1a = run1.got[USERS1];
        const u3a = run1.got[USERS3];
        if (u1a.status !== 401 || u1a.matchedRuleId !== et.result.ruleId) f.push(`expire_token: first users/1 after restart ${u1a.status} ${u1a.state} rule=${u1a.matchedRuleId}`);
        if (u3a.status !== 500 || u3a.matchedRuleId !== sq.result.ruleId) f.push(`add_sequence: first users/3 after restart ${u3a.status} ${u3a.state} rule=${u3a.matchedRuleId}`);
        await sleep(3000); // the rest of the batch
        const recA = await mcpCall('save_recording', { name: `fi suite ${dev} expired`, url: USERS_GLOB, sinceMs: run1.at });
        if (recA.isError || !recA.result.id || recA.result.redacted !== true) f.push(`save_recording A: ${recA.text.slice(0, 200)}`);
        const flows = await mcpCall('get_auth_flows', { sinceMs: run1.at });
        if (flows.isError) f.push(`get_auth_flows: ${flows.text.slice(0, 200)}`);
        notes.push(`auth flows: ${flows.result.total ?? '?'}`);

        const run2 = await restartAndWait([USERS1, USERS3]);
        const u1b = run2.got[USERS1];
        const u3b = run2.got[USERS3];
        if (u1b.status !== 200 || u1b.state !== 'completed') f.push(`expire_token: after the count users/1 ${u1b.status} ${u1b.state} (expected the real 200)`);
        if (u3b.status !== 200 || u3b.state !== 'completed') f.push(`add_sequence: then passthrough users/3 ${u3b.status} ${u3b.state} (expected the real 200)`);
        notes.push(`users/1 401→${u1b.status}, users/3 500→${u3b.status}`);
        await sleep(3000);
        const recB = await mcpCall('save_recording', { name: `fi suite ${dev} healthy`, url: USERS_GLOB, sinceMs: run2.at });
        if (recB.isError || !recB.result.id) f.push(`save_recording B: ${recB.text.slice(0, 200)}`);
        for (const id of ruleIds.splice(0)) {
          const rm = await mcpCall('remove_rule', { ruleId: id });
          if (rm.isError || rm.result.removed !== true) f.push(`remove_rule ${id}: ${rm.text.slice(0, 200)}`);
        }

        // Diff: the status changes of users/1 and users/3 between the two runs.
        const d = await mcpCall('diff_recordings', { a: recA.result.id, b: recB.result.id });
        const statusChanges = ((d.result.entries ?? []) as any[]).filter((x) => x.change === 'status');
        if (d.isError || !statusChanges.some((x) => /401/.test(x.detail)) || !statusChanges.some((x) => /500/.test(x.detail))) f.push(`diff_recordings: ${d.text.slice(0, 400)}`);
        notes.push(`diff: ${(d.result.entries ?? []).map((x: any) => `${x.route} ${x.change} ${x.detail}`).join(' | ').slice(0, 200)}`);
        const lr = await mcpCall('list_recordings');
        if (lr.isError || ![recA.result.id, recB.result.id].every((id) => (lr.result.recordings ?? []).some((r: any) => r.id === id))) f.push(`list_recordings: ${lr.text.slice(0, 300)}`);

        // Replay the healthy run with fallback "fail": users/1 (no rule) comes from the recording, todos/1 fails.
        const rp = await mcpCall('replay_recording', { id: recB.result.id, fallback: 'fail' });
        if (rp.isError || rp.result.replaying !== true) throw new Error(`replay_recording: ${rp.text.slice(0, 200)}`);
        const st = await mcpCall('get_status');
        if (st.result.replaying?.id !== recB.result.id) f.push(`get_status replaying: ${JSON.stringify(st.result.replaying)}`);
        const run3 = await restartAndWait([USERS1]);
        const u1c = run3.got[USERS1];
        if (u1c.status !== 200 || u1c.state !== 'mocked' || !/Replayed/.test(u1c.simulated ?? '') || u1c.matchedRuleId) f.push(`replayed users/1: ${JSON.stringify(u1c).slice(0, 300)}`);
        const todo = await mcpCall('wait_for_request', { url: TODOS1, method: 'GET', sinceMs: run3.at, timeoutMs: 60_000 });
        if (todo.isError || todo.result.timedOut || todo.result.state === 'completed' || todo.result.state === 'mocked') f.push(`fallback fail: unrecorded todos/1 ${todo.text.slice(0, 200)}`);
        notes.push(`replay: users/1 ${u1c.state} "${u1c.simulated ?? ''}", todos/1 ${todo.result.state}`);
        const stop = await mcpCall('replay_recording', {});
        if (stop.isError || stop.result.replaying !== false) f.push(`stop replay: ${stop.text.slice(0, 200)}`);

        // Map remote: users/1 goes to the suite's local server (loopback is the only target agents may use).
        const refused = await mcpCall('add_map_remote', { url: USERS1, to: 'https://example.com' });
        if (!refused.isError || !/local server/.test(refused.text)) f.push(`add_map_remote to a public host was not refused: ${refused.text.slice(0, 200)}`);
        const mr = await mcpCall('add_map_remote', { url: USERS1, method: 'GET', to: `http://127.0.0.1:${localPort}` });
        if (mr.isError || !mr.result.ruleId) throw new Error(`add_map_remote: ${mr.text.slice(0, 200)}`);
        ruleIds.push(mr.result.ruleId);
        const run4 = await restartAndWait([USERS1]);
        const u1d = run4.got[USERS1];
        const g = await mcpCall('get_request', { id: u1d.id, includeBodies: true });
        if (g.isError || !JSON.stringify(g.result.responseBody ?? '').includes('Mapped Local') || !/Mapped to/.test(g.result.simulated ?? '')) f.push(`mapped users/1: ${g.text.slice(0, 300)}`);
        if (!mapped.some((m) => m.path.includes('/users/1'))) f.push(`the local server got no /users/1: ${JSON.stringify(mapped).slice(0, 200)}`);
        notes.push(`map remote: ${g.result.state} "${g.result.simulated ?? ''}", local server saw ${mapped.map((m) => `${m.path} (Host ${m.host})`).join(', ')}`);
        for (const id of ruleIds.splice(0)) {
          const rm = await mcpCall('remove_rule', { ruleId: id });
          if (rm.isError || rm.result.removed !== true) f.push(`remove_rule ${id}: ${rm.text.slice(0, 200)}`);
        }
        const s2 = await mcpCall('stop_app', { sessionId });
        if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
        else sessionId = undefined;
        out.output = notes.join('; ');
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
        out.output = notes.join('; ');
      } finally {
        for (const id of ruleIds) await mcpCall('remove_rule', { ruleId: id }).catch(() => undefined);
        await mcpCall('replay_recording', {}).catch(() => undefined);
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
        local.closeAllConnections?.();
        await new Promise<void>((resolve) => local.close(() => resolve()));
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.7.0 (CONTRACTS §13.2 / §13.4 / §13.8) over MCP: timings, slowerThanMs, export_openapi / export_postman,
    // script rules hidden and refused, take_screenshot (skipped where the device can't take one).
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.7.0 over MCP: timings, export_openapi/postman, script refusal, take_screenshot`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      let sessionId: string | undefined;
      const notes: string[] = [];
      const SCRIPT_ID = 'fi-suite-v070-script';
      const SCRIPT_MARK = 'SUITE_SCRIPT_CODE_MARK';
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      const leaks = (text: string) => SECRETS.filter((s) => text.includes(s));
      try {
        client = await connect();
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
        const w = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: since, timeoutMs: 120_000 });
        if (w.isError || w.result.timedOut || w.result.status !== 200) throw new Error(`wait_for_request: ${w.result.error ? `error "${String(w.result.error).slice(0, 400)}" ` : ""}${w.text.slice(0, 200)}`);

        // Timings (§13.2): a real request through the proxy has phases; slowerThanMs filters.
        const g = await mcpCall('get_request', { id: w.result.id, includeBodies: false });
        const tm = g.result.timings ?? {};
        if (g.isError || typeof tm.waitMs !== 'number' || typeof tm.requestMs !== 'number') f.push(`get_request timings: ${JSON.stringify(g.result.timings)}`);
        // Inside an upstream proxy's tunnel a new connection has no connectMs (CONTRACTS §13.2, never guessed).
        const viaProxy = !!vscode.workspace.getConfiguration('flutterIntercept').get<string>('upstreamProxy');
        if (!viaProxy && !tm.reused && typeof tm.connectMs !== 'number') f.push(`new connection without connectMs: ${JSON.stringify(tm)}`);
        notes.push(`timings ${JSON.stringify(tm)}`);
        const slow0 = await mcpCall('list_requests', { url: USERS1, slowerThanMs: 0, sinceMs: since });
        if (slow0.isError || !(slow0.result.items ?? []).some((i: any) => i.id === w.result.id)) f.push(`slowerThanMs 0: ${slow0.text.slice(0, 200)}`);
        const slowMax = await mcpCall('list_requests', { url: USERS1, slowerThanMs: 600_000, sinceMs: since });
        if (slowMax.isError || slowMax.result.total !== 0) f.push(`slowerThanMs 600000: ${slowMax.text.slice(0, 200)}`);

        // CONTRACTS §25.8: wasted requests, whatever the demo sent: every issue has requests in the answer and a project-relative call site.
        const waste = await mcpCall('list_requests', { issue: 'any', sinceMs: since, limit: 200 });
        const issues = (waste.result.issues ?? []) as any[];
        const inAnswer = new Set((waste.result.items ?? []).map((i: any) => i.id));
        if (waste.isError || !Array.isArray(waste.result.issues) || !issues.every((i) => ['duplicate', 'n+1'].includes(i.kind) && i.count > 1 && i.ids.length > 0 && i.ids.every((x: string) => inAnswer.has(x)) && i.id === undefined)) f.push(`list_requests issue: ${waste.text.slice(0, 300)}`);
        if (/file:\/\//.test(JSON.stringify(issues)) || namesHome(JSON.stringify(issues))) f.push('list_requests issues leak an absolute path');
        const counted = (await mcpCall('get_status')).result.trafficIssues;
        if (typeof counted?.duplicates !== 'number' || typeof counted?.nPlusOne !== 'number') f.push(`get_status trafficIssues: ${JSON.stringify(counted)}`);
        notes.push(`issues ${JSON.stringify(counted)}`);

        // CONTRACTS §28.1, §28.3: an app with traffic is not blamed for anything, and the report names no secret and no folder
        const why = await mcpCall('why_no_traffic');
        const reasons = (why.result?.answers ?? []) as any[];
        if (why.isError || !reasons.length || reasons.some((a) => a.action !== undefined || (a.certain && a.reason !== 'filtered'))) f.push(`why_no_traffic: ${why.text.slice(0, 400)}`);
        notes.push(`why: ${reasons.map((a) => `${a.reason}${a.certain ? '' : '?'}`)}`);
        const withAuth = api.getExchanges().find((e: Exchange) => e.kind === undefined && e.status !== undefined && typeof e.requestHeaders.authorization === 'string');
        const report = await mcpCall('get_request', { id: (withAuth ?? api.getExchanges().find((e: Exchange) => e.kind === undefined && e.status !== undefined))?.id, report: true });
        const md = String(report.result?.report ?? '');
        const auth = String(withAuth?.requestHeaders.authorization ?? '').split(' ').pop();
        if (report.isError || !/^# `[A-Z]+ /.test(md) || namesHome(md) || (auth && md.includes(auth))) f.push(`get_request report: ${report.text.slice(0, 400)}`);

        // CONTRACTS §26.12: whatever errors the demo has (it catches its own), both doors give the same ones, project-relative, with recorded links.
        const errs = await mcpCall('list_app_errors', { limit: 100 });
        const items = (errs.result?.items ?? []) as any[];
        if (errs.isError || !Array.isArray(errs.result?.items) || typeof errs.result.total !== 'number' || /flutterIntercept\.appErrors is off/.test(errs.text)) f.push(`list_app_errors: ${errs.text.slice(0, 300)}`);
        const recorded = new Set(api.getExchanges().map((e: Exchange) => e.id));
        if (!items.every((i) => typeof i.message === 'string' && i.count >= 1 && (i.links ?? []).every((l: any) => recorded.has(l.requestId) && ['likely', 'possible'].includes(l.confidence)))) f.push(`list_app_errors items: ${JSON.stringify(items).slice(0, 300)}`);
        if (items.some((i) => namesHome(JSON.stringify(i.appLine ?? {})))) f.push('list_app_errors leaks an absolute path');
        const errorCount = (await mcpCall('get_status')).result.appErrors;
        if (typeof errorCount !== 'number' || errorCount < errs.result?.total) f.push(`get_status appErrors: ${JSON.stringify(errorCount)}, listed ${errs.result?.total}`);
        if (viaLm) {
          const lmErrs = (await tool('list_app_errors', { limit: 100 })).result;
          if (!Array.isArray(lmErrs.items) || lmErrs.total < errs.result?.total) f.push(`LM list_app_errors: ${JSON.stringify(lmErrs).slice(0, 300)}`);
        }
        const run = await mcpCall('list_requests', { sinceRestart: true, limit: 200 });
        if (run.isError || (typeof run.result.restartedAt !== 'number' && typeof run.result.note !== 'string') || !(run.result.total > 0)) f.push(`list_requests sinceRestart: ${run.text.slice(0, 300)}`);
        notes.push(`app errors ${errorCount}, since restart ${run.result.total}`);

        // Exports (§13.8): files under .dart_tool/flutter_intercept/exports, redacted.
        for (const [toolName, suffix, check] of [
          ['export_openapi', '.openapi.json', (doc: any) => typeof doc.openapi === 'string' && doc.openapi.startsWith('3.1') && !!doc.paths],
          ['export_postman', '.postman_collection.json', (doc: any) => /v2\.1/.test(doc.info?.schema ?? '') && Array.isArray(doc.item)],
        ] as const) {
          const r = await mcpCall(toolName, { url: 'https://jsonplaceholder.typicode.com/*', sinceMs: since });
          const p: string = r.result.path ?? '';
          if (r.isError || !p.endsWith(suffix) || !slashed(p).includes('.dart_tool/flutter_intercept/exports/') || (root && !slashed(p).startsWith(slashed(root)))) {
            f.push(`${toolName}: ${r.text.slice(0, 300)}`);
            continue;
          }
          const text = fs.readFileSync(p, 'utf8');
          let doc: any;
          try {
            doc = JSON.parse(text);
          } catch {
            doc = undefined;
          }
          if (!doc || !check(doc)) f.push(`${toolName}: unexpected document ${text.slice(0, 200)}`);
          if (leaks(text).length) f.push(`${toolName} leaks ${leaks(text).join(', ')}`);
          if (!(r.result.exchanges >= 1) || !(r.result.routes >= 1)) f.push(`${toolName} counts: ${r.text.slice(0, 200)}`);
          notes.push(`${toolName}: ${r.result.routes} routes from ${r.result.exchanges} exchanges`);
          fs.rmSync(p, { force: true });
        }

        // Scripts (§13.4): a user's script rule is listed without its code; agents can't add one.
        api.setRules([{ id: SCRIPT_ID, enabled: true, name: 'suite script', match: { url: 'https://example.invalid/*' }, action: { kind: 'script', code: `function onRequest(r) { /* ${SCRIPT_MARK} */ return r }` } } as Rule, ...api.getRules()]);
        const lr = await mcpCall('list_rules');
        const listed = (lr.result.rules ?? []).find((r: any) => r.id === SCRIPT_ID);
        if (lr.isError || !listed || JSON.stringify(listed.action) !== '{"kind":"script"}' || lr.text.includes(SCRIPT_MARK)) f.push(`list_rules script view: ${lr.text.slice(0, 300)}`);
        const sq = await client!.callTool({ name: 'add_sequence', arguments: { url: 'https://example.invalid/*', steps: [{ kind: 'script', code: 'x' }] } }).catch((e: unknown) => ({ isError: true, content: [{ type: 'text', text: String(e) }] }));
        if (!(sq as any).isError) f.push('add_sequence accepted a script step');
        if (api.getRules().some((r) => r.id !== SCRIPT_ID && r.action.kind === 'script')) f.push('an agent call added a script rule');
        api.setRules(api.getRules().filter((r) => r.id !== SCRIPT_ID));

        // Screenshot (§13.8): image content + JSON; "not supported" devices are skipped.
        const shot: any = await client!.callTool({ name: 'take_screenshot', arguments: { sessionId } });
        const shotText = (shot.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
        if (shot.isError) {
          if (/not supported|cannot take|unsupported/i.test(shotText)) notes.push(`take_screenshot skipped: ${shotText.slice(0, 120)}`);
          else f.push(`take_screenshot: ${shotText.slice(0, 300)}`);
        } else {
          const img = (shot.content ?? []).find((c: any) => c.type === 'image');
          const png = img ? Buffer.from(img.data, 'base64') : Buffer.alloc(0);
          if (!img || img.mimeType !== 'image/png' || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') f.push(`take_screenshot image: ${JSON.stringify(img ?? null).slice(0, 120)}`);
          const meta = JSON.parse(shotText);
          if (!meta.path || !fs.existsSync(meta.path) || !slashed(String(meta.path)).includes('/flutter_intercept/screenshots/') || !Array.isArray(meta.recentRequests)) f.push(`take_screenshot meta: ${shotText.slice(0, 300)}`);
          if (meta.recentRequests?.length > 10) f.push(`take_screenshot recentRequests: ${meta.recentRequests.length}`);
          if (leaks(shotText).length) f.push(`take_screenshot leaks ${leaks(shotText).join(', ')}`);
          notes.push(`screenshot ${meta.method} ${meta.width}x${meta.height}, ${meta.recentRequests?.length ?? 0} recent requests`);
        }
        const s2 = await mcpCall('stop_app', { sessionId });
        if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
        else sessionId = undefined;
        out.output = notes.join('; ');
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
        out.output = notes.join('; ');
      } finally {
        api.setRules(api.getRules().filter((r) => r.id !== SCRIPT_ID));
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.8.0 (CONTRACTS §14.2 / §14.3) over MCP: a TLS passthrough host is listed as a tunnel (not decrypted, bytes
    // counted, get_request explains, get_frames refused); get_status lists the passthrough hosts and a client
    // certificate that can't load (pattern + problem, never the path).
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.8.0 over MCP: TLS passthrough tunnel, client-certificate status`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      let sessionId: string | undefined;
      const notes: string[] = [];
      const fiCfg = vscode.workspace.getConfiguration('flutterIntercept');
      const HOST = 'jsonplaceholder.typicode.com';
      const MISSING = `/nonexistent-fi-suite-${Date.now()}/client.p12`;
      try {
        await fiCfg.update('tlsPassthrough', [HOST], vscode.ConfigurationTarget.Global);
        await fiCfg.update('clientCertificates', [{ host: 'mtls.fi-suite.invalid', pfx: MISSING }], vscode.ConfigurationTarget.Global);
        await sleep(1000);
        client = await connect();
        const st = await mcpCall('get_status', {});
        if (st.isError || !(st.result.tlsPassthrough ?? []).includes(HOST)) f.push(`get_status tlsPassthrough: ${JSON.stringify(st.result.tlsPassthrough)}`);
        const certs: any[] = st.result.clientCertificates ?? [];
        const c0 = certs.find((c) => c.host === 'mtls.fi-suite.invalid');
        if (!c0 || c0.loaded !== false || !/not found/.test(c0.problem ?? '')) f.push(`get_status clientCertificates: ${JSON.stringify(certs).slice(0, 300)}`);
        if (st.text.includes(MISSING)) f.push('get_status leaks the certificate path');
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
        let tunnel: any;
        for (const deadline = Date.now() + 120_000; !tunnel && Date.now() < deadline; ) {
          const r = await mcpCall('list_requests', { kind: 'tunnel', sinceMs: since });
          // the app keeps its connection alive: an open tunnel that already carried the response counts too
          tunnel = (r.result.items ?? []).find((i: any) => String(i.url).includes(HOST) && (i.bytesReceived ?? 0) > 0);
          if (!tunnel) await sleep(500);
        }
        if (!tunnel) f.push(`no tunnel to ${HOST} carried data`);
        if (tunnel) {
          if (tunnel.method !== 'CONNECT' || tunnel.notDecrypted !== true || !(tunnel.bytesSent > 0)) f.push(`tunnel summary: ${JSON.stringify(tunnel).slice(0, 300)}`);
          const d = await mcpCall('get_request', { id: tunnel.id });
          if (d.isError || !/without decryption/.test(d.result.tunnel?.notDecrypted ?? '') || d.result.responseBody || d.result.requestBody) f.push(`get_request tunnel: ${d.text.slice(0, 300)}`);
          const fr = await mcpCall('get_frames', { id: tunnel.id });
          if (!fr.isError) f.push('get_frames on a tunnel was not refused');
          notes.push(`tunnel ${tunnel.bytesSent}/${tunnel.bytesReceived} bytes`);
        }
        // Nothing to the passthrough host was decrypted.
        const plain = await mcpCall('list_requests', { url: `https://${HOST}/*`, kind: 'http', sinceMs: since });
        if (plain.isError || plain.result.total !== 0) f.push(`decrypted requests to a passthrough host: ${plain.text.slice(0, 200)}`);
        const s2 = await mcpCall('stop_app', { sessionId });
        if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
        else sessionId = undefined;
        out.output = notes.join('; ');
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
        out.output = notes.join('; ');
      } finally {
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await Promise.resolve(fiCfg.update('tlsPassthrough', undefined, vscode.ConfigurationTarget.Global)).catch(() => undefined);
        await Promise.resolve(fiCfg.update('clientCertificates', undefined, vscode.ConfigurationTarget.Global)).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.10.0 (CONTRACTS §16.4) over MCP: the demo's gRPC calls (samples/demo_app/lib/grpc_demo.dart against
    // scripts/e2e/grpc_server, h2c). Opt-in: FI_AGENT_GRPC=1 once that server runs (run_device.sh --grpc starts it).
    // list_requests kind "grpc", get_request (gRPC info, trailers, schema-decoded messages), get_frames,
    // get_grpc_schema (method + skeleton), add_grpc_mock with JSON messages (times 1) and with an error status,
    // assert_traffic expect.grpcStatus, both after hot restarts; get_status grpc.
    // v0.12.0 (CONTRACTS §18): add_rewrite of a response header the demo prints (x-demo-server) plus a trailer, and
    // resend_request grpc.messagesJson (the resent call's status and decoded response).
    // v0.11.0 (CONTRACTS §17): a response breakpoint edited through resume_request grpc.messageJson (the app prints the
    // edited id), a mutate rule on the response message, and save_recording → replay_recording (fallback "fail").
    if (process.env.FI_AGENT_GRPC === '1') {
      const GET_ORDER = '/demo.orders.v1.OrderService/GetOrder';
      // The demo's gRPC batch runs only with GRPC_PORT (lib/grpc_demo.dart): the server's h2c port, FI_GRPC_PORT.
      const grpcPort = Number(process.env.FI_GRPC_PORT) || 50051;
      const grpcDartCfg = vscode.workspace.getConfiguration('dart');
      const grpcRunArgsBefore = grpcDartCfg.inspect<string[]>('flutterRunAdditionalArgs')?.globalValue;
      await grpcDartCfg.update('flutterRunAdditionalArgs', [...(grpcRunArgsBefore ?? []), `--dart-define=GRPC_PORT=${grpcPort}`], vscode.ConfigurationTarget.Global);
      try {
      for (const dev of devices) {
        const out: RunOutcome = { name: `AGENT ${dev} v0.10.0 over MCP: gRPC list/get/frames, get_grpc_schema, add_grpc_mock, assert grpcStatus`, output: '', proxyHits: [], failures: [], ms: 0 };
        const f = out.failures;
        const t0 = Date.now();
        let sessionId: string | undefined;
        const notes: string[] = [];
        const ruleIds: string[] = [];
        try {
          client = await connect();
          const st = await mcpCall('get_status', {});
          if (st.isError || st.result.grpc?.enabled !== true) f.push(`get_status grpc: ${JSON.stringify(st.result.grpc)}`);
          const since = Date.now();
          const l = await mcpCall('launch_app', { deviceId: dev });
          sessionId = l.result.sessionId;
          if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
          const w = await mcpCall('wait_for_request', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: since, timeoutMs: 120_000 });
          if (w.isError || w.result.timedOut) throw new Error(`no gRPC GetOrder call (is the e2e gRPC server running?): ${w.text.slice(0, 200)}`);
          const list = await mcpCall('list_requests', { kind: 'grpc', sinceMs: since });
          if (list.isError || !(list.result.total > 0) || (list.result.items ?? []).some((i: any) => i.kind !== 'grpc')) f.push(`list_requests kind grpc: ${list.text.slice(0, 300)}`);
          const g = await mcpCall('get_request', { id: w.result.id });
          if (g.isError || typeof g.result.grpc?.code !== 'number' || g.result.grpc?.method !== 'GetOrder') f.push(`get_request grpc: ${g.text.slice(0, 300)}`);
          const msgs: any[] = g.result.messages ?? [];
          if (!msgs.some((m) => m.dir === 'receive' && m.via === 'schema' && m.json && typeof m.json === 'object')) f.push(`get_request messages not schema-decoded: ${JSON.stringify(msgs).slice(0, 300)}`);
          if (g.result.grpc?.code === 0 && g.result.responseTrailers?.['x-demo-trailer'] !== 'done') f.push(`trailers: ${JSON.stringify(g.result.responseTrailers)}`);
          const fr = await mcpCall('get_frames', { id: w.result.id });
          if (fr.isError || !(fr.result.frames ?? []).every((x: any) => x.kind === 'message')) f.push(`get_frames: ${fr.text.slice(0, 300)}`);
          notes.push(`GetOrder → ${g.result.grpc?.status}, ${msgs.length} message(s) decoded via ${[...new Set(msgs.map((m) => m.via))].join('/')}`);

          const sch = await mcpCall('get_grpc_schema', { method: GET_ORDER });
          if (sch.isError || sch.result.available !== true || sch.result.responseType !== 'demo.orders.v1.Order' || typeof sch.result.responseSkeleton !== 'object') f.push(`get_grpc_schema: ${sch.text.slice(0, 300)}`);
          const all = await mcpCall('get_grpc_schema', {});
          if (all.isError || !(all.result.methods ?? []).some((m: any) => m.path === GET_ORDER)) f.push(`get_grpc_schema list: ${all.text.slice(0, 300)}`);

          // A JSON mock for the next call only.
          const mk = await mcpCall('add_grpc_mock', { url: `*${GET_ORDER}`, messages: [{ ...(sch.result.responseSkeleton ?? {}), id: 'fi-mocked-order' }], times: 1, name: 'order mock' });
          if (mk.isError || !mk.result.ruleId) throw new Error(`add_grpc_mock: ${mk.text.slice(0, 300)}`);
          ruleIds.push(mk.result.ruleId);
          const bad = await mcpCall('add_grpc_mock', { url: `*${GET_ORDER}`, messages: [{ noSuchField: 1 }] });
          if (!bad.isError || !/noSuchField/.test(bad.text)) f.push(`add_grpc_mock with a bad field was not refused: ${bad.text.slice(0, 200)}`);
          let restartAt = Date.now();
          let h = await mcpCall('hot_restart', { sessionId });
          if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
          const wm = await mcpCall('wait_for_request', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: restartAt, timeoutMs: 90_000 });
          if (wm.isError || wm.result.timedOut || wm.result.matchedRuleId !== mk.result.ruleId || wm.result.state !== 'mocked') f.push(`grpc mock did not answer: ${wm.text.slice(0, 300)}`);
          else {
            const gm = await mcpCall('get_request', { id: wm.result.id });
            if (!JSON.stringify(gm.result.messages ?? []).includes('fi-mocked-order')) f.push(`mocked message not seen: ${gm.text.slice(0, 300)}`);
          }

          // An error status for every call, asserted by name.
          const err = await mcpCall('add_grpc_mock', { service: 'demo.orders.v1.OrderService', method: 'GetOrder', code: 'UNAVAILABLE', message: 'fi-suite down' });
          if (err.isError || !err.result.ruleId) throw new Error(`add_grpc_mock (error): ${err.text.slice(0, 300)}`);
          ruleIds.push(err.result.ruleId);
          restartAt = Date.now();
          h = await mcpCall('hot_restart', { sessionId });
          if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
          const as = await mcpCall('assert_traffic', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: restartAt, withinMs: 90_000, expect: { grpcStatus: 'UNAVAILABLE' } });
          if (as.isError || as.result.pass !== true) f.push(`assert_traffic grpcStatus: ${as.text.slice(0, 300)}`);
          const asBad = await mcpCall('assert_traffic', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: restartAt, expect: { grpcStatus: 0 } });
          if (asBad.isError || asBad.result.pass !== false) f.push(`assert_traffic grpcStatus 0 should fail: ${asBad.text.slice(0, 300)}`);
          notes.push(`mock → ${wm.result.state}; error mock asserted ${as.result.pass ? 'UNAVAILABLE' : 'FAILED'}`);
          for (const id of ruleIds.splice(0)) await mcpCall('remove_rule', { ruleId: id });

          // ---- v0.11.0 (CONTRACTS §17): breakpoint + edit, mutate, record → replay ----
          const session = sessions.get(sessionId!);
          const unaryLine = async (from: number, re: RegExp, what: string) => {
            if (!session) return f.push('session object not seen');
            await waitFor(() => outputOf(session).slice(from).split(/\r?\n/).find((l) => /DEMO_RESULT grpc_unary /.test(l) && re.test(l)) || undefined, 120_000, 250).catch(() =>
              f.push(`${what}: the app did not print it: ${outputOf(session).slice(from).split(/\r?\n/).filter((l) => l.includes('grpc_unary')).join(' | ').slice(0, 300)}`),
            );
          };
          // Rules with `times` are spent by whichever matching call comes first: let the previous gRPC batch finish
          // (its last calls — NOT_FOUND, isolate, TLS — would otherwise use them up) before adding the next rule.
          const batchIdle = async () => {
            if (!session) return;
            await waitFor(() => {
              // The latest batch: a hot restart may cut an earlier one short (its `start` never gets a `done`).
              const o = outputOf(session);
              const lastStart = o.lastIndexOf('DEMO_GRPC start');
              return lastStart >= 0 && o.indexOf('DEMO_GRPC done', lastStart) > lastStart ? true : undefined;
            }, 120_000, 250).catch(() => f.push('the previous gRPC batch never finished'));
          };
          // 1. A response breakpoint (once): edit the held Order's id through resume_request grpc.messageJson.
          await batchIdle();
          const bp = await mcpCall('add_breakpoint', { url: `*${GET_ORDER}`, phase: 'response', times: 1, name: 'grpc bp' });
          if (bp.isError || !bp.result.ruleId) throw new Error(`add_breakpoint (gRPC): ${bp.text.slice(0, 300)}`);
          ruleIds.push(bp.result.ruleId);
          let from = session ? outputOf(session).length : 0;
          restartAt = Date.now();
          h = await mcpCall('hot_restart', { sessionId });
          if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
          let editedId: string | undefined;
          for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
            const items: any[] = (await mcpCall('list_paused', {})).result.items ?? [];
            const p = items.find((x) => x.kind === 'grpc' && String(x.url).endsWith(GET_ORDER));
            if (!p) {
              if (editedId) break;
              await sleep(300);
              continue;
            }
            if (p.grpcPause?.kind === 'message' && p.grpcPause.dir === 'receive' && !editedId) {
              if (p.grpcPause.via !== 'schema' || typeof p.grpcPause.json !== 'object') f.push(`list_paused grpcPause not decoded: ${JSON.stringify(p.grpcPause).slice(0, 300)}`);
              const r = await mcpCall('resume_request', { id: p.id, grpc: { messageJson: { ...p.grpcPause.json, id: 'fi-bp-edited' } } });
              if (r.isError) f.push(`resume_request grpc.messageJson: ${r.text.slice(0, 300)}`);
              editedId = p.id;
            } else {
              const r = await mcpCall('resume_request', { id: p.id }); // the end of the call, or another message: unchanged
              if (r.isError) f.push(`resume_request (unchanged): ${r.text.slice(0, 200)}`);
            }
          }
          if (!editedId) f.push('no gRPC message pause for GetOrder appeared in list_paused');
          await unaryLine(from, /fi-bp-edited/, 'breakpoint edit');
          for (const id of ruleIds.splice(0)) await mcpCall('remove_rule', { ruleId: id }).catch(() => undefined);

          // 2. A mutate rule on the response message (once).
          await batchIdle();
          const mu = await mcpCall('add_mutation', { url: `*${GET_ORDER}`, ops: [{ path: '$.id', op: 'set', value: 'fi-mutated' }], times: 1, name: 'grpc mutate' });
          if (mu.isError || !mu.result.ruleId) throw new Error(`add_mutation (gRPC): ${mu.text.slice(0, 300)}`);
          ruleIds.push(mu.result.ruleId);
          from = session ? outputOf(session).length : 0;
          restartAt = Date.now();
          h = await mcpCall('hot_restart', { sessionId });
          if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
          await unaryLine(from, /fi-mutated/, 'mutate rule'); // the demo prints id, not customerEmail
          for (const id of ruleIds.splice(0)) await mcpCall('remove_rule', { ruleId: id }).catch(() => undefined);

          // 3. Record a clean run, replay it with fallback "fail": GetOrder is answered from the recording.
          await batchIdle();
          from = session ? outputOf(session).length : 0;
          const cleanAt = Date.now();
          h = await mcpCall('hot_restart', { sessionId });
          if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
          const okRun = await mcpCall('assert_traffic', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: cleanAt, withinMs: 90_000, expect: { count: { min: 2 } } });
          if (okRun.isError || okRun.result.pass !== true) f.push(`clean run before recording: ${okRun.text.slice(0, 300)}`);
          await batchIdle();
          const sv = await mcpCall('save_recording', { name: 'fi grpc suite', url: `*${GET_ORDER}`, sinceMs: cleanAt });
          if (sv.isError || !(sv.result.grpc >= 2)) throw new Error(`save_recording (gRPC): ${sv.text.slice(0, 300)}`);
          const rp = await mcpCall('replay_recording', { id: sv.result.id, fallback: 'fail' });
          if (rp.isError || rp.result.replaying !== true) throw new Error(`replay_recording: ${rp.text.slice(0, 300)}`);
          try {
            from = session ? outputOf(session).length : 0;
            const replayAt = Date.now();
            h = await mcpCall('hot_restart', { sessionId });
            if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
            const wr = await mcpCall('wait_for_request', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: replayAt, timeoutMs: 90_000 });
            if (wr.isError || wr.result.timedOut || !/Replayed/.test(String(wr.result.simulated ?? ''))) f.push(`replayed GetOrder: ${wr.text.slice(0, 300)}`);
            await unaryLine(from, /A-1001/, 'replayed GetOrder');
            // the NOT_FOUND call is told apart by its request message (requestHash): still code 5
            const nf = await mcpCall('assert_traffic', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: replayAt, withinMs: 30_000, expect: { count: { min: 2 } } });
            const ids: string[] = nf.result.ids ?? [];
            const codes: number[] = [];
            for (const id of ids) codes.push((await mcpCall('get_request', { id, includeBodies: false })).result.grpc?.code);
            if (!codes.includes(0) || !codes.includes(5)) f.push(`replayed statuses: ${JSON.stringify(codes)}`);
            notes.push(`breakpoint edit seen, mutate seen, replay → codes ${codes.join('/')}`);
          } finally {
            await mcpCall('replay_recording', {}).catch(() => undefined);
          }

          // ---- v0.12.0 (CONTRACTS §18): a response-header rewrite the demo prints, resend with messagesJson ----
          // 4. Rewrite x-demo-server (the demo prints it as "server") on the unary call.
          await batchIdle();
          const anyCall = (await mcpCall('list_requests', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: cleanAt, limit: 1 })).result.items?.[0];
          const grpcOrigin = anyCall ? new URL(anyCall.url).origin : `http://127.0.0.1:${grpcPort}`;
          const rwr = await mcpCall('add_rewrite', { url: `${grpcOrigin}${GET_ORDER}`, response: { setHeaders: { 'x-demo-server': 'fi-rewritten' }, setTrailers: { 'x-fi-trailer': 'set' } }, name: 'grpc rewrite' });
          if (rwr.isError || !rwr.result.ruleId) throw new Error(`add_rewrite (gRPC): ${rwr.text.slice(0, 300)}`);
          ruleIds.push(rwr.result.ruleId);
          from = session ? outputOf(session).length : 0;
          const rewriteAt = Date.now();
          h = await mcpCall('hot_restart', { sessionId });
          if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
          await unaryLine(from, /fi-rewritten/, 'response-header rewrite');
          const rwCall = await mcpCall('wait_for_request', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: rewriteAt, timeoutMs: 60_000 });
          if (!rwCall.isError && !rwCall.result.timedOut) {
            const t = (await mcpCall('get_request', { id: rwCall.result.id, includeBodies: false })).result.responseTrailers ?? {};
            if (t['x-fi-trailer'] !== 'set') f.push(`rewritten trailer missing: ${JSON.stringify(t).slice(0, 200)}`);
          }
          for (const id of ruleIds.splice(0)) await mcpCall('remove_rule', { ruleId: id }).catch(() => undefined);

          // 5. Resend the clean run's unary GetOrder with another order id (messagesJson): the server answers it.
          await batchIdle();
          const clean = ((await mcpCall('list_requests', { url: `*${GET_ORDER}`, kind: 'grpc', sinceMs: cleanAt, limit: 50 })).result.items ?? []) as any[];
          const unary = clean.find((x) => x.grpc?.code === 0 && !x.matchedRuleId && !x.initiator && !x.simulated);
          if (!unary) f.push(`no clean GetOrder call to resend: ${JSON.stringify(clean).slice(0, 300)}`);
          else {
            const rs = await mcpCall('resend_request', { id: unary.id, grpc: { messagesJson: [{ id: 'A-2002', includeItems: false }] } });
            if (rs.isError || !rs.result.id) f.push(`resend_request grpc: ${rs.text.slice(0, 300)}`);
            else {
              let g: any;
              for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
                g = (await mcpCall('get_request', { id: rs.result.id })).result;
                if (g.state && g.state !== 'pending') break;
                await sleep(300);
              }
              const got = (g?.messages ?? []).find((m: any) => m.dir === 'receive');
              if (g?.grpc?.code !== 0 || got?.json?.id !== 'A-2002' || g?.initiator !== 'agent') f.push(`resent GetOrder: ${JSON.stringify(g).slice(0, 400)}`);
              notes.push(`rewrite seen; resend → ${g?.grpc?.status} ${got?.json?.id}`);
            }
          }

          const s2 = await mcpCall('stop_app', { sessionId });
          if (s2.isError || s2.result.stopped !== 1) f.push(`stop_app: ${s2.text.slice(0, 200)}`);
          else sessionId = undefined;
          out.output = notes.join('; ');
        } catch (e) {
          f.push(`exception: ${(e as Error).message}`);
          out.output = notes.join('; ');
        } finally {
          for (const id of ruleIds) await mcpCall('remove_rule', { ruleId: id }).catch(() => undefined);
          if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
          await client?.close().catch(() => undefined);
          client = undefined;
        }
        out.ms = Date.now() - t0;
        results.push(out);
        console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
      }
      } finally {
        await grpcDartCfg.update('flutterRunAdditionalArgs', grpcRunArgsBefore, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
      }
    }

    // v0.15.0 (CONTRACTS §21.15 #6) over MCP: mock from a collection, the agent's loop. A Postman collection written
    // into the demo workspace answers users/1 (two examples); users/3 is not in it. import_collection → set baseUrl
    // (team) → launch → wait (its `collection` names the example) → set_collection {example: {request}} (for me) →
    // hot restart → 404 → reset → list_collections (overrides 0, seen.notInCollection has GET /users/{id}) → the shared
    // file has no diff from the "for me" changes. The workspace is restored afterwards.
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.15.0 collection mocks over MCP: import, example by request, reset, seen, no repo diff`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      const sharedPath = `${root}/.vscode/flutter-intercept.json`;
      const colRel = 'api/fi-suite.postman_collection.json';
      const colPath = `${root}/${colRel}`;
      const sharedBefore = fs.existsSync(sharedPath) ? fs.readFileSync(sharedPath, 'utf8') : undefined;
      const apiDirExisted = fs.existsSync(`${root}/api`);
      let sessionId: string | undefined;
      try {
        await whenFree(() => fs.mkdirSync(`${root}/api`, { recursive: true }));
        fs.writeFileSync(
          colPath,
          JSON.stringify({
            info: { name: 'FI suite', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
            item: [
              {
                name: 'User 1',
                request: { method: 'GET', url: '{{baseUrl}}/users/1' },
                response: [
                  { name: 'From the collection', code: 200, header: [{ key: 'Content-Type', value: 'application/json' }], body: '{"id":1,"name":"fi-collection-user"}' },
                  { name: 'Not found', code: 404, header: [{ key: 'Content-Type', value: 'application/json' }], body: '{"error":"not_found"}' },
                ],
              },
            ],
          }),
        );
        client = await connect();
        const imp = await mcpCall('import_collection', { file: colRel });
        const colId = imp.result.id as string;
        if (imp.isError || !colId) throw new Error(`import_collection: ${imp.text.slice(0, 300)}`);
        if (!(imp.result.unresolved ?? []).includes('baseUrl')) f.push(`import: baseUrl not unresolved: ${imp.text.slice(0, 200)}`);
        const v = await mcpCall('set_collection', { id: colId, variable: { name: 'baseUrl', value: 'https://jsonplaceholder.typicode.com' } });
        if (v.isError) throw new Error(`set_collection variable: ${v.text.slice(0, 300)}`);
        const sharedAfterTeam = fs.readFileSync(sharedPath, 'utf8');

        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
        const w = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: since, timeoutMs: 120_000 });
        if (w.isError || w.result.timedOut) throw new Error(`wait_for_request: ${w.text.slice(0, 300)}`);
        if (w.result.status !== 200 || w.result.collection?.example !== 'From the collection') f.push(`first answer: status ${w.result.status}, collection ${JSON.stringify(w.result.collection)}`);
        const g = await mcpCall('get_request', { id: w.result.id, includeBodies: true });
        if (!JSON.stringify(g.result).includes('fi-collection-user')) f.push(`get_request body: ${JSON.stringify(g.result.responseBody ?? '').slice(0, 200)}`);

        const sw = await mcpCall('set_collection', { id: colId, example: { request: w.result.id, name: 'Not found' } });
        if (sw.isError || !String(sw.result.note ?? '').includes('for you only')) f.push(`set_collection example by request: ${sw.text.slice(0, 300)}`);
        const restartAt = Date.now();
        const h = await mcpCall('hot_restart', { sessionId });
        if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
        const w2 = await mcpCall('wait_for_request', { url: USERS1, method: 'GET', sinceMs: restartAt, timeoutMs: 90_000 });
        if (w2.isError || w2.result.timedOut || w2.result.status !== 404 || w2.result.collection?.example !== 'Not found') f.push(`after switching: ${w2.text.slice(0, 300)}`);
        if (fs.readFileSync(sharedPath, 'utf8') !== sharedAfterTeam) f.push('a "for me" change wrote .vscode/flutter-intercept.json');

        const rs = await mcpCall('set_collection', { id: colId, reset: true });
        if (rs.isError) f.push(`reset: ${rs.text.slice(0, 200)}`);
        const lc = await mcpCall('list_collections');
        const st = (lc.result.collections ?? []).find((c: any) => c.id === colId);
        if (!st || st.overrides !== 0) f.push(`after reset: ${JSON.stringify(st).slice(0, 300)}`);
        const notIn = (st?.seen?.notInCollection ?? []) as { method: string; path: string }[];
        if (!notIn.some((n) => n.method === 'GET' && n.path === '/users/{id}')) f.push(`seen.notInCollection: ${JSON.stringify(st?.seen).slice(0, 300)}`);
        if (fs.readFileSync(sharedPath, 'utf8') !== sharedAfterTeam) f.push('reset wrote .vscode/flutter-intercept.json');
        out.output = `collection ${colId}: first ${w.result.status} (${w.result.collection?.example}), switched ${w2.result.status} (${w2.result.collection?.example}), seen ${JSON.stringify(notIn).slice(0, 120)}`;
        const s2 = await mcpCall('stop_app', { sessionId });
        if (!s2.isError) sessionId = undefined;
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
        // restore the workspace exactly
        if (sharedBefore === undefined) fs.rmSync(sharedPath, { force: true });
        else fs.writeFileSync(sharedPath, sharedBefore);
        await whenFree(() => fs.rmSync(colPath, { force: true }));
        if (!apiDirExisted) await whenFree(() => fs.rmSync(`${root}/api`, { recursive: true, force: true }));
      }
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.16.0 (CONTRACTS §22.11) over MCP: stateful mocks, the agent's loop. A Postman collection with GET/POST /todos
    // and GET/PATCH/DELETE /todos/:id (seed: one todo with id 0, so the app's first POST creates id 1, the record its
    // GET /todos/1 reads) is imported; the demo POSTs /todos and GETs /todos/1 in every batch. get_store lists the seed
    // → the app's POST is answered by the store (collection.store.op "create") → get_store has it → after a hot restart
    // the app's GET /todos/1 returns it → set_store {items: []} → a GET of the list (resend_request of the app's GET to
    // /todos) answers [] → the app's GET /todos/1 answers 404 → generate 500 → get_store {shape: true} stays small →
    // reset "data" → a snapshot save / load round trip (a record with a token-named field: the file and every tool
    // output stay free of SECRETS) → read-only access refuses set_store → "me" settings leave the shared file unchanged.
    // The workspace (shared file, collection, snapshot files) is restored afterwards.
    for (const dev of devices) {
      const out: RunOutcome = { name: `AGENT ${dev} v0.16.0 stateful mocks over MCP: get_store, the app's POST remembered, set_store, generate, shape, reset, snapshots, read-only`, output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const t0 = Date.now();
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      const sharedPath = `${root}/.vscode/flutter-intercept.json`;
      const colRel = 'api/fi-store.postman_collection.json';
      const colPath = `${root}/${colRel}`;
      const sharedBefore = fs.existsSync(sharedPath) ? fs.readFileSync(sharedPath, 'utf8') : undefined;
      const apiDirExisted = fs.existsSync(`${root}/api`);
      const fiDirExisted = fs.existsSync(`${root}/.vscode/flutter-intercept`);
      const TODOS = 'https://jsonplaceholder.typicode.com/todos';
      const TODO1 = `${TODOS}/1`;
      const agentCfg = vscode.workspace.getConfiguration('flutterIntercept');
      let colId: string | undefined;
      let sessionId: string | undefined;
      const notes: string[] = [];
      /** get_request until the exchange is final (a resend resolves once it is recorded). */
      const finished = async (id: string): Promise<any> => {
        const end = Date.now() + 30_000;
        for (;;) {
          const g = await mcpCall('get_request', { id, includeBodies: true });
          if (g.isError) throw new Error(`get_request ${id}: ${g.text.slice(0, 200)}`);
          if (!['pending', 'paused-request', 'paused-response'].includes(g.result.state) || Date.now() > end) return g.result;
          await sleep(300);
        }
      };
      const todosCount = async (): Promise<number | undefined> => {
        const s = await mcpCall('get_store', { id: colId });
        return (s.result.resources ?? []).find((r: any) => r.name === 'todos')?.count;
      };
      try {
        const json = [{ key: 'Content-Type', value: 'application/json' }];
        const todoUrl = (path: string[]) => ({ raw: `{{baseUrl}}/${path.join('/')}`, host: ['{{baseUrl}}'], path, ...(path.includes(':id') ? { variable: [{ key: 'id', value: '0' }] } : {}) });
        // a token-named field in the seed: get_store, exchange bodies and the snapshot must never show its value
        const seed = { id: 0, title: 'fi-store seeded todo', completed: false, userId: 1, apiToken: SECRETS[1] };
        await whenFree(() => fs.mkdirSync(`${root}/api`, { recursive: true }));
        fs.writeFileSync(
          colPath,
          JSON.stringify({
            info: { name: 'FI store', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
            item: [
              { name: 'List todos', request: { method: 'GET', url: todoUrl(['todos']) }, response: [{ name: 'OK', code: 200, header: json, body: JSON.stringify([seed]) }] },
              {
                name: 'Create todo',
                request: { method: 'POST', header: json, body: { mode: 'raw', raw: '{"title":"x","completed":false,"userId":1}' }, url: todoUrl(['todos']) },
                response: [{ name: 'Created', code: 201, header: json, body: '{"id":201,"title":"x","completed":false,"userId":1}' }],
              },
              { name: 'Get todo', request: { method: 'GET', url: todoUrl(['todos', ':id']) }, response: [{ name: 'OK', code: 200, header: json, body: JSON.stringify(seed) }] },
              {
                name: 'Update todo',
                request: { method: 'PATCH', header: json, body: { mode: 'raw', raw: '{"completed":true}' }, url: todoUrl(['todos', ':id']) },
                response: [{ name: 'OK', code: 200, header: json, body: JSON.stringify({ ...seed, completed: true }) }],
              },
              { name: 'Delete todo', request: { method: 'DELETE', url: todoUrl(['todos', ':id']) }, response: [{ name: 'Deleted', code: 204, header: [], body: '' }] },
            ],
          }),
        );
        client = await connect();
        const imp = await mcpCall('import_collection', { file: colRel });
        colId = imp.result.id as string;
        if (imp.isError || !colId) throw new Error(`import_collection: ${imp.text.slice(0, 300)}`);
        const v = await mcpCall('set_collection', { id: colId, variable: { name: 'baseUrl', value: 'https://jsonplaceholder.typicode.com' } });
        if (v.isError) throw new Error(`set_collection variable: ${v.text.slice(0, 300)}`);
        const sharedAfterTeam = fs.readFileSync(sharedPath, 'utf8');

        // get_store: the overview, then the seeded records (redacted)
        const st = await mcpCall('get_store', { id: colId });
        const todosView = (st.result.resources ?? []).find((r: any) => r.name === 'todos');
        if (st.isError || !todosView?.remembers) throw new Error(`get_store: todos does not remember: ${st.text.slice(0, 300)}`);
        const seedCount = todosView.count as number;
        const seeded = await mcpCall('get_store', { id: colId, resource: 'todos' });
        if (seeded.result.total !== seedCount || seeded.result.items?.[0]?.apiToken !== '[redacted]') f.push(`get_store todos: ${seeded.text.slice(0, 300)}`);

        // the app's POST is answered by the store and remembered
        const since = Date.now();
        const l = await mcpCall('launch_app', { deviceId: dev });
        sessionId = l.result.sessionId;
        if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
        const post = await mcpCall('wait_for_request', { url: TODOS, method: 'POST', sinceMs: since, timeoutMs: 120_000 });
        if (post.isError || post.result.timedOut) throw new Error(`wait_for_request POST: ${post.text.slice(0, 300)}`);
        const created = post.result.collection?.store;
        if (post.result.status !== 201 || created?.op !== 'create' || created?.resource !== 'todos' || !created?.itemId) f.push(`the app's POST: status ${post.result.status}, collection ${JSON.stringify(post.result.collection)}`);
        if (created?.itemId !== '1') f.push(`created id ${created?.itemId} (expected 1: the seed's max id is 0)`);
        await mcpCall('wait_for_request', { url: TODO1, method: 'GET', sinceMs: since, timeoutMs: 60_000 }); // the batch's GET, before or after the POST
        await mcpCall('wait_for_request', { url: TODOS, method: 'GET', sinceMs: since, timeoutMs: 60_000 }); // its list, sent after the POST: must not land after the restart
        const has = await mcpCall('get_store', { id: colId, resource: 'todos', filter: 'coffee beans' });
        if (!(has.result.items ?? []).some((r: any) => String(r.id) === String(created?.itemId))) f.push(`get_store after the POST: ${has.text.slice(0, 300)}`);

        // hot restart: the app's GET /todos/1 reads what it created
        let restartAt = Date.now();
        let h = await mcpCall('hot_restart', { sessionId });
        if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
        const read = await mcpCall('wait_for_request', { url: TODO1, method: 'GET', sinceMs: restartAt, timeoutMs: 90_000 });
        await mcpCall('wait_for_request', { url: TODOS, method: 'POST', sinceMs: restartAt, timeoutMs: 60_000 }); // that batch's POST and the list after it, so they can't land later
        await mcpCall('wait_for_request', { url: TODOS, method: 'GET', sinceMs: restartAt, timeoutMs: 60_000 });
        if (read.isError || read.result.timedOut || read.result.status !== 200 || read.result.collection?.store?.op !== 'get') f.push(`GET /todos/1 after the restart: ${read.text.slice(0, 300)}`);
        else {
          const g = await mcpCall('get_request', { id: read.result.id, includeBodies: true });
          if (!JSON.stringify(g.result.responseBody ?? '').includes('coffee beans')) f.push(`GET /todos/1 body: ${JSON.stringify(g.result.responseBody ?? '').slice(0, 200)}`);
        }

        // set_store {items: []}: counts only (the app's own GET /todos after the next restart shows the list)
        const empty = await mcpCall('set_store', { id: colId, resource: 'todos', items: [] });
        if (empty.isError || empty.result.count !== 0 || empty.result.items !== undefined) f.push(`set_store items []: ${empty.text.slice(0, 300)}`);
        restartAt = Date.now();
        h = await mcpCall('hot_restart', { sessionId });
        if (h.isError) f.push(`hot_restart 2: ${h.text.slice(0, 200)}`);
        const gone = await mcpCall('wait_for_request', { url: TODO1, method: 'GET', sinceMs: restartAt, timeoutMs: 90_000 });
        const post2 = await mcpCall('wait_for_request', { url: TODOS, method: 'POST', sinceMs: restartAt, timeoutMs: 60_000 });
        if (gone.isError || gone.result.timedOut || gone.result.status !== 404 || gone.result.collection?.store?.op !== 'get') f.push(`GET /todos/1 after emptying: ${gone.text.slice(0, 300)}`);
        // The batch lists the todos after its POST: the emptied list now holds only that new record.
        const listed = await mcpCall('wait_for_request', { url: TODOS, method: 'GET', sinceMs: restartAt, timeoutMs: 60_000 });
        if (listed.isError || listed.result.timedOut || listed.result.status !== 200 || listed.result.collection?.store?.op !== 'list') f.push(`the app's GET /todos after emptying: ${listed.text.slice(0, 300)}`);
        else {
          const lg = await mcpCall('get_request', { id: listed.result.id, includeBodies: true });
          let items: any[] | undefined;
          try {
            const raw = lg.result.responseBody;
            items = JSON.parse(typeof raw === 'string' ? raw : String(raw?.text ?? ''));
          } catch {
            items = undefined;
          }
          const newId = post2.result?.collection?.store?.itemId;
          if (!Array.isArray(items) || items.length !== 1 || String(items[0]?.id) !== String(newId)) f.push(`the app's GET /todos after emptying: expected only the new record ${newId}, got ${JSON.stringify(items ?? lg.result.responseBody).slice(0, 200)}`);
        }

        // generate 500, then a shape: small output
        const gen = await mcpCall('set_store', { id: colId, resource: 'todos', generate: { count: 500 } });
        if (gen.isError || !(gen.result.count >= 500)) f.push(`generate: ${gen.text.slice(0, 300)}`);
        const shape = await mcpCall('get_store', { id: colId, resource: 'todos', shape: true });
        if (shape.isError || shape.result.items !== undefined || !shape.result.shape || !(shape.result.total >= 500) || shape.text.length > 4000) f.push(`get_store shape (${shape.text.length} chars): ${shape.text.slice(0, 300)}`);

        // reset "data": back to the seed
        const reset = await mcpCall('set_store', { id: colId, resource: 'todos', reset: 'data' });
        if (reset.isError || reset.result.count !== seedCount) f.push(`reset data: ${reset.text.slice(0, 300)}`);

        // snapshot round trip with a token-named field
        const put = await mcpCall('set_store', { id: colId, resource: 'todos', put: { id: 900, title: 'fi-store secret holder', completed: false, userId: 1, accessToken: SECRETS[0] } });
        if (put.isError) f.push(`set_store put: ${put.text.slice(0, 200)}`);
        const shown = await mcpCall('get_store', { id: colId, resource: 'todos', filter: 'secret holder' });
        if (shown.result.items?.[0]?.accessToken !== '[redacted]') f.push(`get_store of the put record: ${shown.text.slice(0, 200)}`);
        const before = await todosCount();
        const save = await mcpCall('store_snapshot', { id: colId, action: 'save', name: 'fi-suite' });
        const snapRel = `.vscode/flutter-intercept/snapshots/${colId}/fi-suite.json`;
        if (save.isError || save.result.path !== snapRel) f.push(`snapshot save: ${save.text.slice(0, 300)}`);
        const snapText = fs.existsSync(`${root}/${snapRel}`) ? fs.readFileSync(`${root}/${snapRel}`, 'utf8') : undefined;
        if (snapText === undefined) f.push(`no snapshot file at ${snapRel}`);
        else {
          const inFile = SECRETS.filter((s) => snapText.includes(s));
          if (inFile.length) f.push(`snapshot file holds ${inFile.join(', ')}`);
          if (!snapText.includes('fi-store secret holder')) f.push('snapshot file lacks the put record');
        }
        await mcpCall('set_store', { id: colId, resource: 'todos', items: [] });
        const load = await mcpCall('store_snapshot', { id: colId, action: 'load', name: 'fi-suite' });
        if (load.isError) f.push(`snapshot load: ${load.text.slice(0, 300)}`);
        const afterLoad = await todosCount();
        if (afterLoad !== before) f.push(`after load: ${afterLoad} todos, ${before} saved`);
        const del = await mcpCall('store_snapshot', { id: colId, action: 'delete', name: 'fi-suite' });
        if (del.isError || fs.existsSync(`${root}/${snapRel}`)) f.push(`snapshot delete: ${del.text.slice(0, 200)}`);

        // "me" settings and data changes leave the shared file alone
        const off = await mcpCall('set_store', { id: colId, resource: 'todos', remembers: false });
        if (off.isError || off.result.remembers !== false) f.push(`remembers false: ${off.text.slice(0, 200)}`);
        if (fs.readFileSync(sharedPath, 'utf8') !== sharedAfterTeam) f.push('a "me" store change or a data change wrote .vscode/flutter-intercept.json');
        const undo = await mcpCall('set_store', { id: colId, reset: 'settings' });
        if (undo.isError) f.push(`reset settings: ${undo.text.slice(0, 200)}`);
        if (fs.readFileSync(sharedPath, 'utf8') !== sharedAfterTeam) f.push('reset settings wrote .vscode/flutter-intercept.json');
        await mcpCall('set_store', { id: colId, reset: 'data' });

        const s2 = await mcpCall('stop_app', { sessionId });
        if (!s2.isError) sessionId = undefined;

        // read-only access refuses the two writes, get_store still answers
        await client.close().catch(() => undefined);
        await agentCfg.update('agent.access', 'readOnly', vscode.ConfigurationTarget.Global);
        await sleep(500);
        client = await connect();
        const ro = await mcpCall('set_store', { id: colId, resource: 'todos', items: [] });
        if (!ro.isError || !/access|read-?only/i.test(ro.text)) f.push(`set_store under readOnly: isError=${ro.isError} ${ro.text.slice(0, 200)}`);
        const roSnap = await mcpCall('store_snapshot', { id: colId, action: 'save', name: 'fi-ro' });
        if (!roSnap.isError || fs.existsSync(`${root}/.vscode/flutter-intercept/snapshots/${colId}/fi-ro.json`)) f.push(`store_snapshot under readOnly: ${roSnap.text.slice(0, 200)}`);
        const roRead = await mcpCall('get_store', { id: colId });
        if (roRead.isError) f.push(`get_store under readOnly: ${roRead.text.slice(0, 200)}`);
        notes.push(`seed ${seedCount}, created ${created?.itemId}, read ${read.result.status}, emptied → ${gone.result.status}, shape ${shape.text.length} chars, snapshot ${save.result.records ?? '?'} records (blanked ${JSON.stringify(save.result.blanked ?? [])})`);
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        await agentCfg.update('agent.access', undefined, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
        if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
        await client?.close().catch(() => undefined);
        client = undefined;
        // restore the workspace exactly
        if (sharedBefore === undefined) fs.rmSync(sharedPath, { force: true });
        else fs.writeFileSync(sharedPath, sharedBefore);
        await whenFree(() => fs.rmSync(colPath, { force: true }));
        if (!apiDirExisted) await whenFree(() => fs.rmSync(`${root}/api`, { recursive: true, force: true }));
        if (colId) fs.rmSync(`${root}/.vscode/flutter-intercept/snapshots/${colId}`, { recursive: true, force: true });
        if (!fiDirExisted) fs.rmSync(`${root}/.vscode/flutter-intercept`, { recursive: true, force: true });
      }
      out.output = notes.join('; ');
      out.ms = Date.now() - t0;
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }

    // v0.14.0 (CONTRACTS §20; opt-in FI_AGENT_MTLS=1 with scripts/e2e/mtls_server.mjs running, FI_MTLS_DIR = its --dir,
    // FI_MTLS_PORT = its --port; runTest passes NODE_EXTRA_CA_CERTS=<dir>/ca.pem so the proxy trusts that private CA):
    // the demo's Dio calls with the app's own client certificate. Run 1: the first call per port may fail once, then
    // the proxy passes those hosts through (tunnels with learnedPassthrough "client-certificate", get_status) and the
    // app's next calls succeed with its own certificate. Run 2 (client certificate added in user settings, PEM, no
    // passphrase): the learned hosts are forgotten and the calls are decrypted (200, clientCertificate set).
    if (process.env.FI_AGENT_MTLS === '1') {
      const dir = process.env.FI_MTLS_DIR ?? '';
      const mtlsPort = Number(process.env.FI_MTLS_PORT) || 48600;
      const b64 = (f: string) => fs.readFileSync(`${dir}/${f}`).toString('base64');
      const dartCfg = vscode.workspace.getConfiguration('dart');
      const fiCfg = vscode.workspace.getConfiguration('flutterIntercept');
      const runArgsBefore = dartCfg.inspect<string[]>('flutterRunAdditionalArgs')?.globalValue;
      const certsBefore = fiCfg.inspect<unknown>('clientCertificates')?.globalValue;
      await dartCfg.update(
        'flutterRunAdditionalArgs',
        [...(runArgsBefore ?? []), `--dart-define=MTLS_PORT=${mtlsPort}`, `--dart-define=MTLS_P12=${b64('client.p12')}`, '--dart-define=MTLS_PASS=demo-pass', `--dart-define=MTLS_CA=${b64('ca.pem')}`],
        vscode.ConfigurationTarget.Global,
      );
      try {
        for (const dev of devices) {
          const out: RunOutcome = { name: `AGENT ${dev} v0.14.0 over MCP: mTLS app — learned passthrough, the added client certificate decrypts, autoPassthrough off`, output: '', proxyHits: [], failures: [], ms: 0 };
          const f = out.failures;
          const t0 = Date.now();
          let sessionId: string | undefined;
          const notes: string[] = [];
          try {
            client = await connect();
            await mcpCall('clear_requests', {}).catch(() => undefined);
            const since = Date.now();
            const l = await mcpCall('launch_app', { deviceId: dev });
            sessionId = l.result.sessionId;
            if (l.isError || !sessionId) throw new Error(`launch_app: ${l.text.slice(0, 200)}`);
            const session = sessions.get(sessionId!);
            if (!session) throw new Error('session object not seen');
            const mtlsLines = (from: number, batch: number) =>
              waitFor(() => {
                const o = outputOf(session).slice(from);
                return o.includes(`DEMO_MTLS done ${batch}`) ? o.split(/\r?\n/).filter((x) => x.includes('DEMO_RESULT mtls_')) : undefined;
              }, 240_000, 500);
            // Run 1: rounds 2 and 3 must work (passed through with the app's own certificate).
            const r1 = await mtlsLines(0, 1);
            for (const label of ['mtls_strict_2', 'mtls_strict_3', 'mtls_nginx_2', 'mtls_nginx_3']) {
              const line = r1.find((x) => x.includes(`${label} `));
              if (!line || !/ 200 .*"client":"demo-app"/.test(line)) f.push(`run 1 ${label}: ${line ?? 'missing'}`);
            }
            notes.push(`run 1: ${r1.map((x) => x.replace(/.*DEMO_RESULT (\S+) (\S+).*/, '$1=$2')).join(' ')}`);
            const st = await mcpCall('get_status', {});
            const learned = (st.result.learnedPassthrough ?? []) as any[];
            for (const port of [mtlsPort, mtlsPort + 1]) {
              if (!learned.some((x) => x.port === port && x.reason === 'client-certificate')) f.push(`get_status learnedPassthrough ${port}: ${JSON.stringify(learned).slice(0, 300)}`);
            }
            const tunnels = ((await mcpCall('list_requests', { kind: 'tunnel', sinceMs: since, limit: 50 })).result.items ?? []) as any[];
            if (!tunnels.some((x) => x.learnedPassthrough?.reason === 'client-certificate')) f.push(`no learned tunnel: ${JSON.stringify(tunnels).slice(0, 300)}`);
            const failed = ((await mcpCall('list_requests', { url: `*:${mtlsPort}/whoami`, sinceMs: since, limit: 10 })).result.items ?? []) as any[];
            const first = failed.find((x) => x.learnedPassthrough && x.kind !== 'tunnel');
            if (first) {
              const g = (await mcpCall('get_request', { id: first.id })).result;
              if (!/needs the app's own client certificate/.test(String(g.error))) f.push(`failed request error: ${String(g.error).slice(0, 200)}`);
            } else notes.push('no failed first request recorded (the app may have reused nothing)');

            // Run 2: add the certificate (user settings, PEM), hot restart: every call decrypted and answered.
            await fiCfg.update(
              'clientCertificates',
              [
                { host: `localhost:${mtlsPort}`, cert: `${dir}/client.pem`, key: `${dir}/client.key` },
                { host: `localhost:${mtlsPort + 1}`, cert: `${dir}/client.pem`, key: `${dir}/client.key` },
              ],
              vscode.ConfigurationTarget.Global,
            );
            await waitFor(async () => {
              const s2 = (await mcpCall('get_status', {})).result;
              return (s2.clientCertificates ?? []).length === 2 && !(s2.learnedPassthrough ?? []).some((x: any) => x.port === mtlsPort) ? true : undefined;
            }, 20_000, 300).catch(() => f.push('the added certificates did not load / forget the learned hosts'));
            const from = outputOf(session).length;
            const restartAt = Date.now();
            const h = await mcpCall('hot_restart', { sessionId });
            if (h.isError) f.push(`hot_restart: ${h.text.slice(0, 200)}`);
            const r2 = await mtlsLines(from, 1).catch(() => mtlsLines(from, 2));
            for (const line of r2) if (!/ 200 .*"client":"demo-app"/.test(line)) f.push(`run 2: ${line.slice(0, 200)}`);
            const dec = ((await mcpCall('list_requests', { url: `*:${mtlsPort}/whoami`, sinceMs: restartAt, limit: 10 })).result.items ?? []) as any[];
            const ok = dec.find((x) => x.status === 200 && x.kind !== 'tunnel');
            if (!ok) f.push(`run 2 not decrypted: ${JSON.stringify(dec).slice(0, 300)}`);
            else {
              const g = (await mcpCall('get_request', { id: ok.id })).result;
              if (g.clientCertificate !== `localhost:${mtlsPort}`) f.push(`clientCertificate: ${g.clientCertificate}`);
            }
            notes.push(`run 2: ${r2.length} calls, decrypted ${dec.filter((x) => x.status === 200).length}`);

            // Run 3 (CONTRACTS §20.7): certificates removed and flutterIntercept.autoPassthrough off — nothing is passed
            // through, every call fails with the reason, the failed requests carry needsClientCertificate.
            await fiCfg.update('clientCertificates', certsBefore, vscode.ConfigurationTarget.Global);
            await fiCfg.update('autoPassthrough', false, vscode.ConfigurationTarget.Global);
            // Both settings applied (the certificates reload reads files, asynchronously) before the app runs again.
            await waitFor(async () => {
              const st3 = (await mcpCall('get_status', {})).result;
              return st3.autoPassthrough === false && !(st3.clientCertificates ?? []).length ? true : undefined;
            }, 20_000, 300).catch(() => f.push('get_status: autoPassthrough not false or certificates still loaded'));
            const from3 = outputOf(session).length;
            const offAt = Date.now();
            const h3 = await mcpCall('hot_restart', { sessionId });
            if (h3.isError) f.push(`hot_restart (off): ${h3.text.slice(0, 200)}`);
            const r3 = await mtlsLines(from3, 1).catch(() => mtlsLines(from3, 2));
            if (r3.some((x) => / 200 /.test(x))) {
              const all3 = ((await mcpCall('list_requests', { sinceMs: offAt - 5000, limit: 50 })).result.items ?? []) as any[];
              const brief = all3.filter((x) => /:486\d\d/.test(String(x.url))).map((x) => ({ u: x.url, k: x.kind, st: x.status, s: x.state, at: x.startedAt - offAt, cc: x.clientCertificate, l: x.learnedPassthrough?.reason, n: !!x.needsClientCertificate }));
              f.push(`run 3 (auto passthrough off) should fail: ${r3.map((x) => x.replace(/.*DEMO_RESULT (\S+ \S+ ms=\d+).*/, '$1')).join(' | ')} — exchanges ${JSON.stringify(brief).slice(0, 1500)}`);
            }
            const off = ((await mcpCall('list_requests', { url: `*:${mtlsPort}/whoami`, sinceMs: offAt, limit: 10 })).result.items ?? []) as any[];
            if (!off.length || off.some((x) => x.learnedPassthrough) || !off.some((x) => x.needsClientCertificate?.port === mtlsPort)) {
              f.push(`run 3 requests: ${JSON.stringify(off).slice(0, 300)}`);
            }
            if (((await mcpCall('list_requests', { kind: 'tunnel', sinceMs: offAt, limit: 10 })).result.items ?? []).length) f.push('run 3: a tunnel was opened');
            notes.push(`run 3 (off): ${r3.length} calls failed as expected, ${off.length} recorded`);
            const s3 = await mcpCall('stop_app', { sessionId });
            if (s3.isError || s3.result.stopped !== 1) f.push(`stop_app: ${s3.text.slice(0, 200)}`);
            else sessionId = undefined;
            out.output = notes.join('; ');
          } catch (e) {
            f.push(`exception: ${(e as Error).message}`);
            out.output = notes.join('; ');
          } finally {
            await fiCfg.update('clientCertificates', certsBefore, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
            await fiCfg.update('autoPassthrough', undefined, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
            if (sessionId) await launcher.stop(sessionId).catch(() => undefined);
            await client?.close().catch(() => undefined);
            client = undefined;
          }
          out.ms = Date.now() - t0;
          results.push(out);
          console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name} (${out.ms} ms)${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
        }
      } finally {
        await dartCfg.update('flutterRunAdditionalArgs', runArgsBefore, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
      }
    }

    // Access: readOnly blocks writes on both doors; off stops the MCP server.
    {
      const out: RunOutcome = { name: 'AGENT access: readOnly blocks add_mock (LM + MCP), off stops MCP', output: '', proxyHits: [], failures: [], ms: 0 };
      const f = out.failures;
      const agentCfg = vscode.workspace.getConfiguration('flutterIntercept');
      try {
        await agentCfg.update('agent.access', 'readOnly', vscode.ConfigurationTarget.Global);
        await sleep(500);
        const before = api.getRules().length;
        // The "direct" path (host without usable LM tools, e.g. Cursor) uses the suite's own adapter, not the
        // extension's AgentApi, so the access setting can only be checked on the real LM door.
        let lmMsg = viaLm ? 'not rejected' : 'n/a (no LM tools in this host)';
        if (viaLm) {
          try {
            await tool('add_mock', { url: 'https://example.com/ro', body: 'x' });
          } catch (e) {
            lmMsg = (e as Error).message;
          }
          if (!/access|read-?only/i.test(lmMsg)) f.push(`LM add_mock under readOnly: ${lmMsg}`);
        }
        client = await connect();
        const m = await mcpCall('add_mock', { url: 'https://example.com/ro', body: 'x' });
        if (!m.isError || !/access|read-?only/i.test(m.text)) f.push(`MCP add_mock under readOnly: isError=${m.isError} ${m.text.slice(0, 200)}`);
        const sn = await mcpCall('simulate_network', { profile: 'offline' });
        if (!sn.isError || !/access|read-?only/i.test(sn.text)) f.push(`MCP simulate_network under readOnly: isError=${sn.isError} ${sn.text.slice(0, 200)}`);
        if ((api.controller.status() as any).networkProfile) f.push('a network profile was set under readOnly');
        const st = await mcpCall('get_status');
        if (st.isError) f.push(`MCP get_status under readOnly: ${st.text.slice(0, 200)}`);
        await client.close().catch(() => undefined);
        client = undefined;
        if (api.getRules().length !== before) f.push('a rule was added under readOnly');
        out.output = `readOnly: LM -> "${lmMsg.slice(0, 100)}"; MCP -> "${m.text.slice(0, 100)}"`;

        await agentCfg.update('agent.access', 'off', vscode.ConfigurationTarget.Global);
        let refused = false;
        for (let i = 0; i < 40 && !refused; i++) {
          try {
            await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
            await sleep(250);
          } catch {
            refused = true;
          }
        }
        if (!refused) f.push('MCP server still answering 10 s after access=off');
        if (mcpAccess.url) f.push(`mcp url still set with access=off: ${mcpAccess.url}`);
        let offMsg = viaLm ? 'not rejected' : 'n/a (no LM tools in this host)';
        if (viaLm) {
          try {
            await tool('get_status');
          } catch (e) {
            offMsg = (e as Error).message;
          }
          if (!/off|access/i.test(offMsg)) f.push(`LM get_status with access=off: ${offMsg}`);
        }
        out.output += `; off: MCP refused=${refused}, LM -> "${offMsg.slice(0, 100)}"`;
      } catch (e) {
        f.push(`exception: ${(e as Error).message}`);
      } finally {
        await agentCfg.update('agent.access', undefined, vscode.ConfigurationTarget.Global);
      }
      results.push(out);
      console.log(`[suite] ${f.length ? 'FAIL' : 'ok  '} ${out.name}${f.length ? '\n         ' + f.join('\n         ') : ''}\n         ${out.output}`);
    }
  }

  // Redaction: the real header values never appear in anything a tool returned (both doors).
  {
    const leaked = SECRETS.filter((sec) => allOutputs.some((o) => o.includes(sec)));
    const out: RunOutcome = { name: `AGENT redaction: secrets absent from all ${allOutputs.length} tool outputs`, output: '', proxyHits: [], failures: leaked.map((l) => `leaked ${l}`), ms: 0 };
    if (!allOutputs.length) out.failures.push('no tool outputs collected');
    results.push(out);
    console.log(`[suite] ${out.failures.length ? 'FAIL' : 'ok  '} ${out.name}${out.failures.length ? ' ' + out.failures.join(', ') : ''}`);
  }

  if (unansweredRestarts) console.log(`[suite] note: ${unansweredRestarts} hot restarts were never answered by the debugger; the app's own requests showed that each one happened`);
  for (const d of suiteSubs) d.dispose();
  launcher.dispose();
  return results;
}
