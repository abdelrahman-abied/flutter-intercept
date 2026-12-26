// CONTRACTS §26: a host and an app-error feed for the controller's 0.18.0 tests.
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Exchange, Rule, SendRequest } from '@flutter-intercept/proxy';
import { createAppErrors, type AppErrors } from '../../src/ui/appErrors';
import { InterceptController, type ControllerDeps, type ControllerHost } from '../../src/ui/controller';
import type { HostMsg, ViewMsg } from '../../src/ui/protocol';

export class FakeHost extends EventEmitter implements ControllerHost {
  running = true;
  port = 9100;
  store = new Map<string, Exchange>();
  rules: Rule[] = [];
  calls: unknown[][] = [];
  checkRule: Rule | undefined;
  /** CONTRACTS §27.2: the app the rule is for. */
  checkApp: string | undefined;
  getExchanges() {
    return [...this.store.values()].map((e) => ({ ...e }));
  }
  getExchange(id: string) {
    const e = this.store.get(id);
    return e && { ...e };
  }
  hasExchange(id: string) {
    return this.store.has(id);
  }
  getRules() {
    return this.rules;
  }
  setRules(r: Rule[]) {
    this.rules = r;
  }
  clear() {
    this.calls.push(['clear', this.checkRule?.id]);
    for (const [id, e] of this.store) if (e.state !== 'pending') this.store.delete(id);
  }
  resume(id: string, edit?: unknown) {
    this.calls.push(['resume', id, edit]);
  }
  abort(id: string) {
    this.calls.push(['abort', id]);
  }
  sendWsMessage(id: string, message: unknown) {
    this.calls.push(['sendWsMessage', id, message]);
  }
  setCheckRule(rule: Rule | undefined, opts?: { app?: string }) {
    this.checkRule = rule;
    this.checkApp = opts?.app;
  }
  async send(req: SendRequest) {
    this.calls.push(['send', req]);
    return { id: 'sent' };
  }
  push(e: Exchange) {
    this.store.set(e.id, e);
    this.emit('exchange', { ...e });
  }
  evict(...ids: string[]) {
    for (const id of ids) this.store.delete(id);
    this.emit('removed', ids);
  }
}

export const ex = (id: string, over: Partial<Exchange> = {}): Exchange => ({
  id,
  startedAt: 1000,
  durationMs: 20,
  method: 'GET',
  url: `https://api.example.com/v1/items/${id}`,
  requestHeaders: {},
  state: 'completed',
  status: 200,
  responseHeaders: { 'content-type': 'application/json' },
  responseBody: { text: '{}', encoding: 'utf8' },
  ...over,
});
export const text = (t: string, over = {}) => ({ text: t, encoding: 'utf8' as const, ...over });

const open: { c: InterceptController; errors?: AppErrors }[] = [];
const dirs: string[] = [];
export function cleanUp(): void {
  for (const { c, errors } of open.splice(0)) {
    c.dispose();
    errors?.dispose();
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}
export function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-c18-')));
  dirs.push(d);
  return d;
}

export type Of<T extends HostMsg['type']> = Extract<HostMsg, { type: T }>;
export const of = <T extends HostMsg['type']>(msgs: HostMsg[], type: T): Of<T>[] => msgs.filter((m): m is Of<T> => m.type === type);
export const problems = (msgs: HostMsg[]): string[] => of(msgs, 'error').map((m) => m.message);

/** A controller with one attached panel; `ask` sends as that panel, so answers and broadcasts are all in `got`. */
export function setup(deps: Partial<ControllerDeps> = {}, o: { errors?: boolean; on?: () => boolean } = {}) {
  const host = new FakeHost();
  const errors = o.errors ? createAppErrors({ exchanges: () => host.getExchanges(), projectRoots: () => [], appPackages: () => ['app'], enabled: o.on ?? (() => true) }) : undefined;
  const c = new InterceptController({
    host,
    saveRules: () => undefined,
    getEnabled: () => true,
    setEnabled: async () => undefined,
    throttleMs: 5,
    ...(errors ? { appErrors: errors } : {}),
    ...deps,
  });
  open.push({ c, errors });
  const got: HostMsg[] = [];
  const view = (m: HostMsg) => void got.push(m);
  const detach = c.attach(view);
  return { host, c, got, view, detach, errors: errors!, ask: (m: { type: ViewMsg['type'] } & Record<string, unknown>) => c.handle(m, view) };
}

/** What an app prints when nobody caught it. */
export const thrown = (message: string, line = 4) =>
  `[ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: ${message}\n#0      new User.fromJson (package:app/user.dart:${line}:20)\n#1      Api.user (package:app/api.dart:15:17)\n<asynchronous suspension>\n\n`;

/** A HAR file with `n` finished GET requests; `body(i)` is the answer's text. */
export function har(n: number, body: (i: number) => string = (i) => `{"n":${i}}`, over: (i: number) => object = () => ({})): string {
  return JSON.stringify({
    log: {
      version: '1.2',
      creator: { name: 'test', version: '1' },
      entries: Array.from({ length: n }, (_, i) => ({
        startedDateTime: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        time: 12,
        request: { method: 'GET', url: `https://files.example.com/v1/things/${i}`, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
        response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [{ name: 'Content-Type', value: 'application/json' }], cookies: [], content: { size: 1, mimeType: 'application/json', text: body(i) }, redirectURL: '', headersSize: -1, bodySize: -1 },
        cache: {},
        timings: { send: 1, wait: 10, receive: 1 },
        ...over(i),
      })),
    },
  });
}
export function harFile(...args: Parameters<typeof har>): string {
  const file = path.join(tmp(), 'traffic.har');
  fs.writeFileSync(file, har(...args));
  return file;
}
