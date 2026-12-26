// CONTRACTS §26.11: the files `vsce` packs, alone in an empty folder, activated against a stub of VS Code and asked by a real MCP
// client. Proves that dist/mcp.js is packed, found by dist/extension.js and loaded only after activation, and that the two bundles
// work together (an error thrown in one is a tool's answer in the other).
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const EXT = path.resolve(__dirname, '..');
const EXPECTED_FILES = ['package.json', 'dist/extension.js', 'dist/mcp.js', 'dist/webview/webview.js'];

function packedFiles(): string[] {
  const vsce = path.join(path.dirname(require.resolve('@vscode/vsce/package.json', { paths: [EXT] })), 'vsce');
  return execFileSync(process.execPath, [vsce, 'ls', '--no-dependencies'], { cwd: EXT, encoding: 'utf8' }).split(/\r?\n/).filter((f) => fs.existsSync(path.join(EXT, f)) && f);
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** What activation reads is real; the rest takes any call and gives itself back. */
function stubVscode(settings: Record<string, unknown>, project: string): unknown {
  const anything: any = new Proxy(function () {}, {
    get: (_t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive ? () => '' : k === 'prototype' ? {} : k === 'dispose' ? () => undefined : anything),
    set: () => true,
    apply: () => anything,
    construct: () => new Proxy({}, { get: (t: any, k) => t[k] ?? (k === 'then' ? undefined : anything) }),
  });
  const over = (known: Record<string, unknown>) => new Proxy(known, { get: (t, k) => (k in t ? t[k as string] : k === 'then' ? undefined : anything) });
  class EventEmitter {
    private readonly ls = new Set<(e: unknown) => void>();
    event = (l: (e: unknown) => void) => (this.ls.add(l), { dispose: () => this.ls.delete(l) });
    fire = (e: unknown) => this.ls.forEach((l) => l(e));
    dispose = () => this.ls.clear();
  }
  const file = (p: string) => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` });
  const getConfiguration = (section = '') => {
    const at = (k: string) => settings[section ? `${section}.${k}` : k];
    return { get: (k: string, d?: unknown) => at(k) ?? d, inspect: (k: string) => ({ key: k, globalValue: at(k) }), has: () => false, update: async () => undefined };
  };
  // the bundle copies the module's own keys, so each one it uses has a name here; `lm` and `cursor` are absent, as on an old VS Code
  const names = ['CancellationTokenSource', 'ConfigurationTarget', 'DebugAdapterTracker', 'Diagnostic', 'DiagnosticSeverity', 'Disposable', 'MarkdownString', 'Position', 'ProgressLocation', 'QuickPickItemKind', 'Range', 'RelativePattern', 'Selection', 'StatusBarAlignment', 'TabInputWebview', 'ThemeColor', 'ThemeIcon', 'ViewColumn', 'commands', 'env', 'extensions', 'languages', 'tasks'];
  return {
    ...Object.fromEntries(names.map((n) => [n, anything])),
    version: '1.90.0',
    EventEmitter,
    Uri: over({ file, parse: (s: string) => ({ toString: () => s }), joinPath: (b: { fsPath: string }, ...p: string[]) => file(path.join(b.fsPath, ...p)) }),
    workspace: over({ getConfiguration, workspaceFolders: [{ uri: file(project), name: 'app', index: 0 }], isTrusted: true, findFiles: async () => [], textDocuments: [] }),
    window: over({ activeTextEditor: undefined, visibleTextEditors: [], state: { focused: false } }),
    debug: over({ activeDebugSession: undefined }),
  };
}

/** Throws with a readable message; returns one line for the log. */
export async function packagedSmoke(expectedTools: number): Promise<string> {
  const files = packedFiles();
  const missing = EXPECTED_FILES.filter((f) => !files.includes(f));
  if (missing.length) throw new Error(`packaged: not in the VSIX: ${missing.join(', ')}`);

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-packaged-')));
  const root = path.join(dir, 'extension');
  const project = path.join(dir, 'app');
  for (const f of files) fs.cpSync(path.join(EXT, f), path.join(root, f));
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'pubspec.yaml'), 'name: smoke_app\ndependencies:\n  flutter:\n    sdk: flutter\n');

  const Module = require('module');
  const load = Module._load;
  const vscode = stubVscode({ 'flutterIntercept.agent.mcpPort': await freePort(), 'flutterIntercept.agent.access': 'readOnly' }, project);
  Module._load = function (id: string, ...rest: unknown[]) {
    return id === 'vscode' ? vscode : load.call(this, id, ...rest);
  };
  const before = process.env.FI_TEST_EXPOSE_MCP_TOKEN;
  process.env.FI_TEST_EXPOSE_MCP_TOKEN = '1';
  const subscriptions: { dispose?(): unknown }[] = [];
  const secrets = new Map<string, string>();
  const memento = { get: (_k: string, d?: unknown) => d, update: async () => undefined, keys: () => [], setKeysForSync: () => undefined };
  const uri = (p: string) => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` });
  const packageJSON = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const mcpFile = path.join(root, 'dist', 'mcp.js');
  let client: Client | undefined;
  try {
    // by its real path: esbuild must not bundle it
    const extension = Module.createRequire(path.join(root, 'package.json'))('./dist/extension.js');
    const api = await extension.activate({
      subscriptions,
      extension: { packageJSON, id: 'test.flutter-intercept' },
      extensionUri: uri(root),
      extensionPath: root,
      extensionMode: 1,
      globalStorageUri: uri(path.join(dir, 'global')),
      storageUri: uri(path.join(dir, 'workspace')),
      logUri: uri(path.join(dir, 'log')),
      globalState: memento,
      workspaceState: memento,
      secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k), onDidChange: () => ({ dispose: () => undefined }) },
      asAbsolutePath: (p: string) => path.join(root, p),
    });
    if (require.cache[mcpFile]) throw new Error('packaged: dist/mcp.js was loaded during activation');

    let url: string | undefined;
    for (let i = 0; i < 200 && !(url = api.mcp?.url); i++) await new Promise((r) => setTimeout(r, 50));
    if (!url) throw new Error(`packaged: the MCP server did not start: ${JSON.stringify(api.mcp?.logs)}`);
    if (!require.cache[mcpFile]) throw new Error('packaged: the MCP server did not come from dist/mcp.js');

    const token = await api.mcp.token();
    client = new Client({ name: 'packaged-smoke', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    if (tools.length !== expectedTools || !tools.includes('list_app_errors')) throw new Error(`packaged: ${tools.length} tools, expected ${expectedTools}`);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client!.callTool({ name, arguments: args });
      return { isError: r.isError === true, text: (r.content as { text?: string }[])[0]?.text ?? '' };
    };
    const errors = await call('list_app_errors', { limit: 5 });
    if (errors.isError || JSON.parse(errors.text).total !== 0) throw new Error(`packaged: list_app_errors: ${errors.text}`);
    // the error class is another one in each bundle
    const unknown = await call('get_request', { id: 'nope' });
    if (!unknown.isError || !/nope/.test(unknown.text) || /internal/i.test(unknown.text)) throw new Error(`packaged: get_request of an unknown id: ${unknown.text}`);
    return `packaged ${files.length} files, MCP ${tools.length} tools ok`;
  } finally {
    Module._load = load;
    if (before === undefined) delete process.env.FI_TEST_EXPOSE_MCP_TOKEN;
    else process.env.FI_TEST_EXPOSE_MCP_TOKEN = before;
    await client?.close().catch(() => undefined);
    for (const s of subscriptions.reverse()) {
      try {
        await s?.dispose?.();
      } catch {
        // a stubbed one
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
