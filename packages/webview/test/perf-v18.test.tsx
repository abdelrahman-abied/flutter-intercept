// @vitest-environment happy-dom
// CONTRACTS §26.4, §26.5, §26.7: the list with restart lines, error badges and screens, and an opened file of the largest size.
// Structure first (the same rows in the DOM whatever the history), then time against the same list without them.
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/components/App';
import type { Host } from '../src/host';
import type { AppError, Exchange, HostMsg } from '../src/protocol';
import { runDividers } from '../src/runs';
import { status } from './fixtures';
import { TIME_SCALE } from './time-scale';

let root: HTMLElement;
let listener: ((m: HostMsg) => void) | undefined;
const host: Host = {
  post: () => {}, getState: () => undefined, setState: () => {},
  onMessage: (l) => { listener = l; return () => { listener = undefined; }; },
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const mount = () => act(() => { render(<App host={host} />, root); });
const emit = async (...msgs: HostMsg[]) => {
  const s = performance.now();
  await act(async () => { for (const m of msgs) listener!(m); await tick(); });
  return performance.now() - s;
};
const rowCount = () => root.querySelectorAll('.row').length;
const median = (l: number[]) => [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)];
/** What the work itself takes: other programs on the machine only ever add to it. */
const best = (l: number[]) => Math.min(...l);

const T0 = 1_700_000_000_000;
/** A run every 20 requests: 49 lines in 1 000 of them. */
function traffic(n: number, marked: boolean, prefix = 'x'): Exchange[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`, startedAt: T0 + i * 7, durationMs: 20, state: 'completed' as const, method: 'GET', url: `https://api.example.com/v1/products/${i}`,
    requestHeaders: {}, status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: `{"id":${i}}`, encoding: 'utf8' as const },
    ...(marked ? { run: `run-${Math.floor(i / 20)}`, screen: `/product/${i}` } : {}),
  }));
}
/** 100 errors with 3 links each, to the first 300 requests. */
const errors = (): AppError[] => Array.from({ length: 100 }, (_, i) => ({
  id: `err-${i}`, at: T0 + i, lastAt: T0 + i, count: 1, sessionId: 's', source: 'unhandled', message: `type 'Null' is not a subtype of type 'String' ${i}`, frames: [],
  links: [0, 1, 2].map((k) => ({ exchangeId: `x${i * 3 + k}`, confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }] })),
}));

beforeEach(() => {
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); root.remove(); });

describe('1 000 requests with restart lines and error badges', () => {
  const plain = traffic(1000, false);
  const marked = traffic(1000, true);
  const snapshot = async (list: Exchange[], appErrors: AppError[]) => {
    await mount();
    const ms = await emit({ type: 'snapshot', exchanges: list, rules: [], status }, { type: 'appErrors', errors: appErrors });
    const out = { ms, rows: rowCount(), badges: root.querySelectorAll('.err-badge').length, lines: root.querySelectorAll('.run-divider').length };
    render(null, root);
    return out;
  };

  it('render as many rows as without them, within 4× the time', async () => {
    await snapshot(plain, []);
    await snapshot(marked, errors());
    const a: Awaited<ReturnType<typeof snapshot>>[] = [];
    const b: typeof a = [];
    for (let i = 0; i < 5; i++) { a.push(await snapshot(plain, [])); b.push(await snapshot(marked, errors())); }
    console.log(`[v18 perf] snapshot of 1k: plain ${best(a.map((x) => x.ms)).toFixed(1)} ms (${a[0].rows} rows), marked ${best(b.map((x) => x.ms)).toFixed(1)} ms (${b[0].rows} rows, ${b[0].lines} lines, ${b[0].badges} badges)`);
    expect(b[0].rows).toBe(a[0].rows);
    expect(b[0].rows).toBeLessThan(80);
    expect(b[0].lines).toBeGreaterThan(0);
    expect(b[0].badges).toBeGreaterThan(0);
    expect(best(b.map((x) => x.ms))).toBeLessThan(4 * Math.max(best(a.map((x) => x.ms)), 5));
  });

  it('one more request takes no longer than without them (≤ 3×)', async () => {
    const add = async (list: Exchange[], appErrors: AppError[]) => {
      await mount();
      await emit({ type: 'snapshot', exchanges: list, rules: [], status }, { type: 'appErrors', errors: appErrors });
      const times: number[] = [];
      for (let i = 0; i < 9; i++) times.push(await emit({ type: 'exchange', exchange: { ...list[0], id: `n${i}`, startedAt: T0 + 10_000 + i, ...(list[0].run ? { run: 'run-49' } : {}) } }));
      render(null, root);
      return best(times);
    };
    await add(marked, errors());
    const a = await add(plain, []);
    const b = await add(marked, errors());
    console.log(`[v18 perf] one more request at 1k: plain ${a.toFixed(1)} ms, marked ${b.toFixed(1)} ms`);
    expect(b).toBeLessThan(3 * Math.max(a, 3));
  });
});

it('an opened file with 20 000 requests: the same few rows, and its 40 parts are taken in one after the other', async () => {
  const all = traffic(20_000, false, 'open-f1-');
  await mount();
  await emit({ type: 'snapshot', exchanges: traffic(100, true), rules: [], status });
  const live = rowCount();
  const times: number[] = [];
  for (let i = 0; i < all.length; i += 500) {
    const more = i + 500 < all.length;
    times.push(await emit({ type: 'openedTraffic', file: { id: 'f1', name: 'big.har', kind: 'har', count: all.length, skipped: 0, problems: [] }, exchanges: all.slice(i, i + 500), ...(more ? { more: true as const } : {}) }));
  }
  console.log(`[v18 perf] 20k requests of a file: ${times.reduce((x, y) => x + y, 0).toFixed(0)} ms in ${times.length} parts, slowest ${Math.max(...times).toFixed(1)} ms (${rowCount()} rows)`);
  expect(rowCount()).toBeLessThan(80);
  expect(rowCount()).toBeLessThanOrEqual(live + 5);
  expect(root.querySelector('.file-bar-text')!.textContent).toContain('20,000 requests');
  expect(median(times)).toBeLessThan(100 * TIME_SCALE);
}, 30_000 * TIME_SCALE);

it('finding the restarts is linear: 10 000 requests, a run each', () => {
  const list = Array.from({ length: 10_000 }, (_, i) => ({ id: `x${i}`, startedAt: i, run: `r${i}` }));
  const s = performance.now();
  expect(runDividers(list, list)).toHaveLength(9_999);
  expect(performance.now() - s).toBeLessThan(200 * TIME_SCALE);
});
