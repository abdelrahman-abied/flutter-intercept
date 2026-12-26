// CONTRACTS §26.9: the course of a resilience check, with a clock of its own. The property that matters most: however it ends,
// the rule is gone and stays gone. What the answers look like to a real client: faults.proxy.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { matches } from '@flutter-intercept/proxy/rules';
import type { AppError, ErrorLink } from '../../src/errors/types';
import { createFaultRunner, FAULT_CASES, isCheckRuleId, report, type FaultCase, type FaultRunner, type FaultRunnerDeps } from '../../src/faults';
import { AFTER_STOP_MS, BY_HAND_MS, ANSWER_LIMIT_MS, CALL_WAIT_MS, LINK_WAIT_MS, MAX_ATTEMPTS, MAX_FOREIGN, PROBLEMS, RESEND_MS, RESTART_LIMIT_MS, SAY_STOPPED_MS, WATCH_MS } from '../../src/faults/runner';

const T0 = Date.UTC(2026, 2, 1);
const USERS = 'https://api.example.com/users/1';
const ITEMS = 'https://api.example.com/items';
const ME = 'https://api.example.com/me';

/** The app, the proxy and the host in one: requests follow the rule the way the proxy applies it. */
class Fake {
  rule: Rule | undefined;
  /** CONTRACTS §27.2: whose requests the rule is for. */
  ruleApp: string | undefined;
  /** What `restartApp` was asked for. */
  restartedApps: (string | undefined)[] = [];
  /** Every call of setCheckRule. */
  sets: (string | undefined)[] = [];
  used = new Map<string, number>();
  list: Exchange[] = [];
  errs: AppError[] = [];
  stopped = false;
  logs: string[] = [];
  released: string[] = [];
  restarts = 0;
  /** Settles the restart that is on its way. */
  restarted: (() => void) | undefined;
  restartFailed: ((e: Error) => void) | undefined;
  runId: string | undefined;
  runner: FaultRunner;
  private n = 0;

  constructor(over: Partial<FaultRunnerDeps> = {}, withRestart = false) {
    this.runner = createFaultRunner({
      exchanges: () => this.list,
      setCheckRule: (r, app) => {
        this.sets.push(r?.id);
        this.rule = r;
        this.ruleApp = app;
      },
      errors: () => this.errs,
      appStopped: () => this.stopped,
      log: (m) => void this.logs.push(m),
      release: (id) => void this.released.push(id),
      ...(withRestart
        ? {
            restartApp: (app?: string) => {
              this.restarts++;
              this.restartedApps.push(app);
              return new Promise<void>((resolve, reject) => {
                this.restarted = resolve;
                this.restartFailed = reject;
              });
            },
          }
        : {}),
      ...over,
    });
  }

  /** The app calls `url`; `over` = how it ends up in the list. Returns the exchange (its final state when it's over at once). */
  call(url: string, over: Partial<Exchange> = {}): Exchange {
    const foreign = this.ruleApp !== undefined && over.app !== undefined && over.app !== this.ruleApp;
    const rule = this.rule && !foreign && !over.initiator && (this.used.get(this.rule.id) ?? 0) < this.rule.times! && matches(this.rule.match, 'GET', url) ? this.rule : undefined;
    if (rule) this.used.set(rule.id, (this.used.get(rule.id) ?? 0) + 1);
    const pending: Exchange = { id: `e${++this.n}`, startedAt: Date.now(), method: 'GET', url, requestHeaders: {}, state: 'pending', ...(rule ? { matchedRuleId: rule.id } : {}), ...(this.runId ? { run: this.runId } : {}), ...(over.initiator ? { initiator: over.initiator } : {}), ...(over.app ? { app: over.app } : {}) };
    this.list.push(pending);
    this.runner.onExchange(pending);
    const a = rule?.action;
    if (over.state === 'pending' || (a?.kind === 'mock' && a.delayMs && !over.state)) return pending;
    const end: Partial<Exchange> =
      a?.kind === 'mock' ? { state: 'mocked', status: a.status } : a?.kind === 'fault' ? { state: 'blocked' } : { state: 'completed', status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"id":1}', encoding: 'utf8' }, ...(a?.kind === 'mutate' ? { simulated: 'Mutated: $ → {}' } : {}) };
    return this.end(pending, { ...end, ...over });
  }

  end(e: Exchange, over: Partial<Exchange>): Exchange {
    const done: Exchange = { ...e, durationMs: Date.now() - e.startedAt, ...over };
    this.list[this.list.findIndex((x) => x.id === e.id)] = done;
    this.runner.onExchange(done);
    return done;
  }

  error(links: ErrorLink[] = [], over: Partial<AppError> = {}): AppError {
    const e: AppError = { id: `err-${this.errs.length + 1}`, at: Date.now(), lastAt: Date.now(), count: 1, sessionId: 's', source: 'unhandled', message: 'x', frames: [], links, ...over };
    this.errs.push(e);
    this.runner.onAppErrors();
    return e;
  }

  /** The debugger stops the app / Continue. */
  debugger(stopped: boolean): void {
    this.stopped = stopped;
    this.runner.onAppStopped();
  }

  keys(...urls: string[]): string[] {
    return urls.map((u) => this.runner.candidates().find((c) => u.startsWith(`https://${c.host}${c.route.replace('/{id}', '')}`))!.key);
  }

  start(urls: string[], cases: readonly FaultCase[], restart = false, app?: string): void {
    this.runner.start({ endpoints: this.keys(...urls), cases: [...cases], restart, ...(app ? { app } : {}) });
  }

  /** `error-500: ok, …` of one endpoint. */
  states(i = 0): Record<string, string> {
    return Object.fromEntries(Object.entries(this.runner.run()!.endpoints[i].cases).map(([c, r]) => [c, r.state]));
  }
}

const likely = (exchangeId: string): ErrorLink => ({ exchangeId, confidence: 'likely', evidence: [] });
const possible = (exchangeId: string): ErrorLink => ({ exchangeId, confidence: 'possible', evidence: [] });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let f: Fake;
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  f = new Fake();
  for (const u of [USERS, ITEMS, ME]) f.call(u);
  vi.advanceTimersByTime(1000);
});
afterEach(() => {
  f.runner.dispose();
  expect(f.rule).toBeUndefined(); // in every test of this file
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

const withRestart = (over: Partial<FaultRunnerDeps> = {}) => {
  f = new Fake(over, true);
  for (const u of [USERS, ITEMS, ME]) f.call(u);
  vi.advanceTimersByTime(1000);
};

describe('starting', () => {
  it('refuses with a sentence, and sets nothing', () => {
    const [key] = f.keys(USERS);
    const go = (o: object) => () => f.runner.start({ endpoints: [key], cases: ['offline'], restart: false, ...o });
    expect(go({ endpoints: [] })).toThrow('Choose at least one endpoint');
    expect(go({ endpoints: 'x' })).toThrow('Choose at least one endpoint');
    expect(go({ cases: [] })).toThrow('Choose at least one test');
    expect(go({ cases: ['rm -rf'] })).toThrow('Choose at least one test');
    expect(go({ endpoints: [key, 'gone'] })).toThrow('not in the recorded traffic any more');
    expect(go({ endpoints: Array.from({ length: 31 }, (_, i) => String(i)) })).toThrow('at most 30');
    expect(go({ restart: true })).toThrow("can't be restarted from here");
    expect(f.sets).toEqual([]);
    expect(f.runner.run()).toBeUndefined();
    go({})();
    expect(go({})).toThrow('already running');
    f.runner.dispose();
    expect(go({})).toThrow('not available any more');
  });

  it('a chosen endpoint counts once, tests in one order, 401 last for all of them', async () => {
    const [u, i] = f.keys(USERS, ITEMS);
    f.runner.start({ endpoints: [u, i, u], cases: ['unauthorized', 'offline', 'error-500', 'offline'], restart: false });
    expect(f.runner.run()!.endpoints.map((e) => [e.route, Object.keys(e.cases)])).toEqual([['/users/{id}', ['error-500', 'unauthorized', 'offline']], ['/items', ['error-500', 'unauthorized', 'offline']]]);
    const order: string[] = [];
    while (f.runner.run()!.state === 'running') {
      const r = f.rule!;
      const url = matches(r.match, 'GET', USERS) ? USERS : ITEMS;
      order.push(`${url === USERS ? 'users' : 'items'} ${r.name!.split(': ')[1]}`);
      f.call(url);
      await tick(WATCH_MS);
    }
    expect(order).toEqual(['users 500 error', 'users offline', 'items 500 error', 'items offline', 'users 401 unauthorized', 'items 401 unauthorized']);
    expect(f.runner.run()!.state).toBe('done');
  });

  it('a test that does not apply is said at once; nothing to do is done', () => {
    f.call('https://api.example.com/flag', { responseBody: { text: 'true', encoding: 'utf8' }, responseHeaders: { 'content-type': 'application/json' } });
    f.start(['https://api.example.com/flag'], ['empty', 'null-fields']);
    expect(f.runner.run()).toMatchObject({ state: 'done' });
    expect(f.states()).toEqual({ empty: 'not-applicable', 'null-fields': 'not-applicable' });
    expect(f.sets.filter(Boolean)).toEqual([]);
  });
});

describe('one bad answer', () => {
  it('waits for the call, takes the rule away at once, watches 3 s', async () => {
    f.start([USERS], ['error-500', 'offline']);
    expect(f.runner.run()!.endpoints[0].cases['error-500']).toEqual({ state: 'testing' });
    expect(f.states().offline).toBe('waiting');
    f.call(ITEMS);
    expect(f.rule).toBeDefined();
    const e = f.call('https://api.example.com/users/77?x=1');
    expect(e.state).toBe('mocked');
    expect(f.rule).toBeUndefined();
    expect(f.runner.run()!.endpoints[0].cases['error-500']).toEqual({ state: 'testing', exchangeId: e.id });
    f.call(USERS); // the app's own retry gets the real answer
    await tick(WATCH_MS - 1);
    expect(f.rule).toBeUndefined();
    await tick(1);
    expect(f.runner.run()!.endpoints[0].cases['error-500']).toEqual({ state: 'ok', exchangeId: e.id });
    expect(f.rule!.action.kind).toBe('fault');
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.runner.run()).toMatchObject({ state: 'done' });
    expect(f.rule).toBeUndefined();
    expect(f.sets.at(-1)).toBeUndefined();
    expect(new Set(f.sets.filter(Boolean)).size).toBe(2); // the proxy counts by id: never the same twice
  });

  it('a held answer: the 3 s start when it ends, not when it was asked', async () => {
    f.start([USERS], ['empty']);
    const e = f.call(USERS, { state: 'pending' });
    await tick(10_000);
    f.end(e, { state: 'completed', status: 200, simulated: 'Slow 3G · Mutated: $ → {}' });
    await tick(WATCH_MS - 1);
    expect(f.states().empty).toBe('testing');
    await tick(1);
    expect(f.states().empty).toBe('ok');
  });

  it('a request from the editor or an agent, a preflight or another method is not the app', async () => {
    f.start([USERS], ['error-500']);
    const first = f.rule!.id;
    f.call(USERS, { initiator: 'editor' });
    expect(f.states()['error-500']).toBe('testing');
    expect(f.runner.run()!.endpoints[0].cases['error-500']!.exchangeId).toBeUndefined();
    expect(f.rule!.id).toBe(first); // the proxy doesn't use the rule for it
    f.runner.onExchange({ id: 'p', startedAt: Date.now(), method: 'OPTIONS', url: USERS, requestHeaders: {}, state: 'mocked', status: 204, cors: { preflight: true } });
    expect(f.rule!.id).toBe(first);
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
  });

  it.each<[string, FaultCase, Partial<Exchange>]>([
    ['a 304 has nothing to change', 'empty', { state: 'completed', status: 304, simulated: undefined }],
    ['the server failed by itself', 'null-fields', { state: 'completed', status: 500, simulated: 'Mutated: $[*] → null' }],
    ['the body was no JSON this time', 'empty', { state: 'completed', status: 200, simulated: undefined, notes: ['Mutate rule not applied: …'] }],
    ['the server could not be reached', 'empty', { state: 'error', status: 502 }],
    ['the app left before the answer', 'error-500', { state: 'error', status: undefined, error: 'Connection aborted' }],
  ])('not the promised answer (%s): again, 3 times in all', async (_name, c, over) => {
    f.start([USERS], [c]);
    f.call(USERS, over);
    expect(f.runner.run()!.endpoints[0].cases[c]).toEqual({ state: 'testing' });
    f.call(USERS, over);
    expect(f.states()[c]).toBe('testing');
    const last = f.call(USERS, over);
    expect(f.runner.run()!.endpoints[0].cases[c]).toEqual({ state: 'not-applicable', exchangeId: last.id });
    expect(f.runner.run()!.state).toBe('done');
  });

  it('a server that never answers is no test either', async () => {
    f.start([USERS], ['empty', 'error-500']);
    f.call(USERS, { state: 'pending' });
    await tick(ANSWER_LIMIT_MS);
    expect(f.rule).toBeDefined(); // tried again
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
  });
});

describe('the debugger stops the app', () => {
  it('at the error the bad answer caused: no "ok" before Continue, and then the error', async () => {
    f.start([USERS], ['null-fields', 'unauthorized']);
    const e = f.call(USERS);
    await tick(40);
    f.debugger(true);
    await tick(SAY_STOPPED_MS);
    expect(f.runner.run()!.appStopped).toBe(true);
    await tick(10 * 60_000);
    expect(f.states()).toEqual({ 'null-fields': 'testing', unauthorized: 'waiting' });
    f.debugger(false);
    expect(f.runner.run()).not.toHaveProperty('appStopped');
    await tick(60);
    const err = f.error([likely(e.id)]);
    expect(f.runner.run()!.endpoints[0].cases['null-fields']).toEqual({ state: 'error', exchangeId: e.id, errorId: err.id });
    await tick(WATCH_MS);
    expect(f.states().unauthorized).toBe('testing');
  });

  it('an error without a link counts as well, also when the stop came just before the 3 s were over', async () => {
    f.start([USERS], ['error-500']);
    f.call(USERS);
    await tick(WATCH_MS - 5);
    f.debugger(true);
    await tick(20_000);
    f.debugger(false);
    await tick(AFTER_STOP_MS - 100);
    expect(f.states()['error-500']).toBe('testing');
    f.error();
    await tick(LINK_WAIT_MS + 100);
    expect(f.states()['error-500']).toBe('error');
  });

  it('elsewhere, a breakpoint: what is left of the 3 s runs after Continue', async () => {
    f.start([USERS], ['error-500']);
    f.call(USERS);
    await tick(500);
    f.debugger(true);
    f.debugger(true); // told twice
    await tick(60_000);
    f.debugger(false);
    await tick(WATCH_MS - 500 - 1);
    expect(f.states()['error-500']).toBe('testing');
    await tick(1);
    expect(f.states()['error-500']).toBe('ok');
    f.error(); // too late for it
    expect(f.states()['error-500']).toBe('ok');
  });

  it('again and again: each stop counts', async () => {
    f.start([USERS], ['error-500']);
    f.call(USERS);
    for (let i = 0; i < 5; i++) {
      await tick(200);
      f.debugger(true);
      await tick(5000);
      f.debugger(false);
    }
    expect(f.states()['error-500']).toBe('testing');
    await tick(WATCH_MS - 1000);
    expect(f.states()['error-500']).toBe('ok');
  });

  // A conditional breakpoint or a logpoint: the debugger stops the app for a moment each time.
  it.each([16, 100, 500, 900, 1100])('a logpoint hit every %i ms: the check goes on, and the panel hears nothing of it', async (every) => {
    f.start([USERS], ['error-500']);
    f.call(USERS);
    let told = 0;
    const sub = f.runner.onDidChange(() => told++);
    let took = 0;
    while (f.runner.run()!.state === 'running' && took < 60_000) {
      f.debugger(true);
      await tick(2);
      f.debugger(false);
      await tick(every - 2);
      took += every;
    }
    sub.dispose();
    expect(f.states()['error-500']).toBe('ok');
    expect(took).toBeLessThan(WATCH_MS + 1500);
    expect(told).toBeLessThanOrEqual(3); // the result and the end
  });

  it('a stop once the 3 s are over opens them again for nothing', async () => {
    for (const stop of [false, true]) {
      f.start([USERS], ['error-500']);
      f.call(USERS);
      await tick(WATCH_MS - 100);
      const early = f.error(); // may still get a link: waited for
      await tick(500);
      if (stop) {
        f.debugger(true);
        await tick(5000);
        f.debugger(false);
      }
      early.links = [likely('another')];
      f.error(); // after the time: not this answer's
      await tick(LINK_WAIT_MS * 2);
      expect(f.states()['error-500'], `stop ${stop}`).toBe('ok');
      f.errs = [];
    }
  });

  it('the clock is set back before a stop: no longer wait than there was', async () => {
    f.start([USERS], ['error-500']);
    f.call(USERS);
    await tick(100);
    vi.setSystemTime(Date.now() - 3_600_000);
    f.debugger(true);
    await tick(BY_HAND_MS);
    f.debugger(false);
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
  });

  it('offline: the half second for the second request stands still too', async () => {
    f.start([USERS], ['offline']);
    f.call(USERS);
    await tick(100);
    f.debugger(true);
    await tick(10_000);
    expect(f.rule).toBeDefined();
    f.debugger(false);
    await tick(RESEND_MS - 100);
    expect(f.rule).toBeUndefined();
    await tick(WATCH_MS);
    expect(f.states().offline).toBe('ok');
  });

  it('before the app has called: "not called" waits as well, and a check can start in a stop', async () => {
    withRestart();
    f.stopped = true;
    f.start([USERS], ['error-500'], true);
    await tick(SAY_STOPPED_MS);
    expect(f.runner.run()!.appStopped).toBe(true);
    f.restarted!();
    await tick(CALL_WAIT_MS * 3);
    expect(f.states()['error-500']).toBe('testing');
    f.debugger(false);
    await tick(CALL_WAIT_MS - 1);
    expect(f.states()['error-500']).toBe('testing');
    await tick(1);
    expect(f.states()['error-500']).toBe('not-called');
  });

  it('an answer that ends in a stop, and one that never ends', async () => {
    f.start([USERS], ['empty']);
    const e = f.call(USERS, { state: 'pending' });
    await tick(100);
    f.debugger(true);
    await tick(ANSWER_LIMIT_MS * 2);
    expect(f.runner.run()!.endpoints[0].cases.empty).toEqual({ state: 'testing', exchangeId: e.id });
    f.end(e, { state: 'completed', status: 200, simulated: 'Mutated: $ → {}' });
    await tick(30_000);
    f.debugger(false);
    await tick(WATCH_MS - 1);
    expect(f.states().empty).toBe('testing');
    await tick(1);
    expect(f.states().empty).toBe('ok');
  });

  it.each(['stop', 'sessionEnded', 'dispose'] as const)('%s in a stop leaves nothing behind', async (end) => {
    f.start([USERS, ITEMS], ['error-500']);
    f.call(USERS);
    f.debugger(true);
    f.runner[end]();
    expect(f.runner.run()).toMatchObject({ state: 'stopped' });
    expect(f.runner.run()).not.toHaveProperty('appStopped');
    f.debugger(false);
    await tick(60_000);
    expect(f.rule).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('offline: a browser sends the GET again by itself', () => {
  it('that one is offline too, and it is the test', async () => {
    f.start([USERS], ['offline']);
    f.call(USERS);
    await tick(5);
    const again = f.call(USERS);
    expect(again.state).toBe('blocked');
    expect(f.rule).toBeUndefined();
    expect(f.call(USERS).state).toBe('completed'); // the app's own retry later
    expect(f.runner.run()!.endpoints[0].cases.offline).toEqual({ state: 'testing', exchangeId: again.id });
    await tick(WATCH_MS - 1);
    expect(f.states().offline).toBe('testing'); // 3 s from the second
    await tick(1);
    expect(f.runner.run()!.endpoints[0].cases.offline).toEqual({ state: 'ok', exchangeId: again.id });
  });

  it.each([0, 1])('an error linked to either of them counts (%i)', async (i) => {
    f.start([USERS], ['offline']);
    const both = [f.call(USERS), f.call(USERS)];
    f.error([likely(both[i].id)]);
    expect(f.states().offline).toBe('error');
  });

  it('without one the rule goes after 0.5 s, and the 3 s are still 3 s', async () => {
    f.start([USERS], ['offline']);
    f.call(USERS);
    await tick(RESEND_MS - 1);
    expect(f.rule).toBeDefined();
    await tick(1);
    expect(f.rule).toBeUndefined();
    expect(f.call(USERS).state).toBe('completed');
    await tick(WATCH_MS - RESEND_MS - 1);
    expect(f.states().offline).toBe('testing');
    await tick(1);
    expect(f.states().offline).toBe('ok');
  });

  it.each(['stop', 'sessionEnded', 'dispose'] as const)('%s in that half second', async (end) => {
    f.start([USERS, ITEMS], ['offline', 'unauthorized']);
    f.call(USERS);
    await tick(100);
    f.runner[end]();
    expect(f.rule).toBeUndefined();
    expect(f.call(USERS).state).toBe('completed');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('timeout', () => {
  it('ends when the app gives up', async () => {
    f.start([USERS], ['timeout']);
    const e = f.call(USERS);
    await tick(8000);
    expect(f.states().timeout).toBe('testing');
    f.end(e, { state: 'error', error: 'Connection aborted' }); // what the proxy says when the app closes the connection
    await tick(WATCH_MS);
    expect(f.runner.run()!.endpoints[0].cases.timeout).toEqual({ state: 'ok', exchangeId: e.id });
    expect(f.released).toEqual([]);
  });

  it('or with the 504 after 35 s, for an app without a time limit', async () => {
    f.start([USERS], ['timeout']);
    expect(f.rule!.action).toMatchObject({ kind: 'mock', status: 504, delayMs: 35_000 });
    const e = f.call(USERS);
    await tick(35_000);
    f.end(e, { state: 'mocked', status: 504 });
    f.error([likely(e.id)]);
    expect(f.states().timeout).toBe('error');
  });

  it('or when an error says so: `Future.timeout` leaves the request open', async () => {
    f.start([USERS], ['timeout', 'offline']);
    const e = f.call(USERS);
    await tick(5000);
    const err = f.error([likely(e.id)]);
    expect(f.runner.run()!.endpoints[0].cases.timeout).toEqual({ state: 'error', exchangeId: e.id, errorId: err.id });
    await tick(WATCH_MS);
    expect(f.rule!.action.kind).toBe('fault'); // the next test doesn't wait for the 504
    f.end(e, { state: 'mocked', status: 504 }); // it comes later and changes nothing
    expect(f.runner.run()!.endpoints[0].cases.timeout).toMatchObject({ state: 'error', errorId: err.id });
    expect(f.states().offline).toBe('testing');
  });

  it('a check that ends meanwhile lets the waiting request go', async () => {
    f.start([USERS], ['timeout']);
    const e = f.call(USERS);
    await tick(1000);
    f.runner.stop();
    expect(f.released).toEqual([e.id]);
    expect(f.states().timeout).toBe('waiting');
  });
});

describe('which app error counts', () => {
  const at = async (ms: number, make: (e: Exchange) => void) => {
    f.start([USERS], ['error-500']);
    const e = f.call(USERS);
    await tick(ms);
    make(e);
    await tick(WATCH_MS + LINK_WAIT_MS + 1000);
    return f.states()['error-500'];
  };

  it('linked to the request: at once', async () => {
    expect(await at(200, (e) => {
      const err = f.error([likely(e.id)]);
      expect(f.runner.run()!.endpoints[0].cases['error-500']).toEqual({ state: 'error', exchangeId: e.id, errorId: err.id });
      expect(f.runner.run()!.state).toBe('running'); // the 3 s still run out
    })).toBe('error');
  });
  it('linked as possible', async () => expect(await at(200, (e) => f.error([possible(e.id)]))).toBe('error'));
  it('no link, in the 3 s', async () => expect(await at(WATCH_MS - 1, () => f.error())).toBe('error'));
  it('no link, right at the end', async () => expect(await at(WATCH_MS, () => f.error([], { at: Date.now(), lastAt: Date.now() }))).toBe('ok')); // the window closed first: no link counts only in it
  it('no link, before the answer', async () => {
    f.error([], { at: Date.now() - 500, lastAt: Date.now() - 500 });
    expect(await at(10, () => {})).toBe('ok');
  });
  it('linked to another request', async () => expect(await at(200, () => f.error([likely('other')]))).toBe('ok'));
  it('likely another, possibly this one', async () => expect(await at(200, (e) => f.error([likely('other'), possible(e.id)]))).toBe('ok'));
  it('likely this one, possibly another', async () => expect(await at(200, (e) => f.error([likely(e.id), possible('other')]))).toBe('error'));

  it('without a link yet: waits for the linker before it counts', async () => {
    f.start([USERS], ['error-500']);
    f.call(USERS);
    await tick(2900);
    const err = f.error();
    await tick(200);
    expect(f.states()['error-500']).toBe('testing');
    err.links = [likely('other')];
    f.runner.onAppErrors();
    await tick(LINK_WAIT_MS);
    expect(f.states()['error-500']).toBe('ok');
  });

  it('linked late, after the 3 s', async () => {
    f.start([USERS], ['error-500']);
    const e = f.call(USERS);
    await tick(2900);
    const err = f.error();
    await tick(2000);
    err.links = [likely(e.id)];
    f.runner.onAppErrors();
    expect(f.states()['error-500']).toBe('error');
  });

  it('the same error after the next bad answer (its links name the first one)', async () => {
    f.start([USERS], ['error-500', 'offline']);
    const e = f.call(USERS);
    const err = f.error([likely(e.id)]);
    await tick(WATCH_MS + 5000);
    f.call(USERS);
    await tick(100);
    Object.assign(err, { count: 2, lastAt: Date.now() });
    f.runner.onAppErrors();
    await tick(WATCH_MS + LINK_WAIT_MS);
    expect(f.states()).toEqual({ 'error-500': 'error', offline: 'error' });
  });

  it('an old error of another request that comes back does not count', async () => {
    const err = f.error([likely('other')]);
    await tick(5000);
    expect(await at(100, () => Object.assign(err, { count: 2, lastAt: Date.now() }))).toBe('ok');
  });
});

describe('a rule of the user answers the endpoint (REVIEW-18 #1): the proxy lets `mutate` give way', () => {
  const byUser = { matchedRuleId: 'mine', simulated: undefined } as const;
  /** The app's request goes to the user's rule; ours stays unused. */
  const callUser = (over: Partial<Exchange> = {}) => {
    const ours = f.rule;
    f.rule = undefined;
    const e = f.call(USERS, { state: 'pending' });
    f.rule = ours;
    return f.end(e, { state: 'completed', status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"mapped":2}', encoding: 'utf8' }, ...byUser, ...over });
  };

  it('the case is made from the recorded answer, for the next call; the other one at once', async () => {
    f.start([USERS], ['empty', 'null-fields']);
    expect(f.rule!.action.kind).toBe('mutate');
    callUser();
    expect(f.rule!.action).toMatchObject({ kind: 'mock', status: 200, body: '{}' });
    expect(f.states()).toEqual({ empty: 'testing', 'null-fields': 'waiting' });
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.rule!.action).toMatchObject({ kind: 'mock', body: '{"mapped":null}' });
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.runner.run()!.state).toBe('done');
    expect(f.states()).toEqual({ empty: 'ok', 'null-fields': 'ok' });
  });

  it('a rule that blocks: from the answer before it', () => {
    f.start([USERS], ['null-fields']);
    callUser({ state: 'blocked', status: 403, responseBody: undefined });
    expect(f.rule!.action).toMatchObject({ kind: 'mock', body: '{"id":null}' });
  });

  it('nothing recorded any more: not applicable, and the check goes on', () => {
    f.start([USERS], ['empty', 'null-fields', 'unauthorized']);
    f.list = [];
    callUser({ state: 'blocked', status: 403, responseBody: undefined });
    expect(f.states()).toEqual({ empty: 'not-applicable', 'null-fields': 'not-applicable', unauthorized: 'testing' });
    expect(f.rule!.action).toMatchObject({ kind: 'mock', status: 401 });
  });

  it('with restart: restarted again for the new rule, not "not called"', async () => {
    withRestart();
    f.start([USERS], ['empty'], true);
    callUser(); // at start, before the restart is reported as finished
    expect(f.rule).toBeUndefined();
    f.restarted!();
    await tick(1);
    expect(f.restarts).toBe(2);
    expect(f.rule!.action.kind).toBe('mock');
    f.restarted!();
    await tick(1);
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.states().empty).toBe('ok');
  });

  it('another endpoint, or a request from before the test, changes nothing', () => {
    const old = f.call(USERS, { state: 'pending' });
    vi.advanceTimersByTime(10);
    f.start([USERS], ['empty']);
    f.end(old, { state: 'completed', status: 200, ...byUser });
    f.call(ITEMS, byUser);
    expect(f.rule!.action.kind).toBe('mutate');
  });
});

describe('without restart', () => {
  it('waits as long as it takes; the turn goes to an endpoint the app does call', async () => {
    f.start([USERS, ITEMS, ME], ['error-500', 'offline']);
    await tick(CALL_WAIT_MS * 5);
    expect(matches(f.rule!.match, 'GET', USERS)).toBe(true); // nobody called anything
    f.call(ITEMS); // passes, and shows where the user is
    expect(matches(f.rule!.match, 'GET', ITEMS)).toBe(true);
    expect([f.states(0)['error-500'], f.states(1)['error-500']]).toEqual(['waiting', 'testing']);
    f.call(ITEMS);
    await tick(WATCH_MS);
    expect(f.rule!.name).toContain('offline');
    expect(matches(f.rule!.match, 'GET', ITEMS)).toBe(true); // its other test follows
    f.call(ITEMS);
    await tick(WATCH_MS);
    expect(matches(f.rule!.match, 'GET', USERS)).toBe(true); // and it comes back
    expect(f.states(1)).toEqual({ 'error-500': 'ok', offline: 'ok' });
  });

  it('does not switch before 20 s: list and detail in turns must not keep the rule running after them', async () => {
    f.start([USERS, ITEMS], ['error-500']);
    f.call(ITEMS);
    await tick(CALL_WAIT_MS - 1);
    expect(matches(f.rule!.match, 'GET', USERS)).toBe(true);
    await tick(1);
    expect(matches(f.rule!.match, 'GET', ITEMS)).toBe(true); // called since
  });
});

describe('with restart', () => {
  beforeEach(() => withRestart());

  it('the rule is there before the app starts; one restart per test', async () => {
    f.start([USERS], ['error-500', 'offline'], true);
    expect(f.restarts).toBe(1);
    expect(f.rule).toBeDefined();
    const e = f.call(USERS); // at start, before the restart is reported as finished
    f.restarted!();
    await tick(WATCH_MS);
    expect(f.runner.run()!.endpoints[0].cases['error-500']).toEqual({ state: 'ok', exchangeId: e.id });
    expect(f.restarts).toBe(2);
    f.restarted!();
    await tick(10);
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.runner.run()).toMatchObject({ state: 'done', restart: true });
    expect(f.restarts).toBe(2);
  });

  it('20 s after the restart without a call: not called, and no restarts for its other tests', async () => {
    f.start([USERS, ITEMS], ['error-500', 'offline'], true);
    await tick(30_000); // a slow restart doesn't count
    f.restarted!();
    await tick(CALL_WAIT_MS - 1);
    expect(f.states()['error-500']).toBe('testing');
    await tick(1);
    expect(f.states()).toEqual({ 'error-500': 'not-called', offline: 'not-called' });
    expect(f.restarts).toBe(2);
    f.restarted!();
    await tick(1);
    f.call(ITEMS);
    await tick(WATCH_MS);
    f.restarted!();
    await tick(CALL_WAIT_MS);
    expect(f.states(1)).toEqual({ 'error-500': 'ok', offline: 'not-called' }); // called before: only this one
    expect(f.runner.run()!.state).toBe('done');
  });

  it('a call the old app still made is not the test', async () => {
    f.runId = 'run-a';
    f.call(ME);
    f.start([USERS], ['error-500'], true);
    const first = f.rule!.id;
    f.call(USERS);
    expect(f.rule!.id).not.toBe(first); // at once: the new app isn't up yet
    expect(f.restarts).toBe(1);
    f.runId = 'run-b';
    f.restarted!();
    await tick(1);
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
    expect(f.restarts).toBe(1);
  });

  it('known only later (the trace came after the request): another restart', async () => {
    f.runId = 'run-a';
    f.call(ME);
    f.runId = undefined;
    f.start([USERS], ['error-500'], true);
    const e = f.call(USERS);
    f.restarted!();
    await tick(100);
    f.end(e, { state: 'mocked', status: 500, run: 'run-a' });
    expect(f.restarts).toBe(2);
    expect(f.runner.run()!.endpoints[0].cases['error-500']).toEqual({ state: 'testing' });
  });

  it('never two restarts at once', async () => {
    f.start([USERS], ['error-500', 'offline'], true);
    f.call(USERS);
    await tick(WATCH_MS); // over, and the first restart still isn't reported as finished
    expect(f.states()).toEqual({ 'error-500': 'ok', offline: 'testing' });
    expect(f.restarts).toBe(1);
    expect(f.rule).toBeUndefined(); // the app that is still starting must not get the next one
    f.restarted!();
    await tick(1);
    expect(f.restarts).toBe(2);
    expect(f.rule).toBeDefined();
    f.runner.stop();
    f.start([ITEMS], ['offline'], true); // stopped in the middle of a restart: the new check waits for it too
    expect(f.restarts).toBe(2);
    f.restarted!();
    await tick(1);
    expect(f.restarts).toBe(3);
  });

  it('a restart that fails ends the check', async () => {
    f.start([USERS], ['error-500'], true);
    f.restartFailed!(new Error('no device'));
    await tick(0);
    expect(f.rule).toBeUndefined();
    expect(f.runner.run()!.state).toBe('stopped');
    expect(f.logs.join()).toContain('could not be restarted: no device');
  });

  it('one that never finishes too, and the next check may try again', async () => {
    f.start([USERS], ['error-500'], true);
    await tick(RESTART_LIMIT_MS);
    expect(f.runner.run()!.state).toBe('stopped');
    expect(f.rule).toBeUndefined();
    f.start([USERS], ['error-500'], true);
    expect(f.restarts).toBe(2);
  });

  it('one that fails after the check ended, or for an older check, changes nothing', async () => {
    f.start([USERS], ['error-500'], true);
    const fail = f.restartFailed!;
    f.runner.stop();
    f.start([USERS], ['offline'], true);
    fail(new Error('late'));
    await tick(1);
    expect(f.runner.run()!.state).toBe('running');
    expect(f.restarts).toBe(2);
  });
});

// CONTRACTS §27.2. A phone and a simulator run the same app side by side; the check is for the phone's.
describe('for one app', () => {
  const MINE = 'android:1';
  const OTHER = 'ios:2';

  it('the run says so, the proxy is told, and its requests alone are tests', async () => {
    f.start([USERS], ['error-500'], false, MINE);
    expect(f.runner.run()).toMatchObject({ app: MINE });
    expect(f.runner.run()).not.toHaveProperty('by');
    expect(f.ruleApp).toBe(MINE);
    const other = f.call(USERS, { app: OTHER });
    expect(other.matchedRuleId).toBeUndefined();
    expect(f.rule).toBeDefined(); // still waiting
    const e = f.call(USERS, { app: MINE });
    await tick(WATCH_MS);
    expect(f.runner.run()).toMatchObject({ state: 'done', endpoints: [{ cases: { 'error-500': { state: 'ok', exchangeId: e.id } } }] });
  });

  it('without an app nothing changes: whoever calls', async () => {
    f.start([USERS], ['error-500']);
    expect(f.runner.run()).not.toHaveProperty('app');
    expect(f.ruleApp).toBeUndefined();
    f.call(USERS, { app: OTHER });
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
  });

  it('one that turns out to be the other app\'s is no test: it is tried again, and no try is used up', async () => {
    f.start([USERS], ['error-500'], false, MINE);
    for (let i = 0; i <= MAX_ATTEMPTS; i++) {
      const id = f.rule!.id;
      const e = f.call(USERS); // nobody knows yet
      await tick(100);
      f.end(e, { state: 'mocked', status: 500, app: OTHER }); // its first trace is in
      expect(f.rule!.id).not.toBe(id);
      expect(f.runner.run()!.endpoints[0].cases['error-500']).toEqual({ state: 'testing' });
    }
    f.error([likely('e4')], { app: OTHER });
    f.call(USERS, { app: MINE });
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
  });

  it('also when the trace comes after the test had its result', async () => {
    f.start([USERS], ['error-500', 'offline'], false, MINE);
    const e = f.call(USERS);
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
    f.end(e, { state: 'mocked', status: 500, app: OTHER });
    expect(f.states()['error-500']).toBe('waiting');
    f.call(USERS, { app: MINE, state: 'blocked' });
    await tick(RESEND_MS + WATCH_MS);
    expect(f.states()).toEqual({ 'error-500': 'testing', offline: 'ok' });
    const again = f.call(USERS, { app: MINE });
    await tick(WATCH_MS);
    expect(f.runner.run()).toMatchObject({ state: 'done', endpoints: [{ cases: { 'error-500': { state: 'ok', exchangeId: again.id } } }] });
  });

  it('the other app calling all the time does not keep the check busy for ever', async () => {
    f.start([USERS], ['error-500'], false, MINE);
    for (let i = 0; i < MAX_FOREIGN + MAX_ATTEMPTS + 5 && f.runner.run()!.state === 'running'; i++) {
      const e = f.call(USERS);
      await tick(10);
      f.end(e, { state: 'mocked', status: 500, app: OTHER });
    }
    expect(f.runner.run()!.state).toBe('done');
  });

  it('a held answer of the other app is let go at once', async () => {
    f.start([USERS], ['timeout'], false, MINE);
    const e = f.call(USERS);
    f.end(e, { state: 'pending', durationMs: undefined, app: OTHER });
    expect(f.released).toEqual([e.id]);
    expect(f.rule).toBeDefined();
    f.runner.stop();
    expect(f.released).toEqual([e.id]);
  });

  it('an error of the other app is not its error; one of nobody is', async () => {
    const result = async (app: string | undefined) => {
      f.start([USERS], ['error-500'], false, MINE);
      f.call(USERS, { app: MINE });
      await tick(200);
      f.error([], app ? { app } : {});
      await tick(WATCH_MS);
      return f.states()['error-500'];
    };
    expect(await result(OTHER)).toBe('ok');
    expect(await result(MINE)).toBe('error');
    expect(await result(undefined)).toBe('error');
  });

  it('only a stop of this app stops the clock', async () => {
    const asked: (string | undefined)[] = [];
    f = new Fake({ appStopped: (app) => (asked.push(app), app !== MINE) });
    f.call(USERS);
    f.start([USERS], ['error-500'], false, MINE);
    f.debugger(true);
    f.call(USERS, { app: MINE });
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
    expect(new Set(asked)).toEqual(new Set([MINE]));
  });

  it('only this app is restarted, and a run of the other one is not "the app before the restart"', async () => {
    withRestart();
    f.runId = 'run-mine';
    f.call(ME, { app: MINE });
    f.runId = 'run-other';
    f.call(ME, { app: OTHER });
    f.start([USERS], ['error-500'], true, MINE);
    expect(f.restartedApps).toEqual([MINE]);
    f.runId = 'run-mine'; // from before: not the test
    const id = f.rule!.id;
    f.call(USERS, { app: MINE });
    expect(f.rule!.id).not.toBe(id);
    f.runId = 'run-new';
    f.restarted!();
    await tick(1);
    f.call(USERS, { app: MINE });
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
  });

  it('an endpoint only the other app calls is not in its traffic; one its process before this one called is', () => {
    f = new Fake({ processesOf: (app) => new Set([app, 'android:0']) });
    f.call(USERS, { app: OTHER });
    f.call(ITEMS, { app: 'android:0' });
    f.call(ME);
    expect(() => f.start([USERS], ['error-500'], false, MINE)).toThrow(/not in the recorded traffic of this app/);
    expect(f.sets).toEqual([]);
    f.start([ITEMS, ME], ['error-500'], false, MINE);
    expect(f.runner.run()!.state).toBe('running');
  });

  // The links of an error depend on its whole text, which an agent can have a hand in (REVIEW: it would read a guess off the clock).
  it.each<[FaultCase, number]>([['error-500', 100], ['error-500', 2800], ['error-500', 4000], ['offline', 100], ['timeout', 5000]])('started by an agent, %s, an error after %i ms: the next test begins at the same time whatever the error is linked to', async (c, after) => {
    const nextAt = async (links: (id: string) => ErrorLink[] | undefined) => {
      f.runner.dispose();
      f = new Fake();
      for (const u of [USERS, ITEMS]) f.call(u);
      await tick(1000);
      f.runner.start({ endpoints: f.keys(USERS), cases: [c, 'unauthorized'], restart: false, by: 'agent' });
      const e = f.call(USERS);
      const t = Date.now();
      let resent: Exchange | undefined;
      let ended = false;
      while (f.states().unauthorized === 'waiting') {
        const ms = Date.now() - t;
        if (ms === after) {
          const l = links(e.id);
          if (l) f.error(l);
        }
        if (c === 'offline' && ms === 200) resent = f.call(USERS);
        if (c === 'timeout' && ms === 35_000 && !ended) ended = !!f.end(e, { state: 'mocked', status: 504 });
        await tick(50);
      }
      return [Date.now() - t, f.states()[c], !!resent];
    };
    const times = [];
    for (const l of [() => undefined, () => [], (id: string) => [likely(id)], (id: string) => [possible(id)], () => [likely('e1')]]) times.push(await nextAt(l));
    expect(new Set(times.map(([ms]) => ms)).size).toBe(1);
    expect(times[0][0]).toBeGreaterThanOrEqual((c === 'timeout' ? 35_000 : 0) + WATCH_MS + LINK_WAIT_MS);
    expect(times[2][1]).toBe('error');
    expect([times[0][1], times[4][1]]).toEqual(['ok', 'ok']);
  });

  it('started by an agent: the debugger stops the app, and the time after Continue is the same too', async () => {
    const took = [];
    for (const links of [undefined, [], [likely('e3')]]) {
      f.runner.dispose();
      f = new Fake();
      for (const u of [USERS, ITEMS]) f.call(u);
      await tick(1000);
      f.runner.start({ endpoints: f.keys(USERS), cases: ['error-500'], restart: false, by: 'agent' });
      expect(f.call(USERS).id).toBe('e3');
      await tick(2900);
      f.debugger(true);
      await tick(10_000);
      f.debugger(false);
      const t = Date.now();
      await tick(50);
      if (links) f.error(links);
      while (f.runner.run()!.state === 'running') await tick(50);
      took.push([Date.now() - t, f.states()['error-500']]);
    }
    expect(took).toEqual([[AFTER_STOP_MS + LINK_WAIT_MS, 'ok'], [AFTER_STOP_MS + LINK_WAIT_MS, 'error'], [AFTER_STOP_MS + LINK_WAIT_MS, 'error']]);
  });

  it('started by an agent: an error without a link that comes again and again does not hold the check up', async () => {
    f.runner.start({ endpoints: f.keys(USERS), cases: ['error-500'], restart: false, by: 'agent' });
    f.call(USERS);
    const e = f.error([]);
    for (let ms = 0; ms < WATCH_MS + LINK_WAIT_MS; ms += 100) {
      expect(f.runner.run()!.state).toBe('running');
      await tick(100);
      e.lastAt = Date.now() - 50;
      f.runner.onAppErrors();
    }
    expect([f.runner.run()!.state, f.states()['error-500']]).toEqual(['done', 'error']);
  });

  it('started by an agent: the run says it', () => {
    f.runner.start({ endpoints: f.keys(USERS), cases: ['error-500'], restart: false, by: 'agent' });
    expect(f.runner.run()).toMatchObject({ by: 'agent' });
    f.runner.stop();
    f.start([USERS], ['error-500']);
    expect(f.runner.run()).not.toHaveProperty('by');
  });
});

describe('however it ends, nothing is left', () => {
  /** How far the check has come when it ends. */
  const moments: Record<string, () => Promise<void>> = {
    'waiting for the call': async () => {},
    'long without a call': async () => void (await tick(CALL_WAIT_MS * 3)),
    'the answer on its way': async () => void f.call(USERS, { state: 'pending' }),
    'watching the app': async () => {
      f.call(USERS);
      await tick(1000);
    },
    'an error waits for its links': async () => {
      f.call(USERS);
      await tick(2900);
      f.error();
      await tick(500);
    },
    'the second test': async () => {
      f.call(USERS);
      await tick(WATCH_MS);
    },
    'after a request of the editor': async () => void f.call(USERS, { initiator: 'agent' }),
  };
  const ends: Record<string, () => void> = {
    stop: () => f.runner.stop(),
    'session end': () => f.runner.sessionEnded(),
    dispose: () => f.runner.dispose(),
    'all of them, twice': () => {
      for (let i = 0; i < 2; i++) {
        f.runner.sessionEnded();
        f.runner.stop();
        f.runner.dispose();
      }
    },
  };

  async function expectNothingLeft(state: 'stopped' | 'done' = 'stopped'): Promise<void> {
    expect(f.rule).toBeUndefined();
    expect(f.sets.at(-1)).toBeUndefined();
    expect(f.sets.length).toBeGreaterThan(0);
    expect(f.runner.run()!.state).toBe(state);
    expect(vi.getTimerCount()).toBe(0);
    const sets = f.sets.length;
    for (const e of f.list.filter((x) => x.state === 'pending')) f.end(e, { state: 'aborted' });
    for (const u of [USERS, ITEMS, ME]) expect(f.call(u).matchedRuleId).toBeUndefined();
    f.error();
    f.restarted?.();
    await tick(10 * 60_000);
    expect(f.rule).toBeUndefined();
    expect(f.sets.slice(sets).filter(Boolean)).toEqual([]);
    expect(Object.values(f.runner.run()!.endpoints).flatMap((e) => Object.values(e.cases)).map((r) => r.state)).not.toContain('testing');
  }

  for (const [when, reach] of Object.entries(moments)) {
    for (const [how, end] of Object.entries(ends)) {
      it(`${how} — ${when}`, async () => {
        f.start([USERS, ITEMS], ['error-500', 'offline']);
        await reach();
        end();
        await expectNothingLeft();
      });
    }
  }

  for (const [how, end] of Object.entries(ends)) {
    it(`${how} — in the middle of a restart, and right after it`, async () => {
      for (const done of [false, true]) {
        withRestart();
        f.start([USERS], ['error-500'], true);
        if (done) {
          f.restarted!();
          await tick(1);
        }
        end();
        await expectNothingLeft();
      }
    });
  }

  it('done', async () => {
    f.start([USERS], ['error-500']);
    f.call(USERS);
    await tick(WATCH_MS);
    await expectNothingLeft('done');
  });

  // Every dep, throwing from any of its calls on, at any point of a run.
  type Dep = keyof FaultRunnerDeps;
  const throwing: Dep[] = ['exchanges', 'setCheckRule', 'restartApp', 'errors', 'now', 'setTimeout', 'clearTimeout', 'log', 'release', 'appStopped'];
  for (const dep of throwing) {
    it(`${dep} throws`, async () => {
      for (const restart of [false, true]) {
        for (let from = 0; from < 14; from++) {
          let calls = -1; // counted from the start of the check
          let broken = false;
          const boom = () => {
            if (calls >= 0 && calls++ === from) broken = true;
            if (broken) throw new Error('boom');
          };
          const real: Record<Dep, (...a: never[]) => unknown> = {
            exchanges: () => f.list,
            setCheckRule: (r: Rule | undefined) => {
              f.sets.push(r?.id);
              f.rule = r;
            },
            restartApp: () => Promise.resolve(),
            errors: () => f.errs,
            now: () => Date.now(),
            setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
            clearTimeout: (t: never) => clearTimeout(t),
            log: () => undefined,
            release: () => undefined,
            appStopped: () => f.stopped,
            processesOf: (app: never) => new Set<string>([app]),
          };
          const wrapped = {
            ...real,
            [dep]: (...a: never[]) => {
              // a rule is set or taken away, and only then the call fails; removing it works from the second try on
              if (dep === 'setCheckRule') {
                real[dep](...a);
                if (a[0] === undefined) return;
              }
              boom();
              if (dep !== 'setCheckRule') return real[dep](...a);
            },
          } as unknown as FaultRunnerDeps;
          withRestart(wrapped);
          const keys = f.keys(USERS, ITEMS);
          calls = 0;
          try {
            f.runner.start({ endpoints: keys, cases: [...FAULT_CASES], restart });
          } catch (e) {
            expect((e as Error).message).toMatch(/^The resilience check could not start\. [A-Z][^\n]*\.$/);
            expect(f.rule).toBeUndefined();
          }
          for (let i = 0; i < 40 && f.runner.run()?.state === 'running'; i++) {
            await tick(1);
            const e = f.call(USERS);
            f.call(ITEMS);
            if (i % 3 === 0) f.error(i % 2 ? [likely(e.id)] : []);
            if (e.state === 'pending') f.end(e, { state: 'error' });
            if (i % 4 === 1) {
              f.debugger(true);
              await tick(100);
              f.debugger(false);
            }
            await tick(i % 5 ? WATCH_MS + 10 : CALL_WAIT_MS + 10);
          }
          if (f.runner.run()?.state === 'running') f.runner.stop();
          expect(f.rule, `${dep} from call ${from}, restart ${restart}`).toBeUndefined();
          const sets = f.sets.length;
          await tick(10 * 60_000);
          expect(f.sets.slice(sets).filter(Boolean)).toEqual([]);
          f.runner.dispose();
          vi.clearAllTimers(); // a clearTimeout that throws leaves its timer; it does nothing (checked above)
        }
      }
    });
  }

  it('a host that fails to remove the rule is asked again', async () => {
    let fail = 2;
    withRestart({
      setCheckRule: (r) => {
        if (!r && fail-- > 0) throw new Error('busy');
        f.sets.push(r?.id);
        f.rule = r;
      },
    });
    f.start([USERS], ['error-500']);
    f.runner.stop();
    expect(f.rule).toBeUndefined();
    fail = 3; // the whole first attempt
    f.start([USERS], ['error-500']);
    f.runner.stop();
    expect(f.rule).toBeDefined();
    f.runner.sessionEnded();
    expect(f.rule).toBeUndefined();
  });

  it('a host that stops the check from inside the call that sets the rule', () => {
    withRestart({
      setCheckRule: (r) => {
        if (r) f.runner.stop(); // … which removes it, and only then it is set
        f.sets.push(r?.id);
        f.rule = r;
      },
    });
    for (const restart of [false, true]) {
      f.start([USERS], ['error-500'], restart);
      expect(f.rule).toBeUndefined();
      expect(f.runner.run()!.state).toBe('stopped');
      expect(f.restarts).toBe(0);
    }
  });

  it('listeners that throw or stop the check', async () => {
    f.runner.onDidChange(() => {
      throw new Error('panel gone');
    });
    f.start([USERS], ['error-500', 'offline']);
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.states()['error-500']).toBe('ok');
    const sub = f.runner.onDidChange(() => f.runner.stop());
    f.call(USERS);
    await expectNothingLeft();
    sub.dispose();
  });

  it('any order of events: a rule is only there while a test waits for its call', async () => {
    let seed = 99;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let round = 0; round < 60; round++) {
      withRestart();
      const restart = rnd(2) === 0;
      f.start([USERS, ITEMS, ME].slice(0, 1 + rnd(3)), FAULT_CASES.filter(() => rnd(2) === 0).concat('offline'), restart);
      const open: Exchange[] = [];
      for (let i = 0; i < 80 && f.runner.run()!.state === 'running'; i++) {
        const waiting = Object.values(f.runner.run()!.endpoints).flatMap((e) => Object.values(e.cases)).filter((r) => r.state === 'testing');
        expect(waiting.length).toBeLessThanOrEqual(1);
        if (f.rule) {
          const offline = f.rule.action.kind === 'fault';
          expect(waiting).toHaveLength(1);
          // it waits for its call; only `offline` stays, for its half second
          if (waiting[0].exchangeId || waiting[0].errorId) expect(offline && Date.now() - f.list.find((e) => e.matchedRuleId === f.rule!.id)!.startedAt < RESEND_MS).toBe(true);
          expect(isCheckRuleId(f.rule.id) && f.rule.times === (offline ? 2 : 1)).toBe(true);
          expect([USERS, ITEMS, ME].filter((u) => matches(f.rule!.match, 'GET', u))).toHaveLength(1);
        }
        const url = [USERS, ITEMS, ME][rnd(3)];
        const what = rnd(12);
        if (what < 5) {
          const e = f.call(url, [{}, {}, { state: 'error' as const, status: undefined }, { initiator: 'editor' as const }, { state: 'pending' as const }][what]);
          if (e.state === 'pending') open.push(e);
        } else if (what === 5 && open.length) f.end(open.pop()!, { state: (['error', 'mocked', 'completed'] as const)[rnd(3)] });
        else if (what === 6) f.error([[], [likely(f.list.at(-1)!.id)], [possible('x')]][rnd(3)]);
        else if (what === 7) f.restarted?.();
        else if (what === 8 && rnd(12) === 0) f.runner.stop();
        else await tick([10, 500, 3000, 20_000, 60_000][rnd(5)]);
      }
      f.runner.sessionEnded();
      expect(f.rule).toBeUndefined();
      const sets = f.sets.length;
      for (const e of open) f.end(e, { state: 'aborted' });
      await tick(10 * 60_000);
      expect(f.sets.slice(sets).filter(Boolean)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe('why it stopped by itself', () => {
  const PATH = '/Users/someone/app/lib/main.dart:3:7';
  const boom = () => {
    throw new Error(`boom ${PATH}`);
  };
  /** Ended, with this sentence, in the report too; what the dep said is only in the log. */
  const expectProblem = (text: string, detail = true) => {
    const run = f.runner.run()!;
    expect(run).toMatchObject({ state: 'stopped', problem: text });
    expect(text).toMatch(/^[A-Z][^\n/\\]*\.$/);
    expect(report(run)).toContain(`Stopped before the end. ${text}\n`);
    expect(JSON.stringify(run) + report(run)).not.toContain('someone');
    if (detail) expect(f.logs.join('\n')).toContain(PATH);
  };

  it('the restart failed', async () => {
    withRestart();
    f.start([USERS], ['offline'], true);
    f.restartFailed!(new Error(PATH));
    await tick(0);
    expectProblem(PROBLEMS.restart);
  });

  it('a later restart throws at once', async () => {
    let n = 0;
    withRestart({ restartApp: () => (n++ ? boom() : Promise.resolve()) });
    f.start([USERS], ['error-500', 'offline'], true);
    await tick(1);
    f.call(USERS);
    await tick(WATCH_MS);
    expectProblem(PROBLEMS.restart);
  });

  it('the restart took too long', async () => {
    withRestart();
    f.start([USERS], ['offline'], true);
    await tick(RESTART_LIMIT_MS);
    expectProblem('The app did not start again within 90 seconds.', false);
  });

  it('the second rule could not be set', async () => {
    let n = 0;
    withRestart({
      setCheckRule: (r) => {
        if (r && n++) boom();
        f.rule = r;
      },
    });
    f.start([USERS], ['error-500', 'offline']);
    f.call(USERS);
    await tick(WATCH_MS);
    expectProblem(PROBLEMS.set);
  });

  it('the rule could not be removed at once: no further test; and one that stays is said as long as it does', async () => {
    let fail = 0;
    withRestart({
      setCheckRule: (r) => {
        if (!r && fail-- > 0) boom();
        f.rule = r;
      },
    });
    f.start([USERS], ['error-500', 'offline']);
    fail = 3; // gone with the next attempt
    f.call(USERS);
    expect(f.rule).toBeUndefined();
    expectProblem(PROBLEMS.remove);

    f.start([USERS], ['error-500', 'offline']);
    fail = 6;
    f.call(USERS);
    expect(f.rule).toBeDefined();
    expectProblem(PROBLEMS.left);
    f.runner.stop(); // Stop, or whatever else the host calls next
    expect(f.rule).toBeUndefined();
    expectProblem(PROBLEMS.remove);
  });

  it('the traffic or the errors could not be read', async () => {
    let broken = false;
    withRestart({ exchanges: () => (broken ? boom() : f.list), errors: () => (broken ? boom() : f.errs) });
    f.start([USERS], ['error-500', 'offline'], true);
    f.restarted!();
    await tick(1);
    f.call(USERS);
    broken = true;
    await tick(WATCH_MS);
    expectProblem(PROBLEMS.errors);
    broken = false;
    let reads = 0;
    withRestart({ exchanges: () => (reads++ > 2 ? boom() : f.list) }); // choosing, starting, the first restart
    f.start([USERS], ['error-500', 'offline'], true);
    f.restarted!();
    await tick(1);
    f.call(USERS);
    await tick(WATCH_MS);
    expectProblem(PROBLEMS.traffic);
  });

  it('anything else, and the end of the session', async () => {
    let broken = false;
    withRestart({ now: () => (broken ? boom() : Date.now()) });
    f.start([USERS], ['error-500']);
    broken = true;
    f.call(USERS);
    expectProblem(PROBLEMS.other);
    broken = false;
    f.start([USERS], ['error-500']);
    f.runner.sessionEnded();
    expectProblem(PROBLEMS.session, false);
  });

  it('nothing to say: stopped by the user, done, or a new check after one that failed', async () => {
    withRestart();
    f.start([USERS], ['offline'], true);
    f.restartFailed!(new Error('x'));
    await tick(0);
    f.start([USERS], ['error-500']);
    expect(f.runner.run()).not.toHaveProperty('problem');
    f.runner.stop();
    f.runner.sessionEnded(); // over already
    expect(f.runner.run()).toMatchObject({ state: 'stopped' });
    expect(f.runner.run()).not.toHaveProperty('problem');
    expect(report(f.runner.run()!)).toContain('Stopped before the end.\n');
    f.start([USERS], ['error-500']);
    f.call(USERS);
    await tick(WATCH_MS);
    expect(f.runner.run()).toMatchObject({ state: 'done' });
    expect(f.runner.run()).not.toHaveProperty('problem');
  });

  it('a check that could not start says it in the error, and leaves the last run as it was', () => {
    withRestart({ setCheckRule: (r) => (r ? boom() : undefined) });
    expect(() => f.start([USERS], ['error-500'])).toThrow(`The resilience check could not start. ${PROBLEMS.set}`);
    expect(f.runner.run()).toBeUndefined();
  });
});

describe('what the panel gets', () => {
  it('copies, and a message for every change', async () => {
    let n = 0;
    const sub = f.runner.onDidChange(() => n++);
    f.start([USERS], ['error-500']);
    expect(n).toBeGreaterThan(0);
    const r = f.runner.run()!;
    r.state = 'done';
    r.endpoints[0].cases['error-500']!.state = 'ok';
    expect(f.runner.run()).toMatchObject({ state: 'running', endpoints: [{ cases: { 'error-500': { state: 'testing' } } }] });
    sub.dispose();
    n = 0;
    f.call(USERS);
    expect(n).toBe(0);
  });

  it('candidates never throw', () => {
    f = new Fake({ exchanges: () => { throw new Error('gone'); } });
    expect(f.runner.candidates()).toEqual([]);
    expect(() => f.runner.start({ endpoints: ['x'], cases: ['offline'], restart: false })).toThrow('The resilience check could not start. The recorded traffic could not be read.');
  });
});
