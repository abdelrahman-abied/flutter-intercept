// CONTRACTS §26.9: the resilience check as both hosts run it. What matters: every way it can end takes the rule away, and the
// rule is never where the user's rules are. The course of a check: faults.runner.test.ts; real answers: faults.proxy.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { isCheckRuleId } from '../../src/faults';
import type { ControllerDeps } from '../../src/ui/controller';
import type { HostMsg } from '../../src/ui/protocol';
import { cleanUp, ex, of, problems, setup, text, thrown } from './v0180.fakes';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanUp();
  vi.useRealTimers();
});

const runOf = (got: HostMsg[]) => of(got, 'faultRun').at(-1)?.run;

/** An app under test that has called GET /v1/me once; `start()` runs the check on it. */
async function running(deps: Partial<ControllerDeps> = {}, on: () => boolean = () => true) {
  const saveRules = vi.fn();
  const s = setup({ saveRules, ...deps }, { errors: true, on });
  s.c.setSessions(1);
  s.errors.sessionStarted('s');
  s.host.push(ex('first', { url: 'https://api.example.com/v1/me', startedAt: Date.now(), responseBody: text('{"name":"Ann"}') }));
  await s.ask({ type: 'getFaultEndpoints' });
  const [msg] = of(s.got, 'faultEndpoints');
  expect(msg.endpoints).toMatchObject([{ method: 'GET', host: 'api.example.com', route: '/v1/me', count: 1 }]);
  const start = async (over: object = {}) => {
    await s.ask({ type: 'startFaultRun', endpoints: [msg.endpoints[0].key], cases: ['error-500', 'empty'], restart: false, ...over });
    return runOf(s.got);
  };
  /** The app calls the endpoint: the answer is the check's when its rule is there. */
  const call = (id: string) => {
    const rule = s.host.checkRule;
    s.host.push(ex(id, {
      url: 'https://api.example.com/v1/me', startedAt: Date.now(), durationMs: 5,
      ...(rule ? { matchedRuleId: rule.id, ...(rule.action.kind === 'mock' ? { state: 'mocked', status: rule.action.status } : { simulated: 'Mutated: $' }) } : {}),
    }));
  };
  return { ...s, start, call, saveRules, canRestart: msg.canRestart };
}

describe('the resilience check in the host (§26.9)', () => {
  it('sets one rule at a time on the proxy, never in the rules, and reports each answer', async () => {
    const mine: Rule = { id: 'mine', enabled: true, match: { url: '*/v1/me' }, action: { kind: 'block', mode: 'reset' } };
    const s = await running();
    await s.ask({ type: 'setRules', rules: [mine] });
    s.saveRules.mockClear();
    expect((await s.start())?.state).toBe('running');
    const first = s.host.checkRule;
    expect(isCheckRuleId(first!.id)).toBe(true);
    expect(s.host.rules).toEqual([mine]);
    await s.ask({ type: 'ready' });
    expect(JSON.stringify([of(s.got, 'snapshot').at(-1)!.rules, of(s.got, 'rules')])).not.toContain(first!.id);

    s.call('bad1');
    expect(s.host.checkRule).toBeUndefined(); // gone as soon as a request has it
    await vi.advanceTimersByTimeAsync(3000);
    expect(isCheckRuleId(s.host.checkRule!.id)).toBe(true);
    expect(s.host.checkRule!.id).not.toBe(first!.id);
    s.call('bad2');
    s.errors.console('s', thrown('Null check operator used on a null value'));
    await vi.advanceTimersByTimeAsync(4000);
    const run = runOf(s.got)!;
    expect(run.state).toBe('done');
    expect(run.endpoints[0].cases).toMatchObject({ 'error-500': { state: 'ok', exchangeId: 'bad1' }, empty: { state: 'error', exchangeId: 'bad2', errorId: s.errors.errors()[0].id } });
    // the panel knew the error before the result that names it
    const at = (type: HostMsg['type'], f: (m: never) => boolean) => s.got.findIndex((m) => m.type === type && f(m as never));
    expect(at('appErrors', (m: { errors: unknown[] }) => m.errors.length > 0)).toBeLessThan(at('faultRun', (m: { run?: { state: string } }) => m.run?.state === 'done'));
    expect(s.host.checkRule).toBeUndefined();
    expect(s.saveRules).not.toHaveBeenCalled();
    expect(s.host.rules).toEqual([mine]);
  });

  it('an app the debugger stops at the error: the panel says so, and the result waits for Continue', async () => {
    const s = await running();
    await s.start({ cases: ['empty'] });
    s.call('bad');
    await vi.advanceTimersByTimeAsync(30);
    s.errors.stopped('s', 'exception');
    await vi.advanceTimersByTimeAsync(300);
    expect(runOf(s.got)).toMatchObject({ state: 'running', appStopped: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runOf(s.got)!.endpoints[0].cases.empty).toEqual({ state: 'testing', exchangeId: 'bad' });
    s.errors.stopped('s', undefined);
    expect(runOf(s.got)!.appStopped).toBeUndefined();
    s.errors.console('s', thrown('Null check operator used on a null value'));
    await vi.advanceTimersByTimeAsync(7000);
    expect(runOf(s.got)).toMatchObject({ state: 'done', endpoints: [{ cases: { empty: { state: 'error', exchangeId: 'bad' } } }] });
  });

  // Two screens fail one after the other: the first stops the app, the bad answer comes meanwhile, and the error of the second is
  // there before the console has told of the first.
  it('a build error right after Continue is not dated back to the stop: it is the bad answer\'s', async () => {
    const s = await running();
    s.host.push(ex('old', { url: 'https://api.example.com/v1/me', startedAt: Date.now(), durationMs: 5, responseBody: text('{"name":null}') }));
    await vi.advanceTimersByTimeAsync(5000);
    await s.start({ cases: ['empty'] });
    s.errors.stopped('s', 'exception');
    await vi.advanceTimersByTimeAsync(20);
    const rule = s.host.checkRule!;
    s.host.push(ex('bad', { url: 'https://api.example.com/v1/me', startedAt: Date.now(), durationMs: 5, matchedRuleId: rule.id, simulated: 'Mutated: $', responseBody: text('{"name":null}') }));
    await vi.advanceTimersByTimeAsync(60_000);
    s.errors.stopped('s', undefined);
    await vi.advanceTimersByTimeAsync(10);
    s.errors.flutterError('s', {
      description: 'Exception caught by widgets library',
      properties: [{ type: 'ErrorSummary', description: "type 'Null' is not a subtype of type 'String'" }, { type: 'DiagnosticsStackTrace', name: 'stack', properties: [] }],
      renderedErrorText: "type 'Null' is not a subtype of type 'String'\n#0      new User.fromJson (package:app/user.dart:4:20)\n",
    });
    s.errors.console('s', thrown('Null check operator used on a null value', 9));
    await vi.advanceTimersByTimeAsync(9000);
    expect(runOf(s.got)).toMatchObject({ state: 'done', endpoints: [{ cases: { empty: { state: 'error', exchangeId: 'bad' } } }] });
  });

  it('a panel that attaches later sees the running check', async () => {
    const s = await running();
    await s.start();
    const late: HostMsg[] = [];
    const sink = (m: HostMsg) => void late.push(m);
    s.c.attach(sink);
    await s.c.handle({ type: 'ready' }, sink);
    expect(runOf(late)?.state).toBe('running');
  });

  it('its bad answers are not checked against the app\'s models', async () => {
    const check = vi.fn(async (e: Exchange) => ({ exchangeId: e.id, checked: false, via: 'none', violations: [] }));
    const s = await running({ contract: { check, onDidChangeModels: () => ({ dispose: () => undefined }) } as never, contractCheckEnabled: () => true });
    await s.start({ cases: ['empty'] });
    s.call('bad');
    s.host.push(ex('good', { responseBody: text('{"a":1}') }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(check.mock.calls.map(([e]) => e.id).sort()).toEqual(['first', 'good']);
  });
});

describe('it ends, and the rule is gone, when', () => {
  type S = Awaited<ReturnType<typeof running>>;
  const settings = { intercept: true, errors: true };
  beforeEach(() => void Object.assign(settings, { intercept: true, errors: true }));

  /** Starts a check, ends it with `end`, and makes sure nothing of it comes back. */
  async function ends(end: (s: S) => unknown, o: { problem?: RegExp } = {}) {
    const s = await running({ getEnabled: () => settings.intercept, setEnabled: async (v) => void (settings.intercept = v) }, () => settings.errors);
    await s.start();
    expect(s.host.checkRule).toBeDefined();
    await end(s);
    expect(s.host.checkRule).toBeUndefined();
    const run = runOf(s.got)!;
    expect(run.state).toBe('stopped');
    if (o.problem) expect(run.problem).toMatch(o.problem);
    else expect(run.problem).toBeUndefined();
    s.call('later');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.host.checkRule).toBeUndefined();
    return s;
  }

  it('the user stops it', () => ends((s) => s.ask({ type: 'stopFaultRun' })));
  it('the session ends', () => ends((s) => s.c.setSessions(0), { problem: /app was closed/ }));
  it('the proxy stops or starts again', () => ends((s) => s.host.emit('state', false)));
  it('"Clear traffic" is used: before the traffic goes', async () => {
    const s = await ends((x) => x.ask({ type: 'clear' }));
    expect(s.host.calls).toEqual([['clear', undefined]]);
  });
  it('interception is turned off in the panel', () => ends((s) => s.ask({ type: 'setInterceptEnabled', enabled: false })));
  it('interception is turned off elsewhere', () => ends((s) => {
    settings.intercept = false;
    s.c.broadcastStatus(); // what both hosts do when the setting changes
  }));
  it('app errors are turned off', () => ends((s) => {
    settings.errors = false;
    s.errors.settingChanged();
  }));
  it('a recording starts or stops answering', async () => {
    // by whoever: the panel, a deleted recording, an agent
    await ends((s) => s.host.emit('replay', { recording: 'Login', fallback: 'passthrough', entries: 3 }));
    await ends((s) => s.host.emit('replay', undefined));
  });
  it('the runner breaks down: a readable reason, and the traffic goes on', async () => {
    const s = await ends(async (x) => {
      x.call('bad1');
      vi.spyOn(x.errors, 'errors').mockImplementation(() => {
        throw new Error('/Users/someone/secret.dart');
      });
      await vi.advanceTimersByTimeAsync(4000);
    }, { problem: /errors could not be read/ });
    expect(JSON.stringify(s.got)).not.toContain('secret.dart');
    vi.mocked(s.errors.errors).mockRestore();
    await vi.advanceTimersByTimeAsync(100);
    expect(of(s.got, 'exchange').some((m) => m.exchange.id === 'later')).toBe(true);
  });
  it('the proxy refuses the rule', async () => {
    const s = await running();
    s.host.setCheckRule = (rule) => {
      s.host.checkRule = undefined;
      if (rule) throw new Error('not running');
    };
    expect((await s.start())?.state ?? 'stopped').toBe('stopped');
    expect(s.host.checkRule).toBeUndefined();
  });
  it('the host shuts down', async () => {
    const s = await running();
    await s.start();
    s.c.dispose();
    expect(s.host.checkRule).toBeUndefined();
    s.call('later');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.host.checkRule).toBeUndefined();
  });
});

describe('it does not start', () => {
  const refused = async (s: Awaited<ReturnType<typeof running>>, why: RegExp, over: object = {}) => {
    await s.start(over);
    expect(problems(s.got).at(-1)).toMatch(why);
    expect(s.host.checkRule).toBeUndefined();
    expect(of(s.got, 'faultRun').every((m) => !m.run)).toBe(true);
  };

  it('without a running app, interception, app errors or a proxy', async () => {
    let on = true;
    let errors = true;
    const s = await running({ getEnabled: () => on }, () => errors);
    s.c.setSessions(0);
    await refused(s, /start the app with Flutter Intercept first/);
    s.c.setSessions(1);
    on = false;
    await refused(s, /Interception is off/);
    on = true;
    s.host.running = false;
    await refused(s, /start the app/);
    s.host.running = true;
    errors = false;
    s.errors.settingChanged();
    await refused(s, /flutterIntercept\.appErrors/);
  });

  it('with what the panel could not have sent', async () => {
    const s = await running();
    for (const over of [{ endpoints: [] }, { endpoints: ['GET /nope'] }, { endpoints: 'x' }, { cases: [] }, { cases: ['delete-all'] }, { restart: 1 }, { rule: {} }]) await refused(s, /./, over);
    expect(problems(s.got)).toHaveLength(7);
  });

  it('with a restart where the app can\'t be restarted; with one where it can, the rule is there first', async () => {
    const plugin = await running();
    expect(plugin.canRestart).toBe(false);
    await refused(plugin, /can't be restarted from here/, { restart: true });

    let debug = false;
    const seen: (string | undefined)[] = [];
    const s = await running({
      canRestartApp: () => debug,
      restartApp: async () => void seen.push(s.host.checkRule?.id),
    });
    await refused(s, /can't be restarted from here/, { restart: true });
    debug = true;
    await s.ask({ type: 'getFaultEndpoints' });
    expect(of(s.got, 'faultEndpoints').at(-1)?.canRestart).toBe(true);
    expect((await s.start({ restart: true }))?.restart).toBe(true);
    expect(seen).toEqual([s.host.checkRule!.id]);
  });
});
