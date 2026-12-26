/**
 * Bundle smoke: builds dist/sidecar.js, starts it as the plugin would (`node sidecar.js`, JSON lines on stdio), runs
 * init, loads the traffic UI page and its assets, opens the UI WebSocket and gets a snapshot, then shuts it down.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

const root = path.join(__dirname, '..');
const bundle = path.join(root, 'dist', 'sidecar.js');

function get(url: string, cookie?: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, cookie ? { headers: { cookie } } : {}, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      })
      .on('error', reject);
  });
}

describe('dist/sidecar.js', () => {
  let child: ChildProcessWithoutNullStreams;
  let tmp: string;
  const lines: any[] = [];
  const secrets = new Map<string, string>();
  let stderr = '';
  const waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  const next = (pred: (m: any) => boolean, ms = 20_000) =>
    new Promise<any>((resolve, reject) => {
      const hit = lines.find(pred);
      if (hit) return resolve(hit);
      const t = setTimeout(() => reject(new Error(`timeout; stderr:\n${stderr}`)), ms);
      waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);

  beforeAll(() => {
    execFileSync(process.execPath, ['build.mjs'], { cwd: root, stdio: 'pipe' });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-bundle-'));
    child = spawn(process.execPath, [bundle], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout.on('data', (c: Buffer) => {
      buf += c.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl)); // every stdout line must be protocol JSON
        buf = buf.slice(nl + 1);
        lines.push(msg);
        // answer the sidecar's requests like a plugin with a password store
        if (typeof msg.id === 'number' && msg.id < 0 && typeof msg.method === 'string') {
          if (msg.method === 'secrets.get') send({ id: msg.id, result: secrets.get(msg.params.key) ?? null });
          else if (msg.method === 'secrets.set') {
            secrets.set(msg.params.key, msg.params.value);
            send({ id: msg.id, result: null });
          } else send({ id: msg.id, error: { message: 'unknown method', code: 'unknown_method' } });
        }
        for (const w of [...waiters]) if (w.pred(msg)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(msg);
        }
      }
    });
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  }, 120_000);

  afterAll(() => {
    if (child.exitCode === null) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('never requires vscode and ships the webview', () => {
    const code = fs.readFileSync(bundle, 'utf8');
    expect(code).not.toMatch(/require\(\s*["']vscode["']\s*\)/);
    expect(fs.existsSync(path.join(root, 'dist', 'webview', 'webview.js'))).toBe(true);
    // The PDF viewer it loads on demand, with its license (CONTRACTS §26.8).
    for (const f of ['webview.css', 'pdf.js', 'pdf.worker.js', 'pdf.LICENSE.txt']) expect(fs.existsSync(path.join(root, 'dist', 'webview', f)), f).toBe(true);
  });

  it('init → UI page → WebSocket snapshot → shutdown', async () => {
    send({
      id: 1,
      method: 'init',
      params: {
        dataDir: path.join(tmp, 'data'),
        workspaceFolders: [tmp],
        settings: { enabled: true, port: 0, agent: { access: 'readOnly', redactSecrets: true, screenshots: false, mcpPort: 0 } },
        theme: 'dark',
        ide: { name: 'Test IDE', version: '1', pluginVersion: '0.9.0' },
      },
    });
    const r = await next((m) => m.id === 1);
    expect(r.error).toBeUndefined();
    const { uiUrl, mcpUrl, version } = r.result;
    expect(version).toBe(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(secrets.get('flutterIntercept.mcpToken')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fs.existsSync(path.join(tmp, 'data', 'mcp-token'))).toBe(false);
    const token = new URL(uiUrl).searchParams.get('t')!;
    expect(lines.some((m) => m.event === 'ready')).toBe(true);

    // CONTRACTS §15.4 / REVIEW-9 #1: the one-time URL serves the page itself, once; no cookie
    const page = await get(uiUrl);
    expect(page.status).toBe(200);
    expect(page.headers['set-cookie']).toBeUndefined();
    expect((await get(uiUrl)).status).toBe(403);
    const origin = new URL(uiUrl).origin;
    expect(page.body).toContain('class="fi-ide ide-dark vscode-dark"');
    const wsUrl = /window\.__FI_WS__ = "([^"]+)"/.exec(page.body)![1];
    const js = await get(`${origin}/webview.js`);
    expect(js.status).toBe(200);
    expect(js.body.length).toBeGreaterThan(10_000);

    const ws = new WebSocket(wsUrl, { origin });
    const snapshot = await new Promise<any>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'snapshot') resolve(m);
      });
      ws.once('open', () => ws.send(JSON.stringify({ type: 'ready' })));
    });
    send({ id: 3, method: 'uiUrl' });
    expect((await next((m) => m.id === 3)).result.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?t=[A-Za-z0-9_-]{43}$/);
    expect(snapshot.status).toMatchObject({ proxyRunning: false, interceptEnabled: true, sessions: 0, agent: { access: 'readOnly' } });
    expect(Array.isArray(snapshot.exchanges)).toBe(true);
    ws.close();

    expect(stderr).not.toContain(token);
    send({ id: 2, method: 'shutdown' });
    await next((m) => m.id === 2);
    const code = await new Promise<number | null>((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.once('exit', (c) => resolve(c))));
    expect(code).toBe(0);
  }, 60_000);
});

/** `node sidecar.js` with a plugin that answers every request with `answer` (default null). */
function startBundle(env: NodeJS.ProcessEnv = {}, answer: (method: string, params: any) => unknown = () => null) {
  const child = spawn(process.execPath, [bundle], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  child.stdin.on('error', () => undefined);
  child.stderr.resume();
  const answers = new Map<number, (m: any) => void>();
  let buf = '';
  child.stdout.on('data', (c: Buffer) => {
    buf += c.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (msg.method) child.stdin.write(`${JSON.stringify({ id: msg.id, result: answer(msg.method, msg.params) })}\n`);
      else answers.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      answers.set(++id, resolve);
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  return { child, exited, request };
}

/** A Flutter project of an app that the plugin starts in debug mode. */
function demoApp(dir: string, deviceId: string, deviceKind: string) {
  const projectRoot = path.join(dir, 'app');
  fs.mkdirSync(path.join(projectRoot, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'pubspec.yaml'), 'name: app\nenvironment:\n  sdk: ^3.0.0\n');
  fs.writeFileSync(path.join(projectRoot, 'lib', 'main.dart'), 'void main() {}\n');
  return { projectRoot, launch: { launchId: 'l1', projectRoot, program: path.join(projectRoot, 'lib', 'main.dart'), deviceId, deviceKind, flutterMode: 'debug', additionalArgs: [] } };
}

const initParams = (dir: string, projectRoot: string, access: string) => ({
  dataDir: path.join(dir, 'data'),
  workspaceFolders: [projectRoot],
  settings: { enabled: true, port: 0, agent: { access, redactSecrets: true, screenshots: false, mcpPort: 0 } },
  theme: 'dark',
  ide: { name: 'Test IDE', version: '1', pluginVersion: '0.17.0' },
});

// CONTRACTS §27.3: an agent's `hot_restart` → MCP → the plugin's `restartApp`, and back.
it('hot_restart over MCP restarts the app through the plugin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-restart-'));
  const asked: unknown[] = [];
  let token = '';
  const { child, exited, request } = startBundle({}, (method, params) => {
    if (method === 'restartApp') asked.push(params);
    if (method === 'secrets.set') token = params.value;
    return null;
  });
  try {
    const { projectRoot, launch } = demoApp(dir, 'macos', 'macos');
    const { mcpUrl } = (await request('init', { ...initParams(dir, projectRoot, 'readWrite'), capabilities: { restart: true } })).result;
    expect((await request('prepareLaunch', launch)).result.kind).toBe('rewrite');
    await request('sessionStarted', { launchId: 'l1', sessionId: 's1', deviceId: 'macos' });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (args: Record<string, unknown>) => (await client.callTool({ name: 'hot_restart', arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const ok = await call({});
    expect(ok.isError ?? false).toBe(false);
    expect(ok.content[0].text).toContain('"restarted"');
    expect(asked).toEqual([{ sessionId: 's1' }]);
    const no = await call({ sessionId: 'nope' });
    expect(no.isError).toBe(true);
    expect(no.content[0].text).toContain('No running intercepted session nope');
    await client.close();
    await request('shutdown');
    expect(await exited).toBe(0);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// The IDE is force quit or crashes: no shutdown request, and stdin, stdout and stderr break at the same moment.
describe.skipIf(process.platform === 'win32')('the IDE disappears during a session', () => {
  it('still removes the adb reverse and exits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-gone-'));
    try {
      const calls = path.join(dir, 'adb.log');
      fs.writeFileSync(calls, '');
      fs.mkdirSync(path.join(dir, 'sdk', 'platform-tools'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'sdk', 'platform-tools', 'adb'),
        `#!/bin/sh\necho "$*" >> '${calls}'\n[ "$1" = devices ] && printf 'List of devices attached\\nPHONE1\\tdevice\\n'\nexit 0\n`,
        { mode: 0o755 },
      );
      const { projectRoot, launch } = demoApp(dir, 'PHONE1', 'android-device');
      const { child, exited, request } = startBundle({ ANDROID_HOME: path.join(dir, 'sdk') });
      await request('init', initParams(dir, projectRoot, 'readOnly'));
      expect((await request('prepareLaunch', launch)).result.kind).toBe('rewrite');
      await request('sessionStarted', { launchId: 'l1', sessionId: 's1', deviceId: 'PHONE1' });
      expect(fs.readFileSync(calls, 'utf8')).toMatch(/^-s PHONE1 reverse tcp:/m);

      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      expect(await exited).toBe(0);
      expect(fs.readFileSync(calls, 'utf8')).toMatch(/^-s PHONE1 reverse --remove tcp:/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
