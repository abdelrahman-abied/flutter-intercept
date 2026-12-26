// CONTRACTS §26.7: what opening a file costs. A tenth of the largest file here; the 100 MB figures are in the report of 0.18.0.
import { describe, expect, it, vi } from 'vitest';
import { parseHar } from '../../src/opened';
import { MAX_CONTAINERS, MAX_DEPTH, MAX_VALUES } from '../../src/opened/har';
import { expectWithin } from './timing';

function file(entries: number, bodyBytes: number): string {
  const body = JSON.stringify({ items: 'x'.repeat(bodyBytes - 12) });
  const headers = Array.from({ length: 12 }, (_, i) => ({ name: `X-Header-${i}`, value: `value ${i}` }));
  return JSON.stringify({
    log: {
      version: '1.2',
      entries: Array.from({ length: entries }, (_, i) => ({
        startedDateTime: new Date(1.77e12 - i * 10).toISOString(),
        time: 5,
        request: { method: 'GET', url: `https://api.example.com/items/${i}`, headers },
        response: { status: 200, headers, content: { size: body.length, mimeType: 'application/json', text: body } },
        timings: { blocked: 1, dns: -1, connect: -1, send: 0, wait: 3, receive: 1 },
      })),
    },
  });
}

describe('cost', () => {
  it('10 MB, 2 000 requests', async () => {
    const text = file(2000, 3600);
    expect(text.length).toBeGreaterThan(9e6);
    let count = 0;
    await expectWithin(() => (count = parseHar(text, 'x.har', 'f1').count), 400);
    expect(count).toBe(2000);
  });

  it('texts made to be slow are not: linear in the size', async () => {
    const entry = (over: object) => ({ startedDateTime: '2026-03-01T10:00:00Z', request: { method: 'GET', url: 'https://a.example.com/' }, response: { status: 200 }, ...over });
    const texts = [
      [entry({ response: { status: 200, content: { text: `${'='.repeat(4_000_000)}`, encoding: 'base64' } } })],
      [entry({ response: { status: 200, content: { text: `${'A'.repeat(4_000_003)}!`, encoding: 'base64' } } })],
      [entry({ _error: ' '.repeat(4_000_000) })],
      [entry({ response: { status: 200, content: { mimeType: `a/b${' '.repeat(4_000_000)}x` } } })],
      [entry({ request: { method: 'GET', url: `https://a.example.com/${'/'.repeat(60_000)}`, headers: Array.from({ length: 200 }, () => ({ name: 'x', value: '\r'.repeat(60_000) })) } })],
      [entry({ _webSocketMessages: Array.from({ length: 200_000 }, () => ({ type: 'send', opcode: 2, data: 'AAAA' })) })],
      Array.from({ length: 500_000 }, () => 0),
    ].map((entries) => JSON.stringify({ log: { entries } }));
    await expectWithin(() => texts.forEach((t) => parseHar(t, 'x', 'f1')), 1500);
  });

  // REVIEW-18 #3: small in bytes, seconds and gigabytes once parsed.
  const inside = (x: string) => `{"log":{"entries":[],"x":${x}}}`;
  it.each([
    ['objects', () => inside(`[${'{},'.repeat(MAX_CONTAINERS)}0]`)],
    ['lists', () => inside(`[${'[],'.repeat(MAX_CONTAINERS)}0]`)],
    ['values', () => inside(`[${'0,'.repeat(MAX_VALUES)}0]`)],
    ['levels', () => inside('['.repeat(MAX_DEPTH) + ']'.repeat(MAX_DEPTH))],
  ])('too many %s: refused before they are built', (_name, make) => {
    const text = make();
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(() => parseHar(text, 'x.har', 'f1')).toThrow('"x.har" can\'t be opened: its content is far more complex than recorded traffic');
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('what is inside a string does not count, also behind escaped quotes', () => {
    const text = JSON.stringify({ log: { entries: [], x: `"\\"${'[{,"\\'.repeat(MAX_CONTAINERS / 2)}`, y: '\\' } });
    expect(parseHar(text, 'x.har', 'f1').count).toBe(0);
    expect(parseHar(inside('['.repeat(MAX_DEPTH - 2) + ']'.repeat(MAX_DEPTH - 2)), 'x.har', 'f1').count).toBe(0);
  });
});
