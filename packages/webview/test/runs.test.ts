// CONTRACTS §26.5: where the app started again.
import { describe, expect, it } from 'vitest';
import type { Exchange } from '../src/protocol';
import { TIME_SCALE } from './time-scale';
import { appRuns, DIVIDER_TEXT, runDividers } from '../src/runs';

type Req = Pick<Exchange, 'id' | 'run' | 'startedAt'> & Partial<Exchange>;
const req = (id: string, run?: string, over: Partial<Exchange> = {}): Req => ({ id, run, startedAt: Number(id), ...over });
/** One request per word, in time order. */
const runsOf = (words: string, over: (run: string, i: number) => Partial<Exchange> = () => ({})) => words.split(' ').map((w, i) => req(String(i), w, over(w, i)));
const lines = (list: ReturnType<typeof req>[], all = list) => runDividers(list, all).map((d) => [d.index, d.at, DIVIDER_TEXT(d)]);

describe('restart dividers', () => {
  it('one before the first request of every run but the first', () => {
    expect(lines([req('1', 'a'), req('2', 'a'), req('3', 'b'), req('4', 'b'), req('5', 'c')])).toEqual([[2, 3, 'App restarted'], [4, 5, 'App restarted']]);
    expect(lines([req('1', 'a'), req('2', 'a')])).toEqual([]);
    expect(lines([])).toEqual([]);
  });
  it('requests that don\'t say their run make none', () => {
    expect(lines([req('1'), req('2', 'a'), req('3'), req('4', 'a')])).toEqual([]);
    expect(lines([req('1', 'a'), req('2'), req('3', 'b')])).toEqual([[2, 3, 'App restarted']]);
  });
  it('a run that goes on beside another is another app, not a restart', () => {
    expect(lines([req('1', 'a'), req('2', 'b'), req('3', 'a'), req('4', 'b')])).toEqual([[1, 2, 'App started']]);
    // and a restart after both is one
    expect(lines([req('1', 'a'), req('2', 'b'), req('3', 'a'), req('4', 'c')]).map((l) => l[2])).toEqual(['App started', 'App restarted']);
  });
  it('a filter keeps the line, at the run\'s first request that is shown, with the time the run started', () => {
    const all = [req('1', 'a'), req('2', 'b'), req('3', 'b'), req('4', 'c')];
    expect(lines([all[0], all[2]], all)).toEqual([[1, 2, 'App restarted']]);
    expect(lines([all[2]], all)).toEqual([[0, 2, 'App restarted']]); // also when nothing older is shown
    expect(lines([all[0]], all)).toEqual([]);
  });
});

describe('which runs are over (REVIEW-18 part 2, #4)', () => {
  const told = (list: Req[]) => {
    const { starts, over, from } = appRuns(list);
    return { restarted: [...starts].filter(([, s]) => s.restarted).map(([run]) => run), over: [...over], from };
  };
  it('one app, started again and again: every run but the last', () => {
    expect(told(runsOf('a a b c c'))).toEqual({ restarted: ['b', 'c'], over: ['a', 'b'], from: 3 });
    expect(told(runsOf('a a'))).toEqual({ restarted: [], over: [], from: 0 });
  });
  it('two devices, nobody restarted: none', () => {
    expect(told(runsOf('a b a b a'))).toEqual({ restarted: [], over: [], from: 0 });
  });
  it('two apps, one of them restarted: only its run before', () => {
    expect(told(runsOf('a b a b a2 b a2'))).toEqual({ restarted: ['a2'], over: ['a'], from: 1 });
    expect(told(runsOf('a b a b b2 a b2'))).toEqual({ restarted: ['b2'], over: ['b'], from: 0 });
  });
  it('both had gone quiet: one of them ended, so both stay until it is known which', () => {
    expect(told(runsOf('a b a b x x'))).toEqual({ restarted: ['x'], over: [], from: 0 });
    expect(told(runsOf('a b a b x x b'))).toEqual({ restarted: ['x'], over: ['a'], from: 1 });
    expect(told(runsOf('a b a b x y x'))).toEqual({ restarted: ['x', 'y'], over: ['a', 'b'], from: 4 }); // both restarted
  });
  it('an app that starts for the first time after another one that is quiet', () => {
    const from = (pkg: string): Partial<Exchange> => ({ source: { appFrame: 0, frames: [{ fn: 'f', uri: `package:${pkg}/api.dart`, line: 1, column: 1 }] } });
    expect(told(runsOf('a a b b', (run) => from(run === 'a' ? 'shop' : 'admin')))).toEqual({ restarted: [], over: [], from: 0 });
    expect(told(runsOf('a a b b', () => from('shop'))).over).toEqual(['a']);
    // A physical iPhone comes in another way than a simulator.
    expect(told(runsOf('a a b b', (run) => (run === 'b' ? { viaLan: true } : {}))).over).toEqual([]);
    // An app has more than one package of its own.
    expect(told(runsOf('a a b b', (_, i) => from(['shop', 'shop_api', 'shop_api', 'shop'][i]))).over).toEqual(['a']);
  });
  it('a connection that is still open, or was answered after the other start, is from an app that goes on', () => {
    const first = (e: Partial<Exchange>) => told(runsOf('a a b b', (_, i) => (i === 0 ? e : {}))).over;
    expect(first({ kind: 'websocket', state: 'pending' })).toEqual([]);
    expect(first({ state: 'completed', durationMs: 5 })).toEqual([]);
    expect(first({ state: 'completed', durationMs: 1 })).toEqual(['a']);
    expect(first({ state: 'error', durationMs: 5 })).toEqual(['a']); // the app closed it
  });
  it('stays quick with thousands of runs that go on beside each other', () => {
    const many = [...Array(5000).keys()].map((i) => req(String(i), `r${i % 2500}`));
    const t = performance.now();
    expect(appRuns(many).over.size).toBe(0);
    expect(performance.now() - t).toBeLessThan(200 * TIME_SCALE);
  });
});
