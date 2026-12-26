// CONTRACTS §26.7: opened files in the shared controller: how they get to the panels, what works on their requests, what
// doesn't, and that they never get into anything made from live traffic.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { createCodegenService } from '../../src/codegen/service';
import { createAgentApi, type AgentApiDeps } from '../../src/agent/api';
import { analyzeTraffic } from '../../src/analysis/issues';
import { registerNotifications } from '../../src/notify';
import { createRecordingService } from '../../src/recordings/store';
import type { ControllerDeps } from '../../src/ui/controller';
import type { HostMsg } from '../../src/ui/protocol';
import { cleanUp, ex, har, harFile, of, problems, setup, text, thrown, tmp } from './v0180.fakes';

afterEach(cleanUp);

/** A controller whose picker returns these files, one after the other. */
function withFiles(files: (string | undefined)[], deps: Partial<ControllerDeps> = {}, o: Parameters<typeof setup>[1] = {}) {
  const chooseTrafficFile = vi.fn(async () => files.shift());
  return { ...setup({ chooseTrafficFile, ...deps }, o), chooseTrafficFile };
}
const parts = (got: HostMsg[]) => of(got, 'openedTraffic');

describe('opening a file', () => {
  it('shows it in every panel, with bodies over 2 KB left out', async () => {
    const { ask, got, c } = withFiles([harFile(2, (i) => (i ? 'x'.repeat(3000) : '{"a":1}'))]);
    const other: HostMsg[] = [];
    c.attach((m) => other.push(m));
    await ask({ type: 'openTrafficFile' });
    expect(problems(got)).toEqual([]);
    expect(got).toEqual(other);
    expect(parts(got)).toHaveLength(1);
    const [{ file, exchanges, more }] = parts(got);
    expect(file).toEqual({ id: 'f1', name: 'traffic.har', kind: 'har', count: 2, skipped: 0, problems: [] });
    expect(more).toBeUndefined();
    expect(exchanges.map((e) => e.id)).toEqual(['open-f1-1', 'open-f1-2']);
    expect(exchanges[0].responseBody?.text).toBe('{"a":1}');
    expect(exchanges[1].responseBody).toMatchObject({ text: '', omitted: true, bytes: 3000 });
    await ask({ type: 'getBodies', id: 'open-f1-2' });
    expect(of(got, 'bodies')[0].response?.text).toHaveLength(3000);
  });

  it('comes in parts of at most 500 requests, with `more` on all but the last, and again for a panel that attaches later', async () => {
    const { ask, got, c } = withFiles([harFile(1201)]);
    await ask({ type: 'openTrafficFile' });
    await vi.waitFor(() => expect(parts(got)).toHaveLength(3), { timeout: 5000 });
    expect(parts(got).map((m) => [m.exchanges.length, m.more])).toEqual([[500, true], [500, true], [201, undefined]]);
    expect(new Set(parts(got).flatMap((m) => m.exchanges.map((e) => e.id))).size).toBe(1201);
    expect(new Set(parts(got).map((m) => JSON.stringify(m.file))).size).toBe(1);

    const late: HostMsg[] = [];
    const sink = (m: HostMsg) => void late.push(m);
    const detach = c.attach(sink);
    expect(late).toEqual([]);
    await c.handle({ type: 'ready' }, sink);
    expect(parts(late)).toHaveLength(1); // no longer than one part at once
    await vi.waitFor(() => expect(parts(late).at(-1)?.more).toBeUndefined(), { timeout: 5000 });
    expect(parts(late).flatMap((m) => m.exchanges)).toHaveLength(1201);
    expect(parts(got)).toHaveLength(3); // the first panel has it already

    // it starts over from the first part when the page is loaded again in the middle
    late.length = 0;
    await c.handle({ type: 'ready' }, sink);
    await c.handle({ type: 'ready' }, sink);
    await vi.waitFor(() => expect(parts(late).at(-1)?.more).toBeUndefined(), { timeout: 5000 });
    expect(parts(late).map((m) => m.exchanges.length)).toEqual([500, 500, 500, 201]);

    // and a panel that leaves gets no more parts
    late.length = 0;
    await c.handle({ type: 'ready' }, sink);
    detach();
    await new Promise((r) => setTimeout(r, 300));
    expect(parts(late)).toHaveLength(1);
  });

  it('nothing happens when the user cancels; a second dialog is refused while one is open', async () => {
    let pick: (f: string | undefined) => void = () => undefined;
    const { ask, got } = setup({ chooseTrafficFile: () => new Promise((r) => (pick = r)) });
    const first = ask({ type: 'openTrafficFile' });
    await ask({ type: 'openTrafficFile' });
    expect(problems(got)).toEqual(['A file is already being opened. Finish that dialog first.']);
    pick(undefined);
    await first;
    expect(got).toHaveLength(1);
    const again = ask({ type: 'openTrafficFile' });
    pick(undefined);
    await again;
    expect(got).toHaveLength(1);
  });

  it('a file that can\'t be opened gives one readable error with its name, not its folder', async () => {
    const dir = tmp();
    const not = path.join(dir, 'notes.har');
    fs.writeFileSync(not, 'hello');
    const big = path.join(dir, 'big.har');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, 100 * 1024 * 1024 + 1);
    const { ask, got } = withFiles([not, big, path.join(dir, 'gone.har'), dir]);
    for (let i = 0; i < 4; i++) await ask({ type: 'openTrafficFile' });
    expect(problems(got)).toHaveLength(4);
    expect(problems(got)[1]).toBe('"big.har" can\'t be opened: it is larger than 100 MB.');
    for (const p of problems(got)) expect(p).not.toContain(dir);
    expect(parts(got)).toEqual([]);
    await ask({ type: 'openTrafficFile', path: '/etc/passwd' });
    expect(problems(got)).toHaveLength(5); // the panel never names a file
  });

  it('keeps five files: the oldest is closed for a sixth, and every panel is told', async () => {
    const { ask, got } = withFiles(Array.from({ length: 6 }, () => harFile(1)));
    for (let i = 0; i < 6; i++) await ask({ type: 'openTrafficFile' });
    expect(of(got, 'trafficFileClosed')).toEqual([{ type: 'trafficFileClosed', id: 'f1' }]);
    expect(got.at(-1)).toMatchObject({ type: 'openedTraffic', file: { id: 'f6' } });
    got.length = 0;
    await ask({ type: 'getBodies', id: 'open-f1-1' });
    await ask({ type: 'getBodies', id: 'open-f2-1' });
    expect(of(got, 'bodies').map((b) => !!b.gone)).toEqual([true, false]);
  });

  it('closes one, also in the middle of its parts, and answers for one it does not have', async () => {
    const { ask, got } = withFiles([harFile(1500)]);
    await ask({ type: 'openTrafficFile' });
    await ask({ type: 'closeTrafficFile', id: 'f1' });
    await ask({ type: 'closeTrafficFile', id: 'f9' }); // a panel that was connected to another host still shows it
    await new Promise((r) => setTimeout(r, 300));
    expect(parts(got)).toHaveLength(1);
    expect(of(got, 'trafficFileClosed').map((m) => m.id)).toEqual(['f1', 'f9']);
    for (const id of ['', 5, '../f1', 'f', 'open-f1-1']) await ask({ type: 'closeTrafficFile', id });
    expect(problems(got)).toHaveLength(5);
  });

  it('opens a recording', async () => {
    const root = tmp();
    const recordings = createRecordingService({ root: () => root });
    const { id } = await recordings.save('Login flow', [ex('a'), ex('b', { status: 500, responseBody: text('x'.repeat(2500)) })]);
    const { ask, got } = setup({ recordings });
    await ask({ type: 'openRecording', id });
    expect(problems(got)).toEqual([]);
    expect(parts(got)[0].file).toMatchObject({ id: 'f1', name: 'Login flow', kind: 'recording', count: 2 });
    expect(parts(got)[0].exchanges[1]).toMatchObject({ id: 'open-f1-2', status: 500, responseBody: { omitted: true, bytes: 2500 } });
    for (const bad of [{ id: 'nope' }, { id: 5 }, { id, path: 'x' }, { id: 'a'.repeat(201) }]) await ask({ type: 'openRecording', ...bad });
    expect(problems(got)).toHaveLength(4);
  });

  it('"Clear traffic" and a new proxy leave opened files alone', async () => {
    const { ask, got, host } = withFiles([harFile(1)]);
    await ask({ type: 'openTrafficFile' });
    await ask({ type: 'clear' });
    host.emit('state', false);
    await ask({ type: 'getBodies', id: 'open-f1-1' });
    expect(of(got, 'bodies')[0].gone).toBeUndefined();
    expect(of(got, 'trafficFileClosed')).toEqual([]);
  });

  it('the body search finds them, and forgets them when they are closed', async () => {
    const { ask, got, host } = withFiles([harFile(3, (i) => `needle ${i}`), harFile(1, () => 'needle')]);
    host.push(ex('live', { responseBody: text('needle') }));
    await ask({ type: 'openTrafficFile' });
    await ask({ type: 'searchBodies', seq: 1, text: 'needle' });
    await vi.waitFor(() => expect(of(got, 'bodyMatches').at(-1)?.ids.sort()).toEqual(['live', 'open-f1-1', 'open-f1-2', 'open-f1-3']));
    await ask({ type: 'openTrafficFile' }); // arrives while the search runs
    await ask({ type: 'closeTrafficFile', id: 'f1' });
    await vi.waitFor(() => expect(of(got, 'bodyMatches').at(-1)?.ids.sort()).toEqual(['live', 'open-f2-1']), { timeout: 3000 });
  });
});

describe('what works on an opened request, with its whole body', () => {
  const big = (i: number) => JSON.stringify({ id: i, name: 'Ann', pad: 'x'.repeat(3000) });

  it('"Mock this", a changed field, a copied command, edit and send, comparing with a live request', async () => {
    const copyToClipboard = vi.fn(async (_t: string) => undefined);
    const openTextDiff = vi.fn(async (..._a: unknown[]) => undefined);
    const { ask, got, host } = withFiles([harFile(2, big)], { copyToClipboard, openTextDiff });
    host.push(ex('live'));
    await ask({ type: 'openTrafficFile' });
    await ask({ type: 'createRuleFromExchange', id: 'open-f1-1', action: 'mock' });
    await ask({ type: 'mutateField', id: 'open-f1-2', path: '$.name', op: 'null' });
    await ask({ type: 'copySnippet', id: 'open-f1-1', format: 'curl' });
    await ask({ type: 'compareExchanges', a: 'open-f1-1', b: 'live' });
    await ask({ type: 'send', request: { method: 'GET', url: 'https://files.example.com/v1/things/0' }, resentFrom: 'open-f1-1' });
    expect(problems(got)).toEqual([]);
    const mock = host.rules.find((r) => r.match.url.includes('/things/0'))?.action as Extract<Rule['action'], { kind: 'mock' }>;
    expect(mock.body).toBe(big(0));
    expect(host.rules).toHaveLength(2);
    expect(copyToClipboard.mock.calls[0][0]).toContain('https://files.example.com/v1/things/0');
    expect(openTextDiff.mock.calls[0]).toHaveLength(3);
    // the proxy doesn't know the opened request, and live traffic never refers to it
    expect(host.calls).toEqual([['send', { method: 'GET', url: 'https://files.example.com/v1/things/0', initiator: 'editor' }]]);
  });

  it('saving and opening its body', async () => {
    const saveBytes = vi.fn(async (..._a: unknown[]) => 'things.json');
    const { ask, got } = withFiles([harFile(1, big)], { saveBytes } as Partial<ControllerDeps>);
    await ask({ type: 'openTrafficFile' });
    await ask({ type: 'saveBody', id: 'open-f1-1', side: 'response' });
    expect(problems(got)).toEqual([]);
    expect(of(got, 'bodySaved')).toHaveLength(1);
    expect(JSON.stringify(saveBytes.mock.calls[0].map((a) => (a instanceof Uint8Array ? Buffer.from(a).toString() : a)))).toContain('x'.repeat(3000));
  });

  it('every message with an id that the panel offers on it finds it', async () => {
    const root = tmp();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const h = [{ name: 'content-type', value: 'application/grpc' }];
    const special = (i: number) => i === 1
      ? { response: { status: 200, headers: [], content: { size: 70, mimeType: 'image/png', text: png, encoding: 'base64' } } }
      : i === 2
        ? { request: { method: 'POST', url: 'https://files.example.com/demo.Items/Get', headers: h }, response: { status: 200, headers: h, content: { size: 0, mimeType: 'application/grpc' } }, _grpc: { service: 'demo.Items', method: 'Get', status: 0, messages: [] } }
        : {};
    const openPreview = vi.fn(async (..._a: unknown[]) => undefined);
    const openGenerated = vi.fn(async (..._a: unknown[]) => undefined);
    const { ask, got } = withFiles([harFile(3, big, special)], { openPreview, openUntitled: openGenerated, projectRoot: () => root, codegen: createCodegenService() });
    await ask({ type: 'openTrafficFile' });
    const id = 'open-f1-1';
    await ask({ type: 'getBodies', id });
    await ask({ type: 'openBody', id: 'open-f1-2', side: 'response' });
    await ask({ type: 'decodeGrpc', id: 'open-f1-3' });
    await ask({ type: 'generateModel', id });
    await ask({ type: 'generateFixture', id });
    expect(problems(got)).toEqual([]);
    expect(of(got, 'bodies')[0].response?.text).toBe(big(0));
    expect(openPreview).toHaveBeenCalledTimes(1);
    expect(of(got, 'grpcDecoded')[0].id).toBe('open-f1-3');
    expect(openGenerated).toHaveBeenCalledTimes(2);
  });

  it('nothing on a request whose file is closed: a readable error, never another request', async () => {
    const { ask, got, host } = withFiles([harFile(1)], { copyToClipboard: async () => undefined });
    await ask({ type: 'openTrafficFile' });
    await ask({ type: 'closeTrafficFile', id: 'f1' });
    host.store.set('open-f1-1', ex('open-f1-1')); // can't be: live ids are UUIDs
    await ask({ type: 'copySnippet', id: 'open-f1-1', format: 'curl' });
    await ask({ type: 'createRuleFromExchange', id: 'open-f1-1', action: 'mock' });
    await ask({ type: 'send', request: { method: 'GET', url: 'https://a.example/' }, resentFrom: 'open-f1-1' });
    expect(problems(got)).toEqual(['The file of this request is no longer open.', 'The file of this request is no longer open.', "Can't resend this request: its file is no longer open."]);
    expect(host.calls).toEqual([]);
  });
});

describe('what does not work on an opened request', () => {
  it.each([
    ['resume', {}, "can't be resumed"],
    ['abort', {}, "can't be aborted"],
    ['pickModel', {}, "isn't checked against a model"],
    ['openViolation', { index: 0 }, "isn't checked against a model"],
    ['sendWsMessage', { to: 'app', text: 'a' }, "can't get another message"],
  ] as const)('%s', async (type, over, why) => {
    const { ask, got, host } = withFiles([harFile(1)]);
    await ask({ type: 'openTrafficFile' });
    await ask({ type, id: 'open-f1-1', ...over });
    expect(problems(got)).toEqual([`This request is from an opened file: it ${why}.`]);
    expect(host.calls).toEqual([]);
  });
});

describe('opened traffic never gets into', () => {
  const opened = async (n: number, body?: (i: number) => string, over?: (i: number) => object, deps: Partial<ControllerDeps> = {}, o = {}) => {
    const s = withFiles([harFile(n, body, over)], deps, o);
    await s.ask({ type: 'openTrafficFile' });
    expect(parts(s.got)[0].exchanges).toHaveLength(n);
    return s;
  };

  it('exports: neither by default nor by its ids', async () => {
    const written: string[] = [];
    const deps = { pickOne: async (l: string[]) => l[0], showSaveDialog: async () => path.join(tmp(), 'out.har'), writeFile: async (_f: string, t: string) => void written.push(t) } as Partial<ControllerDeps>;
    const { ask, got, host } = await opened(2, undefined, undefined, deps);
    await ask({ type: 'export', format: 'har' });
    await ask({ type: 'export', format: 'har', ids: ['open-f1-1'] });
    expect(problems(got)).toEqual(['There is no recorded traffic to export.', 'There is no recorded traffic to export.']);
    host.push(ex('live'));
    await ask({ type: 'export', format: 'har', ids: ['live', 'open-f1-1'] });
    expect(JSON.parse(written[0]).log.entries.map((e: { request: { url: string } }) => e.request.url)).toEqual([ex('live').url]);
  });

  it('recordings: neither by default nor by its ids', async () => {
    const save = vi.fn(async (_n: string, _l: Exchange[]) => ({}));
    const { ask, got, host } = await opened(2, undefined, undefined, { recordings: { save, list: async () => [] } as never });
    await ask({ type: 'saveRecording', name: 'x' });
    await ask({ type: 'saveRecording', name: 'x', ids: ['open-f1-1'] });
    expect(problems(got)).toHaveLength(2);
    host.push(ex('live'));
    await ask({ type: 'saveRecording', name: 'x', ids: ['live', 'open-f1-1'] });
    expect(save.mock.calls.map(([, l]) => l.map((e) => e.id))).toEqual([['live']]);
  });

  it('issues', async () => {
    // the same GET three times within a second is an issue in live traffic
    const at = Date.now() - 5000;
    const same = (i: number) => ({ startedDateTime: new Date(at + i * 50).toISOString(), request: { method: 'GET', url: 'https://api.example.com/v1/me', httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 } });
    const { ask, got, host } = await opened(3, () => '{}', same, { analyzeTraffic });
    await ask({ type: 'ready' });
    expect(of(got, 'trafficIssues').at(-1)?.issues).toEqual([]);
    for (let i = 0; i < 3; i++) host.push(ex(`l${i}`, { url: 'https://api.example.com/v1/me', startedAt: at + i * 50 }));
    await ask({ type: 'ready' });
    expect(of(got, 'trafficIssues').at(-1)?.issues).toHaveLength(1);
  });

  it('app errors: they link to live requests only', async () => {
    const now = () => Date.now();
    const bad = '<!DOCTYPE html>\n<html>Bad gateway</html>';
    const { errors, host } = await opened(1, () => bad, () => ({ startedDateTime: new Date(now() - 1000).toISOString() }), {}, { errors: true });
    const message = "FormatException: Unexpected character (at character 1)\n<!DOCTYPE html>\n^";
    errors.sessionStarted('s');
    errors.console('s', thrown(message));
    await vi.waitFor(() => expect(errors.errors()).toHaveLength(1), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 2600)); // the second look, 2 s later
    expect(errors.errors()[0].links).toEqual([]);
    errors.clear();
    host.push(ex('live', { startedAt: now() - 1000, durationMs: 100, status: 502, responseHeaders: { 'content-type': 'text/html' }, responseBody: text(bad) }));
    errors.console('s', thrown(message));
    await vi.waitFor(() => expect(errors.errors()[0]?.links.map((l) => l.exchangeId)).toEqual(['live']), { timeout: 5000 });
  }, 20_000);

  it('notifications', async () => {
    const showMessage = vi.fn(async () => undefined);
    const s = withFiles([harFile(3, () => '{}', () => ({ response: { ...JSON.parse(har(1)).log.entries[0].response, status: 500 } }))]);
    const n = registerNotifications({ showMessage, reveal: () => undefined, turnOff: () => undefined, getLevel: () => 'errors', isPanelVisible: () => false, windowMs: 10 });
    s.host.on('exchange', (e: Exchange) => n.onExchange(e));
    try {
      await s.ask({ type: 'openTrafficFile' });
      expect(parts(s.got)[0].exchanges[0].status).toBe(500);
      await new Promise((r) => setTimeout(r, 60));
      expect(showMessage).not.toHaveBeenCalled();
      s.host.push(ex('live', { status: 500 }));
      await vi.waitFor(() => expect(showMessage).toHaveBeenCalledTimes(1));
    } finally {
      n.dispose();
    }
  });

  it('what agents see', async () => {
    const { host } = await opened(2);
    host.push(ex('live', { startedAt: Date.now() }));
    const api = createAgentApi({
      host,
      applyRules: () => undefined,
      clear: () => undefined,
      getSettings: () => ({ access: 'full', redactSecrets: false, interceptEnabled: true }),
      launcher: { sessions: () => [] },
      projectRoot: () => undefined,
    } as unknown as AgentApiDeps);
    const list = JSON.stringify(await api.call('list_requests', {}));
    expect(list).toContain('live');
    expect(list).not.toContain('open-f1');
    expect(list).not.toContain('files.example.com');
    await expect(api.call('get_request', { id: 'open-f1-1' })).rejects.toThrow();
  });
});
