// CONTRACTS §28.2 and §28.3 in the host: sample traffic, and the report of a request through the panel's messages.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanUp, ex, of, problems, setup, text } from './v0180.fakes';

const SAMPLE = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'sample.har'), 'utf8');

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanUp();
  vi.useRealTimers();
});

describe('sample traffic (§28.2)', () => {
  const withSample = () => setup({ readSample: async () => SAMPLE });

  it('opens once, apart from live traffic, and closes when real traffic comes', async () => {
    const { ask, got, c, host } = withSample();
    await ask({ type: 'openSample' });
    await ask({ type: 'openSample' });
    expect(problems(got)).toEqual([]);
    const opened = of(got, 'openedTraffic');
    expect(opened).toHaveLength(2); // the second answer is for a panel that doesn't have it
    expect(new Set(opened.map((m) => m.file.id)).size).toBe(1);
    expect(opened[0].file).toMatchObject({ kind: 'sample', name: 'Sample traffic, made up' });
    expect(host.getExchanges()).toEqual([]);
    c.closeSample();
    expect(of(got, 'trafficFileClosed').map((m) => m.id)).toEqual([opened[0].file.id]);
    c.closeSample(); // nothing open any more
    expect(of(got, 'trafficFileClosed')).toHaveLength(1);
  });

  it('a request of it can be reported, and the report says where it comes from', async () => {
    const { ask, got } = withSample();
    await ask({ type: 'openSample' });
    const id = of(got, 'openedTraffic').flatMap((m) => m.exchanges)[0].id;
    await ask({ type: 'makeReport', id });
    expect(of(got, 'report')[0]).toMatchObject({ id, markdown: expect.stringMatching(/sample/i) });
  });

  it('an app that starts while the file is read: it stays closed', async () => {
    let read: (t: string) => void = () => undefined;
    const { ask, got, c } = setup({ readSample: () => new Promise<string>((r) => (read = r)) });
    const asked = ask({ type: 'openSample' });
    c.closeSample();
    read(SAMPLE);
    await asked;
    expect(of(got, 'openedTraffic')).toEqual([]);
    expect(problems(got).join()).toMatch(/stays closed/);
  });

  it('a host without it says so', async () => {
    const { ask, got } = setup();
    await ask({ type: 'openSample' });
    expect(problems(got).join()).toMatch(/not available here/);
  });
});

describe('report (§28.3)', () => {
  const SECRET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
  const request = (over: object = {}) =>
    ex('a', { url: `https://api.example.com/v1/me?access_token=${SECRET}`, requestHeaders: { authorization: `Bearer ${SECRET}` }, responseBody: text(`{"name":"Ann","token":"${SECRET}"}`), ...over });

  it('the panel gets the text without the secret; saving makes it anew and writes the same', async () => {
    const saved: [string, string][] = [];
    const { ask, got, host } = setup({ saveBytes: async (name, bytes) => { saved.push([name, Buffer.from(bytes).toString('utf8')]); return `/work/shop/exports/${name}`; } });
    host.push(request());
    await ask({ type: 'makeReport', id: 'a' });
    const { markdown } = of(got, 'report')[0];
    expect(markdown).toContain('/v1/me');
    expect(markdown).not.toContain(SECRET);
    await ask({ type: 'saveReport', id: 'a' });
    expect(saved).toHaveLength(1);
    expect(saved[0][0]).toMatch(/^report-GET-v1-me.*\.md$/);
    expect(saved[0][1]).toBe(markdown);
    expect(of(got, 'bodySaved')).toEqual([{ type: 'bodySaved', name: saved[0][0] }]); // never the folder
    expect(problems(got)).toEqual([]);
  });

  it('a cancelled save is answered too: the dialog waits for it', async () => {
    const { ask, got, host } = setup({ saveBytes: async () => undefined });
    host.push(request());
    await ask({ type: 'saveReport', id: 'a' });
    expect(of(got, 'bodySaved')).toEqual([{ type: 'bodySaved' }]);
  });

  it('an unknown id, a tunnel and unknown fields are refused, and no report is sent', async () => {
    const { ask, got, host } = setup({ saveBytes: async () => undefined });
    host.push(ex('t', { kind: 'tunnel', method: 'CONNECT', url: 'https://bank.example.com:443' }));
    await ask({ type: 'makeReport', id: 'nope' });
    await ask({ type: 'makeReport', id: 't' });
    await ask({ type: 'saveReport', id: 't' });
    await ask({ type: 'saveReport', id: 't', path: '/etc/x' } as never);
    expect(of(got, 'report')).toEqual([]);
    expect(problems(got)).toHaveLength(4);
  });
});
