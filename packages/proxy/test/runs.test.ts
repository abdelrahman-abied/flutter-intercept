// CONTRACTS §27.2: runs whose process is known (`Exchange.app`) and where it runs. Without them appRuns guesses as before:
// webview/test/runs.test.ts.
import { describe, expect, it } from 'vitest';
import type { Exchange } from '../src';
import { appRuns, beforeRestart, type AppPlace, type RunRequest } from '../src/runs';
import { bestOfMs, budget } from './timing';

const A = 'android:100';
const B = 'macos:200';
const C = 'android:300';
const place = (app: string, where: string): AppPlace => ({ app, place: where });

/** `run@app` or `run` or `@app` per word, one request each, in time order. */
const list = (words: string, over: (word: string, i: number) => Partial<Exchange> = () => ({})): RunRequest[] =>
  words.split(' ').map((w, i) => {
    const [run, app] = w.split('@');
    return { id: String(i), startedAt: i, ...(run ? { run } : {}), ...(app ? { app: ({ A, B, C } as Record<string, string>)[app] } : {}), ...over(w, i) };
  });
const told = (all: RunRequest[], places?: AppPlace[]) => {
  const { starts, over, from } = appRuns(all, places);
  return { restarted: [...starts].filter(([, s]) => s.restarted).map(([run]) => run), over: [...over], from };
};

describe('which run ended', () => {
  it('the same process: a hot restart, for certain, also beside another app that is quiet', () => {
    // Without the apps both a and b could have ended at a2.
    expect(told(list('a b a b a2 a2'))).toEqual({ restarted: ['a2'], over: [], from: 0 });
    expect(told(list('a@A b@B a@A b@B a2@A a2@A'))).toEqual({ restarted: ['a2'], over: ['a'], from: 1 });
    // A connection of the old isolate that is still shown as open changes nothing.
    expect(told(list('a@A a@A a2@A', (_, i) => (i === 0 ? { state: 'pending' } : {}))).over).toEqual(['a']);
  });

  it('another process in the same place: started again; in another place: another app', () => {
    const all = list('a@A a@A c@C c@C');
    expect(told(all, [place(A, 'p1'), place(C, 'p1')])).toEqual({ restarted: ['c'], over: ['a'], from: 2 });
    expect(told(all, [place(A, 'p1'), place(C, 'p2')])).toEqual({ restarted: [], over: [], from: 0 });
    expect(appRuns(all, [place(A, 'p1'), place(C, 'p2')]).starts.get('c')).toEqual({ at: 2, restarted: false, app: C });
    // One of the two isn't known: as without places.
    expect(told(all, [place(A, 'p1')])).toEqual(told(list('a a c c')));
  });

  it('another operating system is another device', () => {
    expect(told(list('a@A a@A b@B b@B'))).toEqual({ restarted: [], over: [], from: 0 });
  });

  it('an older entry says nothing: decided as before', () => {
    expect(told(list('a a b@B b@B'))).toEqual({ restarted: ['b'], over: ['a'], from: 2 });
    expect(told(list('a@A a@A b b'))).toEqual({ restarted: ['b'], over: ['a'], from: 2 });
  });

  it('two devices with the same process id are not told apart, but nothing is hidden wrongly', () => {
    const twice = [place(A, 'p1'), place(A, 'p2')];
    const all = list('a@A b@A a@A b@A');
    expect(told(all, twice)).toEqual({ restarted: [], over: [], from: 0 });
    expect(appRuns(all, twice).apps.size).toBe(0);
    expect(told(list('a@A a@A b@A b@A'), twice)).toEqual(told(list('a a b b')));
  });

  it('a run that is heard again was not over', () => {
    expect(told(list('a@A a2@A a@A a2@A')).over).toEqual([]); // two engines in one process
  });

  it('what one restart settles is not guessed again', () => {
    // x ended a or b. Then b's process starts again: that one is over; x may have ended a, or an app nobody knows.
    const r = told(list('a b@B a b@B x x b2@B'));
    expect(r.over).toEqual(['b']);
    expect(r.restarted).toEqual(['x', 'b2']);
    // So x ended a, and what starts while only a and x are quiet ended x.
    expect(told(list('a b@B a b@B x x b2@B z z b2@B')).over.sort()).toEqual(['a', 'b', 'x']);
  });

  it('a hundred restarts of two apps at once', () => {
    const words = Array.from({ length: 100 }, (_, i) => `a${i}@A b${i}@B a${i}@A b${i}@B`).join(' ');
    const r = appRuns(list(words));
    expect(r.over.size).toBe(198);
    expect(r.over.has('a99') || r.over.has('b99')).toBe(false);
  });

  it('stays quick', () => {
    const many: RunRequest[] = Array.from({ length: 5000 }, (_, i) => ({ id: String(i), startedAt: i, run: `r${i % 2500}`, app: `android:${1 + (i % 2500)}` }));
    const places = many.map((r) => place(r.app!, r.run!));
    expect(bestOfMs(() => appRuns(many, places))).toBeLessThan(budget(200));
  });
});

describe('"Since last restart"', () => {
  const kept = (all: RunRequest[], places?: AppPlace[]) => {
    const runs = appRuns(all, places);
    return all.filter((e, i) => !beforeRestart(runs, e as Exchange, i)).map((e) => e.id);
  };

  it('a background isolate names its app and no run: it goes with that app', () => {
    //            0   1   2   3  4  5   6    7
    const all = list('a@A b@B @A @B a@A b@B a2@A @A');
    expect(kept(all)).toEqual(['1', '3', '5', '6', '7']); // B did not restart: its background request stays, A's older one goes
  });

  it('a process that ended is over with all it sent, whenever that was', () => {
    const all = list('a@A c@C @A c@C @C');
    expect(kept(all, [place(A, 'p'), place(C, 'p')])).toEqual(['1', '3', '4']);
  });

  it('nothing goes when nothing restarted, also what came before the first run', () => {
    const all = list('@A a@A @B b@B');
    expect(kept(all)).toEqual(['0', '1', '2', '3']);
  });

  it('never a request that is still open', () => {
    const all = list('a@A @A a2@A', (w) => (w === '@A' ? { state: 'paused-request' } : {}));
    expect(kept(all)).toEqual(['1', '2']);
  });
});
