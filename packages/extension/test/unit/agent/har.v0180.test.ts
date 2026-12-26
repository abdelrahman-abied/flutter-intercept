// CONTRACTS §26.7: what a HAR export says about messages and screens, and that it opens again as it was (src/opened).
import { describe, expect, it } from 'vitest';
import type { Exchange, Frame } from '@flutter-intercept/proxy';
import { buildHar } from '../../../src/agent/har';
import { parseHar } from '../../../src/opened';

const T = 1_760_000_000_000;
const base = (over: Partial<Exchange>): Exchange => ({
  id: 'e', startedAt: T, durationMs: 100, method: 'GET', url: 'https://api.example.com/x', requestHeaders: {}, status: 200, responseHeaders: {}, state: 'completed', ...over,
});
const ws = (frames: Frame[], over: Partial<Exchange> = {}) => base({ url: 'wss://api.example.com/live', kind: 'websocket', status: 101, frames, ...over });
const grpc = (frames: Frame[]) => base({
  method: 'POST', url: 'https://api.example.com/shop.Cart/Add', kind: 'grpc', frames,
  grpc: { service: 'shop.Cart', method: 'Add', statusCode: 0, messagesSent: 1, messagesReceived: 2 },
});
const entry = (e: Exchange, redact = false) => (buildHar([e], { redact }) as any).log.entries[0];
const again = (e: Exchange, redact = false) => parseHar(JSON.stringify(buildHar([e], { redact })), 'x.har', 'f1').exchanges[0];

/** No text: the bytes 0xff 0x00. */
const BYTES = Buffer.from([0xff, 0x00]).toString('base64');
const WS_FRAMES: Frame[] = [
  { dir: 'send', at: T + 1, kind: 'text', text: 'plain', size: 5 },
  { dir: 'send', at: T + 2, kind: 'text', text: 'never sent', size: 10, dropped: true },
  { dir: 'receive', at: T + 3, kind: 'text', text: 'changed', size: 7, edited: true },
  { dir: 'receive', at: T + 4, kind: 'text', text: 'by hand', size: 7, injected: true },
  { dir: 'send', at: T + 5, kind: 'binary', base64: BYTES, size: 2, dropped: true },
  { dir: 'receive', at: T + 6, kind: 'ping', base64: BYTES, size: 2 },
  { dir: 'send', at: T + 7, kind: 'pong', text: 'beat', size: 4 },
  { dir: 'receive', at: T + 8, kind: 'text', text: 'cut', size: 90_000, truncated: true },
  { dir: 'receive', at: T + 9, kind: 'close', text: 'bye', size: 5, closeCode: 1001 },
];
const GRPC_FRAMES: Frame[] = [
  { dir: 'send', at: T + 1, kind: 'message', base64: 'CAE=', size: 2, dropped: true },
  { dir: 'receive', at: T + 2, kind: 'message', base64: 'CAI=', size: 2, edited: true },
  { dir: 'receive', at: T + 3, kind: 'message', base64: 'CAM=', size: 1, compressed: true, sizeUnknown: true, truncated: true },
];

describe('WebSocket messages', () => {
  it('marks what never arrived, was changed or was sent by hand, and only that', () => {
    const m = entry(ws(WS_FRAMES))._webSocketMessages;
    expect(m[0]).toEqual({ type: 'send', time: (T + 1) / 1000, opcode: 1, data: 'plain', size: 5 });
    expect(m.map((f: any) => [f.dropped, f.edited, f.injected])).toEqual([
      [undefined, undefined, undefined], [true, undefined, undefined], [undefined, true, undefined], [undefined, undefined, true], [true, undefined, undefined],
      ...Array(4).fill([undefined, undefined, undefined]),
    ]);
    expect(m[8]).toMatchObject({ opcode: 8, data: 'bye', closeCode: 1001 });
    expect(entry(ws([{ dir: 'send', at: T, kind: 'text', text: 'a', size: 1, dropped: false, edited: false } as unknown as Frame]))._webSocketMessages[0]).toEqual({ type: 'send', time: T / 1000, opcode: 1, data: 'a', size: 1 });
  });

  it("a ping's bytes that are no text say so; redacted they are left out", () => {
    const m = entry(ws(WS_FRAMES))._webSocketMessages;
    expect(m[5]).toEqual({ type: 'receive', time: (T + 6) / 1000, opcode: 9, data: BYTES, encoding: 'base64', size: 2 });
    expect(m.filter((f: any) => 'encoding' in f)).toHaveLength(1); // not the text of a pong, not opcode 2
    const r = entry(ws(WS_FRAMES), true)._webSocketMessages;
    expect(r[5]).toEqual({ type: 'receive', time: (T + 6) / 1000, opcode: 9, data: '[binary 2 bytes]', size: 2 });
    expect(r.map((f: any) => [f.dropped, f.edited, f.injected])).toEqual(m.map((f: any) => [f.dropped, f.edited, f.injected]));
  });

  it('a held message leaves no trace: the connection is open; a held request says so', () => {
    expect(entry(ws([], { state: 'paused-response' }), true)._state).toBe('pending');
    expect(entry(base({ state: 'paused-response' }), true)._state).toBe('paused-response');
  });

  it('opens again as it was', () => {
    const e = again(ws(WS_FRAMES));
    expect(e.frames).toEqual(WS_FRAMES);
  });

  it('a redacted message does not look like a cut one', () => {
    const secret: Frame = { dir: 'send', at: T, kind: 'text', text: '{"password":"hunter2hunter2","a":1}', size: 35 };
    const m = entry(ws([secret]), true)._webSocketMessages[0];
    expect(m.data).not.toContain('hunter2');
    expect(m).not.toHaveProperty('size');
    expect(again(ws([secret]), true).frames![0].truncated).toBeUndefined();
    expect(again(ws(WS_FRAMES), true).frames!.map((f) => !!f.truncated)).toEqual([false, false, false, false, true, true, false, true, false]); // bytes left out, one cut
  });
});

describe('gRPC messages', () => {
  it('says what was dropped, changed, or has only its size on the wire', () => {
    const m = entry(grpc(GRPC_FRAMES))._grpc.messages;
    expect(m).toEqual([
      { type: 'send', time: (T + 1) / 1000, size: 2, dropped: true, data: 'CAE=' },
      { type: 'receive', time: (T + 2) / 1000, size: 2, edited: true, data: 'CAI=' },
      { type: 'receive', time: (T + 3) / 1000, size: 1, sizeUnknown: true, compressed: true, truncated: true, data: 'CAM=' },
    ]);
    expect(entry(grpc(GRPC_FRAMES), true)._grpc.messages.map((f: any) => [f.data, f.dropped, f.edited, f.sizeUnknown])).toEqual([
      ['[binary 2 bytes]', true, undefined, undefined], ['[binary 2 bytes]', undefined, true, undefined], ['[binary 1 bytes]', undefined, undefined, true],
    ]);
  });

  it('opens again as it was', () => {
    expect(again(grpc(GRPC_FRAMES)).frames).toEqual(GRPC_FRAMES);
  });
});

describe('screens, cut bodies and redirects', () => {
  it('_screen: as it is, or redacted like an address', () => {
    expect(entry(base({ screen: '/orders/42' }), true)._screen).toBe('/orders/42');
    const e = base({ screen: '/reset?token=SECRET99' });
    expect(entry(e)._screen).toBe('/reset?token=SECRET99');
    expect(entry(e, true)._screen).not.toContain('SECRET99');
    expect(again(e, true).screen).toBe('/reset'); // a screen that is read has no query, as a live one
    const jwt = base({ screen: '/invite/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl' });
    expect(entry(jwt, true)._screen).toBe('/invite/[redacted]');
    expect(again(jwt, true).screen).toBe('/invite/[redacted]');
    expect(again(base({ screen: '/orders/42' }), true).screen).toBe('/orders/42');
    expect(entry(base({}))).not.toHaveProperty('_screen');
  });

  it('a cut body is one after opening, request and response', () => {
    const body = { text: '{"a":', encoding: 'utf8' as const, truncated: true as const };
    const cut = again(base({ requestBody: body, responseBody: body, requestHeaders: { 'content-type': 'application/json' } }));
    expect([cut.requestBody!.truncated, cut.responseBody!.truncated]).toEqual([true, true]);
    const whole = again(base({ responseBody: { text: '{}', encoding: 'utf8' } }));
    expect(whole.responseBody!.truncated).toBeUndefined();
  });

  it('redirectURL is redacted like the location header', () => {
    const e = base({ status: 302, responseHeaders: { location: 'https://api.example.com/cb?access_token=SECRET99&a=1' } });
    expect(entry(e).response.redirectURL).toContain('SECRET99');
    expect(JSON.stringify(entry(e, true))).not.toContain('SECRET99');
  });
});
