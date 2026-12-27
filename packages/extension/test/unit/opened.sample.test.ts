// CONTRACTS §28.2: the sample traffic that ships with the extension: small, readable, and nothing real in it.
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { ownHeaderEntries, redactBody, redactFrameText, redactHeaders, redactUrl } from '../../src/agent/redact';
import { analyzeTraffic } from '../../src/analysis/issues';
import { createOpenedStore } from '../../src/opened';
import { openSample, SAMPLE_FILE, SAMPLE_NAME } from '../../src/opened/sample';
import { requestReport } from '../../src/report';

const EXTENSION = path.join(__dirname, '..', '..');
const FILE = path.join(EXTENSION, 'media', SAMPLE_FILE);
const text = fs.readFileSync(FILE, 'utf8');
const sample = openSample(text, 'f1');
const { exchanges } = sample;
/** The one secret in it. It says what it is. */
const FAKE_TOKEN = 'sample-token-that-opens-nothing';
const find = (what: (e: Exchange) => boolean) => exchanges.filter(what);

describe('sample traffic', () => {
  it('is an opened file of its own kind, every entry of it readable', () => {
    expect(sample).toMatchObject({ id: 'f1', kind: 'sample', name: SAMPLE_NAME, skipped: 0, problems: [] });
    expect(SAMPLE_NAME).toBe('Sample traffic, made up');
    expect(sample.count).toBe(JSON.parse(text).log.entries.length);
    expect(sample.count).toBeGreaterThanOrEqual(20);
    expect(sample.count).toBeLessThanOrEqual(30);
    const store = createOpenedStore();
    store.add(sample);
    expect(store.list()[0].kind).toBe('sample');
    expect(store.get(exchanges[3].id)).toBe(exchanges[3]);
  });

  it('has at most 60 KB', () => {
    expect(fs.statSync(FILE).size).toBeLessThanOrEqual(60 * 1024);
  });

  it('names no host but *.example, and no person', () => {
    for (const e of exchanges) expect(new URL(e.url).hostname).toMatch(/^[a-z]+\.shop\.example$/);
    for (const [, host] of text.matchAll(/(?:https?|wss?):\/\/([^/"\\\s?]+)/g)) expect(host).toMatch(/\.example$/);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/); // e-mail addresses
    expect(text).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/); // IP addresses
    expect(text).not.toMatch(/\+\d{6,}|\/Users\/|\/home\/[a-z]+\/|[A-Z]:\\\\/);
  });

  it('holds no secret the redaction would find, except the token that says it is none', () => {
    const plain = (s: string) => s.split(FAKE_TOKEN).join('[redacted]');
    let tokens = 0;
    for (const e of exchanges) {
      expect(redactUrl(e.url)).toBe(e.url);
      for (const h of [e.requestHeaders, e.responseHeaders]) {
        for (const [name, value] of ownHeaderEntries(redactHeaders(h))) {
          if (value === '[redacted]') {
            expect(h![name], name).toBe(`Bearer ${FAKE_TOKEN}`);
            tokens++;
          } else expect(value).toEqual(h![name]);
        }
      }
      if (e.requestBody && e.requestBody.encoding === 'utf8') expect(redactBody(e.requestBody, e.requestHeaders).text).toBe(e.requestBody.text);
      if (e.responseBody) expect(redactBody(e.responseBody, e.responseHeaders).text).toBe(plain(e.responseBody.text));
      for (const f of e.frames ?? []) if (f.text) expect(redactFrameText(f.text)).toBe(f.text);
      expect(requestReport(e)).not.toContain(FAKE_TOKEN);
    }
    expect(tokens).toBeGreaterThan(10);
    expect(find((e) => e.responseBody?.text.includes(FAKE_TOKEN) ?? false).map((e) => e.url)).toEqual(['https://api.shop.example/v1/login']);
    const upload = find((e) => e.requestBody?.encoding === 'base64');
    expect(upload).toHaveLength(1);
    expect(redactBody(upload[0].requestBody!, upload[0].requestHeaders).text).not.toContain('[redacted]');
  });

  it('shows what the tool can do', () => {
    const count = (what: (e: Exchange) => boolean) => find(what).length;
    expect(count((e) => /^\s*\{\s*"items": \[/.test(e.responseBody?.text ?? ''))).toBeGreaterThanOrEqual(2); // lists
    for (const status of [201, 204, 304, 404, 422, 500]) expect(count((e) => e.status === status), String(status)).toBeGreaterThanOrEqual(1);
    expect(count((e) => (e.durationMs ?? 0) > 3_000 && !e.kind)).toBe(1); // a slow one
    expect(count((e) => e.state === 'error' && !!e.error)).toBe(1);
    expect(count((e) => e.responseBody?.encoding === 'base64' && Buffer.from(e.responseBody.text, 'base64').subarray(1, 4).toString() === 'PNG')).toBe(2);
    expect(count((e) => e.graphql?.operationName === 'Recommendations')).toBe(1);
    expect(find((e) => e.kind === 'websocket')[0].frames).toHaveLength(6);
    expect(find((e) => e.kind === 'sse')[0].frames).toHaveLength(3);
    expect(exchanges.every((e) => !!e.screen)).toBe(true);
    const me = find((e) => e.url.endsWith('/v1/me'))[0];
    expect(JSON.parse(me.responseBody!.text).name).toBeNull(); // what an app fails on
  });

  it('has the same request three times, and one request for each item of a list', () => {
    expect(analyzeTraffic(exchanges).filter((i) => i.kind === 'duplicate')).toMatchObject([{ route: '/v1/settings', count: 3 }]);
    // Without a call site (a HAR has none) N+1 needs ten; here the shape is enough.
    expect(new Set(find((e) => /\/products\/\d+\/stock$/.test(e.url)).map((e) => e.url)).size).toBe(5);
  });

  it('says in a report that it is made up', () => {
    expect(requestReport(exchanges[0], { file: sample })).toContain('**This is sample traffic.**');
  });
});

describe('the package', () => {
  it('holds the sample and the pictures of the first steps', () => {
    const ignored = fs.readFileSync(path.join(EXTENSION, '.vscodeignore'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
    for (const l of ignored) expect(l).not.toMatch(/^media\/?(?:\*\*?)?$|sample|walkthrough|\*\.har|\*\.svg/);
  });
});
