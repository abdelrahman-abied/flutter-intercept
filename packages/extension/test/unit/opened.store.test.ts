// CONTRACTS §26.7: recordings shown like a file, and the store of open files.
import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { createOpenedStore, isOpenedId, MAX_REQUESTS, openRecording, type OpenedTraffic } from '../../src/opened';
import { validateRecording } from '../../src/recordings/validate';
import type { RecordedExchange, Recording } from '../../src/recordings/types';
import { expectWithin } from './timing';

const entry = (over: Partial<RecordedExchange> = {}): RecordedExchange => ({
  id: 'live-1', startedAt: 1000, durationMs: 5, method: 'GET', url: 'https://api.example.com/a', requestHeaders: { accept: '*/*' }, status: 200,
  responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{}', encoding: 'utf8' }, state: 'completed', ...over,
});
const recording = (entries: RecordedExchange[], over: Partial<Recording> = {}): Recording => ({ version: 3, id: 'r1', name: 'Login / happy path', createdAt: 1, exchanges: entries.length, path: '/p/r1.json', redacted: false, entries, ...over });

describe('openRecording', () => {
  it('keeps everything the panel shows, gives ids of its own, oldest first, and leaves the recording as it was', () => {
    const rec = recording([
      entry({ id: 'b', startedAt: 2000, state: 'mocked', matchedRuleId: 'r', simulated: 'x', notes: ['n'], graphql: { operationName: 'Q' } }),
      entry({ id: 'a', startedAt: 1000, kind: 'websocket', url: 'wss://live.example.com/', status: 101, responseBody: undefined, frames: [{ dir: 'send', at: 1001, kind: 'text', text: 'hi', size: 2 }], framesDropped: 4 }),
      entry({
        id: 'c', startedAt: 3000, kind: 'grpc', method: 'POST', url: 'https://g.example.com/a.B/C', responseBody: undefined, grpc: { service: 'a.B', method: 'C', statusCode: 0, messagesSent: 1, messagesReceived: 0 },
        responseTrailers: { 'x-t': '1' }, frames: [{ dir: 'send', at: 3001, kind: 'message', base64: 'AA==', size: 1 }], grpcRequestHash: 'f'.repeat(64), incomplete: true, resentFrom: 'a',
      }),
    ]);
    const before = JSON.stringify(rec);
    const o = openRecording(rec, 'f2');
    expect(o).toMatchObject({ id: 'f2', name: 'Login / happy path', kind: 'recording', count: 3, skipped: 0, problems: [] });
    expect(o.exchanges.map((e) => e.id)).toEqual(['open-f2-1', 'open-f2-2', 'open-f2-3']);
    expect(o.exchanges[0]).toEqual({ ...rec.entries[1], id: 'open-f2-1' });
    expect(o.exchanges[1]).toEqual({ ...rec.entries[0], id: 'open-f2-2' });
    const { grpcRequestHash: _h, incomplete: _i, resentFrom: _r, ...grpc } = rec.entries[2];
    expect(o.exchanges[2]).toEqual({ ...grpc, id: 'open-f2-3', notes: ['Some messages of this call were not recorded in full.'] });
    expect(JSON.stringify(rec)).toBe(before);
  });

  it('opens what the store validated', () => {
    const file = { version: 1, name: 'n', createdAt: 1, redacted: false, entries: [entry()] };
    const o = openRecording(validateRecording(JSON.parse(JSON.stringify(file)), 'n', '/p/n.json'), 'f1');
    expect(o.exchanges).toEqual([{ ...entry(), id: 'open-f1-1' }]);
  });

  it('has the limits of every opened file', () => {
    const o = openRecording(recording(Array.from({ length: MAX_REQUESTS + 2 }, () => entry())), 'f1');
    expect(o).toMatchObject({ count: MAX_REQUESTS, skipped: 2, problems: ['Only the first 20,000 requests are shown; 2 more are in the recording.'] });
    const cap = 5 * 1024 * 1024;
    const big = openRecording(recording([entry({ requestBody: { text: Buffer.alloc(cap + 3, 0xff).toString('base64'), encoding: 'base64' }, responseBody: { text: 'x'.repeat(cap + 1), encoding: 'utf8' } })]), 'f1');
    expect(big.problems).toEqual(['2 bodies were longer than 5 MB and cut.']);
    expect(big.exchanges[0].responseBody).toMatchObject({ truncated: true });
    expect(big.exchanges[0].responseBody!.text).toHaveLength(cap);
    expect(big.exchanges[0].requestBody).toMatchObject({ encoding: 'base64', truncated: true });
    expect(openRecording(recording([]), 'f1').problems).toEqual(['The recording holds no requests.']);
  });
});

describe('createOpenedStore', () => {
  const file = (id: string, n = 2): OpenedTraffic => openRecording(recording(Array.from({ length: n }, (_, i) => entry({ startedAt: i }))), id);

  it('adds, lists without exchanges, finds by id, closes', () => {
    const s = createOpenedStore();
    const [a, b] = [s.nextId(), s.nextId()];
    expect(a).not.toBe(b);
    expect(s.add(file(a))).toEqual([]);
    s.add(file(b, 12));
    expect(s.list().map((f) => [f.id, f.count, 'exchanges' in f])).toEqual([[a, 2, false], [b, 12, false]]);
    expect(s.get(`open-${b}-12`)).toBe(s.traffic(b)!.exchanges[11]);
    expect(s.close(a)).toBe(true);
    expect(s.close(a)).toBe(false);
    expect(s.get(`open-${a}-1`)).toBeUndefined();
    expect(isOpenedId(`open-${a}-1`)).toBe(true); // closed, and still nothing to look up in live traffic
    s.clear();
    expect(s.list()).toEqual([]);
  });

  it('an id must be exactly one of the ids given out', () => {
    const s = createOpenedStore();
    s.add(file('f1'));
    s.add(file('a-b', 1)); // a dash in a file's id is no problem
    expect(s.get('open-a-b-1')).toBeDefined();
    for (const id of ['open-f1-0', 'open-f1-3', 'open-f1-01', 'open-f1-1.0', 'open-f1- 1', 'open-f1-', 'open-f1', 'open-', '', 'f1-1', 'live-1', 'open-__proto__-1', 'open-f1-length', 'open-f1-1e0', '__proto__']) {
      expect(s.get(id), id).toBeUndefined();
    }
    expect(isOpenedId('3f0c-live')).toBe(false);
  });

  it('the sixth file closes the oldest and says so', () => {
    const s = createOpenedStore();
    for (const id of ['f1', 'f2', 'f3', 'f4', 'f5']) expect(s.add(file(id))).toEqual([]);
    expect(s.add(file('f6'))).toEqual(['f1']);
    expect(s.list().map((f) => f.id)).toEqual(['f2', 'f3', 'f4', 'f5', 'f6']);
    const small = createOpenedStore({ files: 1 });
    small.add(file('f1'));
    expect(small.add(file('f2'))).toEqual(['f1']);
  });

  it('looks an exchange up without searching', async () => {
    const s = createOpenedStore();
    const one: Exchange[] = Array.from({ length: MAX_REQUESTS }, (_, i) => ({ ...entry(), id: `open-f1-${i + 1}` }));
    s.add({ id: 'f1', name: 'x', kind: 'har', count: one.length, skipped: 0, problems: [], exchanges: one });
    // 20 000 look-ups of the last one: a search through the list would need seconds
    await expectWithin(() => {
      for (let i = 0; i < 20_000; i++) if (!s.get(`open-f1-${MAX_REQUESTS}`)) throw new Error('not found');
    }, 100);
  });
});
