// CONTRACTS §19.2: the grpcurl snippet (flags, -proto / -import-path, -d, metadata, quoting, redaction, no schema),
// the panel's copySnippet for gRPC rows, agents' get_request snippet "grpcurl", gRPC-Web (`grpc.web`) in agent views
// and HAR.
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { createAgentApi, type AgentApiDeps } from '../../src/agent/api';
import { buildHar } from '../../src/agent/har';
import { parseToolInput } from '../../src/agent/schema';
import { AgentToolError, type AppLauncher } from '../../src/agent/types';
import { toGrpcurl } from '../../src/codegen/grpcurl';
import { SNIPPET_FORMATS } from '../../src/codegen/snippets';
import { decodeGrpcMessages, decodeHeldMessage, grpcMethodPath } from '../../src/grpc/service';
import { grpcMockRuleFromExchange, InterceptController, resolveGrpcEdit, validateRules, type ControllerHost } from '../../src/ui/controller';
import type { HostMsg } from '../../src/ui/protocol';
import { fakeGrpc, fakeSchema, grpcCall, MESSAGES, METHODS, pb64 } from './grpc.fakes';
import { cleanUp, problems, setup, tmp } from './v0180.fakes';

afterEach(cleanUp);

const protoSchema = () =>
  fakeSchema(
    METHODS.map((m) => ({ ...m, source: 'proto' as const, file: '/ws/app/protos/shop/v1/shop.proto' })),
    MESSAGES,
  );

describe('toGrpcurl', () => {
  it('h2c call: -plaintext, metadata without protocol headers, -d from the schema, reflection note', () => {
    const s = toGrpcurl(grpcCall({ requestHeaders: { 'content-type': 'application/grpc', te: 'trailers', 'grpc-timeout': '5S', 'grpc-accept-encoding': 'gzip', 'user-agent': 'grpc-dart', 'x-tenant': "o'brien", authorization: 'Bearer abc' } }), { grpc: fakeGrpc() });
    expect(s).toBe(
      [
        "# Without -proto, the server must support gRPC reflection (this method's schema isn't from a .proto file in the workspace).",
        'grpcurl \\',
        '  -plaintext \\',
        "  -H 'x-tenant: o'\\''brien' \\",
        "  -H 'authorization: Bearer abc' \\",
        `  -d '${JSON.stringify({ sku: 'A1', quantity: 2, sessionToken: 'tok-123' })}' \\`,
        "  10.0.2.2:50051 shop.v1.CartService/AddItem",
      ].join('\n'),
    );
  });

  it('TLS: verified (no -insecure), default port spelled out; -proto / -import-path from the workspace', () => {
    const call = grpcCall({ url: 'https://grpc.example.com/shop.v1.CartService/AddItem', requestHeaders: {} });
    const g = { codec: fakeGrpc().codec, schema: protoSchema };
    const plain = toGrpcurl(call, { grpc: g, projectRoot: '/ws/app' });
    expect(plain).not.toMatch(/-insecure|-plaintext/);
    expect(plain).toMatch(/-import-path protos \\\n  -proto shop\/v1\/shop\.proto/);
    expect(plain).toMatch(/Run from the workspace folder/);
    expect(plain).toMatch(/grpc\.example\.com:443 shop\.v1\.CartService\/AddItem$/);
    // REVIEW-13 #4: never -insecure (the command talks to the real server)
    expect(toGrpcurl(call, { grpc: g, projectRoot: '/ws/app' })).not.toMatch(/-insecure/);
    // a .proto outside the workspace: reflection note, no -proto
    expect(toGrpcurl(call, { grpc: g, projectRoot: '/elsewhere' })).toMatch(/must support gRPC reflection/);
  });

  it('client streaming: every request message concatenated; no schema / cut message / none: a note and no -d', () => {
    const streaming = fakeSchema(METHODS.map((m) => ({ ...m, clientStreaming: true })), MESSAGES);
    const call = grpcCall({
      frames: [
        { dir: 'send', at: 1, kind: 'message', base64: pb64({ sku: 'A' }), size: 9 },
        { dir: 'send', at: 2, kind: 'message', base64: pb64({ sku: 'B' }), size: 9 },
      ],
    });
    expect(toGrpcurl(call, { grpc: { codec: fakeGrpc().codec, schema: () => streaming } })).toMatch(/-d '\{"sku":"A"\} \{"sku":"B"\}'/);
    expect(toGrpcurl(call, { grpc: { codec: fakeGrpc().codec, schema: () => fakeSchema() } })).toMatch(/-d '\{"sku":"A"\}' \\/);
    expect(toGrpcurl(call, { grpc: fakeGrpc({ schema: null }) })).toMatch(/No protobuf schema for this method/);
    expect(toGrpcurl(call, {})).not.toMatch(/^\s+-d /m);
    expect(toGrpcurl(grpcCall({ frames: [{ dir: 'send', at: 1, kind: 'message', base64: 'AA==', size: 99_999, truncated: true }] }), { grpc: fakeGrpc() })).toMatch(/larger than 64 KB/);
    expect(toGrpcurl(grpcCall({ frames: [] }), { grpc: fakeGrpc() })).toMatch(/No request message was recorded/);
  });

  it('redact: metadata and request JSON as agents see them; gRPC-Web noted; non-gRPC refused', () => {
    const s = toGrpcurl(grpcCall({ grpc: { service: 'shop.v1.CartService', method: 'AddItem', statusCode: 0, messagesSent: 1, messagesReceived: 1, web: 'text' }, requestHeaders: { authorization: 'Bearer abc', 'x-session-bin': 'AAEC', origin: 'http://localhost:5000', 'x-grpc-web': '1', 'x-user-agent': 'grpc-web-dart', 'sec-fetch-mode': 'cors' } }), { grpc: fakeGrpc(), redact: true });
    expect(s).toMatch(/-H 'authorization: \[redacted\]'/);
    expect(s).toMatch(/-H 'x-session-bin: \[redacted\]'/);
    expect(s).toMatch(/"sessionToken":"\[redacted\]"/);
    expect(s).not.toMatch(/origin|x-grpc-web|x-user-agent|sec-fetch|tok-123/);
    expect(s).toMatch(/Recorded as gRPC-Web \(text\)/);
    expect(() => toGrpcurl({ id: 'h', startedAt: 1, method: 'GET', url: 'https://a.example/x', requestHeaders: {}, state: 'completed' })).toThrow(/gRPC calls only/);
    expect(SNIPPET_FORMATS).toContain('grpcurl');
  });
});

class Host extends EventEmitter implements ControllerHost {
  running = true;
  port: number | undefined = 1;
  exchanges: Exchange[] = [];
  rules: Rule[] = [];
  grpcDecryptHosts: string[] = [];
  getExchanges() {
    return this.exchanges.map((e) => ({ ...e }));
  }
  getRules() {
    return this.rules;
  }
  setRules(r: Rule[]) {
    this.rules = r;
  }
  clear() {}
  resume() {}
  abort() {}
}

describe('copySnippet / get_request snippet with gRPC', () => {
  const ctls: InterceptController[] = [];
  afterEach(() => {
    while (ctls.length) ctls.pop()!.dispose();
  });

  it('the panel copies gRPC rows as grpcurl (unredacted) and refuses the other pairings', async () => {
    const host = new Host();
    const copied: string[] = [];
    const c = new InterceptController({ host, saveRules: () => undefined, getEnabled: () => true, setEnabled: async () => undefined, grpc: fakeGrpc(), copyToClipboard: async (t) => void copied.push(t) });
    ctls.push(c);
    host.exchanges = [grpcCall({ id: 'g' }), { id: 'h', startedAt: 1, method: 'GET', url: 'https://a.example/x', requestHeaders: {}, state: 'completed', status: 200 }];
    const replies: HostMsg[] = [];
    await c.handle({ type: 'copySnippet', id: 'g', format: 'grpcurl' }, (m) => replies.push(m));
    expect(copied[0]).toMatch(/^grpcurl/m);
    expect(copied[0]).toMatch(/tok-123/); // the user's own clipboard
    await c.handle({ type: 'copySnippet', id: 'g', format: 'curl' }, (m) => replies.push(m));
    await c.handle({ type: 'copySnippet', id: 'h', format: 'grpcurl' }, (m) => replies.push(m));
    expect(replies.map((m) => (m as { message?: string }).message)).toEqual([expect.stringMatching(/copy it as grpcurl/), expect.stringMatching(/gRPC calls only/)]);
    expect(copied).toHaveLength(1);
  });

  it('agents: snippet "grpcurl" redacted; refused pairings; web shown in summaries, details and HAR', async () => {
    const host = new Host();
    const deps: AgentApiDeps = {
      host: host as unknown as AgentApiDeps['host'],
      applyRules: (rules) => {
        host.rules = validateRules(rules);
      },
      clear: () => undefined,
      getSettings: () => ({ access: 'readWrite', redactSecrets: true, interceptEnabled: true }),
      launcher: { launch: vi.fn(), stop: vi.fn(), hotRestart: vi.fn(), sessions: () => [] } as unknown as AppLauncher,
      projectRoot: () => '/ws/app',
      grpc: fakeGrpc(),
    };
    const api = createAgentApi(deps);
    const web = grpcCall({ id: 'w', grpc: { service: 'shop.v1.CartService', method: 'AddItem', statusCode: 0, messagesSent: 1, messagesReceived: 1, web: 'binary' } });
    host.exchanges = [web, { id: 'h', startedAt: 1, method: 'GET', url: 'https://a.example/x', requestHeaders: {}, state: 'completed', status: 200 }];
    expect(parseToolInput('get_request', { id: 'w', snippet: 'grpcurl' })).toMatchObject({ snippet: 'grpcurl' });
    const d = (await api.call('get_request', { id: 'w', snippet: 'grpcurl' })) as Record<string, any>;
    expect(d.snippet).toMatch(/^grpcurl/m);
    expect(d.snippet).not.toMatch(/tok-123|Bearer abc/);
    expect(d.grpc.web).toBe('binary');
    expect(((await api.call('list_requests', { kind: 'grpc' })) as any).items[0].grpc.web).toBe('binary');
    const reject = async (input: Record<string, unknown>, re: RegExp) => {
      const e = await api.call('get_request', input).then(() => undefined, (x: unknown) => x);
      expect(e).toBeInstanceOf(AgentToolError);
      expect((e as Error).message).toMatch(re);
    };
    await reject({ id: 'w', snippet: 'curl' }, /use snippet "grpcurl"/);
    await reject({ id: 'h', snippet: 'grpcurl' }, /not a gRPC call/);
    expect((buildHar([web], { redact: true }) as any).log.entries[0]._grpc.web).toBe('binary');
  });
});

describe('gRPC-Web calls are sent again (CONTRACTS §27.5; agents: agent/api.v0190.test.ts)', () => {
  const web = (variant: 'binary' | 'text') => grpcCall({ id: 'w', grpc: { service: 'shop.v1.CartService', method: 'AddItem', statusCode: 0, messagesSent: 1, messagesReceived: 1, web: variant } });
  const message = () => (web('binary').frames ?? []).find((f) => f.dir === 'send')!.base64;

  it('from the panel, as native ones: the messages, and the original by which the proxy knows its kind', async () => {
    const { host, ask, got } = setup({ grpc: fakeGrpc() });
    host.push(web('binary'));
    await ask({ type: 'send', request: { method: 'POST', url: web('binary').url, headers: { 'x-tenant': 'a', 'content-type': 'application/json' } }, resentFrom: 'w' });
    expect(problems(got)).toEqual([]);
    expect(host.calls).toEqual([['send', { method: 'POST', url: web('binary').url, headers: { 'x-tenant': 'a' }, grpc: { messages: [message()] }, initiator: 'editor', resentFrom: 'w' }]]);
  });

  it('below a path (/api/pkg.Service/Method): read with the schema, and sent and mocked with the whole path', async () => {
    const url = 'https://web.example.com/api/v2/shop.v1.CartService/AddItem';
    const grpc = fakeGrpc();
    const call = { ...web('binary'), url };
    const { host, ask, got } = setup({ grpc });
    host.push(call);
    await ask({ type: 'send', request: { method: 'POST', url: `${url}?k=1`, grpc: { messagesJson: [{ sku: 'B2' }] } }, resentFrom: 'w' });
    expect(problems(got)).toEqual([]);
    const sent = host.calls[0][1] as { url: string; grpc: { messages: string[] } };
    expect(sent.url).toBe(`${url}?k=1`);
    expect(decodeGrpcMessages({ ...call, frames: [{ dir: 'send', at: 1, kind: 'message', size: 4, base64: sent.grpc.messages[0] }] }, grpc)).toMatchObject({ path: '/shop.v1.CartService/AddItem', messages: [{ via: 'schema', json: { sku: 'B2' } }] });
    expect(grpcMockRuleFromExchange(call, 'r', grpc).match.url).toBe(url);

    // and the message that a breakpoint holds
    const held = { ...call, id: 'held-below', grpcPause: { kind: 'message' as const, dir: 'send' as const, index: 0, size: 4, base64: sent.grpc.messages[0] } };
    expect(decodeHeldMessage(held, grpc)).toMatchObject({ via: 'schema', json: { sku: 'B2' } });
    expect(Buffer.from(resolveGrpcEdit(held, { messageJson: { sku: 'C3' } }, grpc)!.message!, 'base64').equals(Buffer.from(pb64({ sku: 'C3' }), 'base64'))).toBe(true);

    // a native call has no such path, and without its record nobody knows that a call is gRPC-Web
    expect([grpcMethodPath(url), grpcMethodPath(url, true), grpcMethodPath('https://a.example/AddItem', true), grpcMethodPath('/shop.v1.CartService/AddItem', true)]).toEqual([undefined, '/shop.v1.CartService/AddItem', undefined, '/shop.v1.CartService/AddItem']);
    await ask({ type: 'send', request: { method: 'POST', url, grpc: { messages: [] } } });
    expect(problems(got).at(-1)).toMatch(/the URL of a gRPC call ends in/);
    expect(decodeGrpcMessages({ ...call, grpc: undefined }, grpc).messages[0].via).toBe('raw');
  });

  it.each([['binary', 'application/grpc-web+proto'], ['text', 'application/grpc-web-text+proto']] as const)('of an opened file (%s): the proxy has no record of it, so the content type says it', async (variant, type) => {
    const file = path.join(tmp(), 'web.har');
    fs.writeFileSync(file, JSON.stringify(buildHar([web(variant)], { redact: false })));
    const { host, ask, got } = setup({ grpc: fakeGrpc(), chooseTrafficFile: async () => file });
    await ask({ type: 'openTrafficFile' });
    await ask({ type: 'send', request: { method: 'POST', url: web(variant).url, grpc: { messages: [message()!] } }, resentFrom: 'open-f1-1' });
    expect(problems(got)).toEqual([]);
    expect(host.calls).toEqual([['send', { method: 'POST', url: web(variant).url, headers: { 'content-type': type }, grpc: { messages: [message()] }, initiator: 'editor' }]]);
  });
});

describe('REVIEW-13', () => {
  it('#4 grpcurl -d honours maxDataChars; client streaming decodes a bounded number of messages', () => {
    const call = grpcCall();
    expect(toGrpcurl(call, { grpc: fakeGrpc(), maxDataChars: 10 })).toMatch(/over the 10 allowed here \(maxBodyChars\)/);
    expect(toGrpcurl(call, { grpc: fakeGrpc(), maxDataChars: 10 })).not.toMatch(/^\s+-d /m);
    const g = fakeGrpc();
    let calls = 0;
    const real = g.codec.decodeMessage;
    g.codec.decodeMessage = (...a) => (calls++, real(...a));
    const many = grpcCall({ frames: Array.from({ length: 50 }, (_, i) => ({ dir: 'send' as const, at: i, kind: 'message' as const, base64: pb64({ sku: String(i) }), size: 9 })) });
    toGrpcurl(many, { grpc: g });
    expect(calls).toBe(1); // unary: only the first request message
  });
});
