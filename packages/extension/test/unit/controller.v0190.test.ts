// CONTRACTS §27 in the host: the apps, a check for one of them, the check for agents, and "Mock this" on a WebSocket.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { AMBIGUOUS_APP, createAppList } from '../../src/ui/apps';
import type { ControllerDeps } from '../../src/ui/controller';
import type { HostMsg } from '../../src/ui/protocol';
import { cleanUp, ex, of, problems, setup, text } from './v0180.fakes';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanUp();
  vi.useRealTimers();
});

const PHONE = 'android:11';
const SIM = 'ios:22';

/** The list with the same app on two devices. */
function twoApps() {
  const apps = createAppList();
  for (const [id, app, deviceId] of [['phone', PHONE, 'emulator-5554'], ['sim', SIM, 'macos']] as const) {
    apps.sessionStarted(id, { program: '/work/shop/lib/main.dart', deviceId });
    apps.onApp(id, app);
  }
  return apps;
}

describe('apps (§27.2)', () => {
  it('on `ready`, also when there are none: after the app errors, before everything that may name one', async () => {
    const apps = createAppList();
    const { ask, got } = setup({ apps, analyzeAuth: () => ({ flows: [] }), analyzeTraffic: () => [] }, { errors: true });
    await ask({ type: 'ready' });
    expect(got.map((m) => m.type)).toEqual(['snapshot', 'appErrors', 'apps', 'authFlows', 'trafficIssues', 'faultRun']);
    expect(of(got, 'apps')).toEqual([{ type: 'apps', apps: [] }]);
  });

  it('on change to every panel, and no more once the host is gone', () => {
    const apps = twoApps();
    const { c, got } = setup({ apps });
    const second: HostMsg[] = [];
    c.attach((m) => void second.push(m));
    apps.onApp('phone', undefined);
    for (const g of [got, second]) expect(of(g, 'apps').map((m) => m.apps.map((a) => [a.app, a.running]))).toEqual([[[PHONE, false], [SIM, true]]]);
    c.dispose();
    apps.onApp('sim', undefined);
    expect(of(got, 'apps')).toHaveLength(1);
  });

  it('a host without the list says nothing of them', async () => {
    const { ask, got } = setup();
    await ask({ type: 'ready' });
    expect(of(got, 'apps')).toEqual([]);
  });
});

/** Both apps have called GET /v1/me; `start` runs the check, as the panel does. */
async function checked(deps: Partial<ControllerDeps> = {}) {
  const apps = twoApps();
  const restarted: (string | undefined)[] = [];
  const s = setup({ apps, canRestartApp: (app) => app === undefined || app === PHONE, restartApp: async (app) => void restarted.push(app), ...deps }, { errors: true });
  s.c.setSessions(2);
  for (const [id, app] of [['phone', PHONE], ['sim', SIM]] as const) {
    s.errors.sessionStarted(id);
    s.errors.appIs(id, app);
    vi.advanceTimersByTime(1000);
    s.host.push(ex(`first-${id}`, { url: 'https://api.example.com/v1/me', app, startedAt: Date.now(), responseBody: text('{"name":"Ann"}') }));
  }
  const key = s.c.agentCheck!.endpoints().endpoints[0].key;
  const start = (over: object = {}) => s.ask({ type: 'startFaultRun', endpoints: [key], cases: ['error-500', 'empty'], restart: false, ...over });
  const run = () => of(s.got, 'faultRun').at(-1)?.run;
  return { ...s, apps, key, start, run, restarted };
}

describe('a check for one app (§27.2)', () => {
  it('offers the endpoints with the app that called last; the rule and the restart are for the chosen one', async () => {
    const s = await checked();
    await s.ask({ type: 'getFaultEndpoints' });
    expect(of(s.got, 'faultEndpoints')[0]).toMatchObject({ endpoints: [{ route: '/v1/me', count: 2, app: SIM }], canRestart: true });
    await s.start({ app: PHONE, restart: true });
    expect(problems(s.got)).toEqual([]);
    expect(s.run()).toMatchObject({ state: 'running', app: PHONE });
    expect(s.host.checkApp).toBe(PHONE);
    expect(s.restarted).toEqual([PHONE]);
  });

  it('two devices whose apps have the same process number: refused for the panel and for agents, until one is gone', async () => {
    const s = await checked();
    s.apps.sessionStarted('second', { program: '/work/shop/lib/main.dart', deviceId: 'emulator-5556' });
    s.apps.onApp('second', PHONE);
    await s.start({ app: PHONE });
    expect(problems(s.got)).toEqual([expect.stringContaining('Two running apps have the same process number')]);
    expect(() => s.c.agentCheck!.start({ endpoints: [s.key], cases: ['empty'], restart: false, app: PHONE })).toThrow(AMBIGUOUS_APP);
    expect(s.run()).toBeUndefined();
    await s.start({ app: SIM }); // the other one is clear
    expect(s.run()).toMatchObject({ state: 'running', app: SIM });
    s.c.agentCheck!.run();
    await s.ask({ type: 'stopFaultRun' });
    s.apps.onApp('second', undefined);
    await s.start({ app: PHONE });
    expect(s.run()).toMatchObject({ state: 'running', app: PHONE });
  });

  it('a second app with the same process number starts during a check: the check ends and says why', async () => {
    const s = await checked();
    await s.start({ app: PHONE });
    s.apps.sessionStarted('second', { program: '/work/shop/lib/main.dart', deviceId: 'emulator-5556' });
    expect(s.run()).toMatchObject({ state: 'running' }); // nobody knows its number yet
    s.apps.onApp('second', PHONE);
    expect(s.run()).toMatchObject({ state: 'stopped', problem: expect.stringContaining('same process number') });
    expect(s.host.checkRule).toBeUndefined();
  });

  it('without an app: for all, as before', async () => {
    const s = await checked();
    await s.start({ restart: true });
    expect(s.run()).not.toHaveProperty('app');
    expect(s.host.checkApp).toBeUndefined();
    expect(s.restarted).toEqual([undefined]);
  });

  it('refuses an app the host never listed, one that is gone, and a restart it can\'t have', async () => {
    const s = await checked();
    for (const app of ['android:99', '', 5, null, [PHONE], '__proto__']) {
      await s.start({ app });
      expect(problems(s.got).at(-1), String(app)).toMatch(/app must be one of the listed apps/);
    }
    await s.start({ app: SIM, restart: true });
    expect(problems(s.got).at(-1)).toMatch(/can't be restarted from here/);
    s.apps.onApp('sim', undefined);
    await s.start({ app: SIM });
    expect(problems(s.got).at(-1)).toMatch(/not running any more/);
    expect(s.host.checkRule).toBeUndefined();
    const old = setup({}, { errors: true }); // a host without the list
    await old.ask({ type: 'startFaultRun', endpoints: ['x'], cases: ['empty'], restart: false, app: PHONE });
    expect(problems(old.got)).toEqual([expect.stringMatching(/listed apps/)]);
  });

  it('ends when that app ends, however the host learns it; the end of the other one changes nothing', async () => {
    const s = await checked();
    await s.start({ app: PHONE });
    s.apps.sessionEnded('sim');
    s.c.setSessions(1);
    expect(s.run()).toMatchObject({ state: 'running' });
    s.apps.onApp('phone', undefined); // its process, before the session
    expect(s.run()).toMatchObject({ state: 'stopped', problem: expect.stringMatching(/app was closed/) });
    expect(s.host.checkRule).toBeUndefined();
  });

  it('another process in the session is another app: the check ends', async () => {
    const s = await checked();
    await s.start({ app: PHONE });
    s.apps.onApp('phone', 'android:12');
    expect(s.run()?.state).toBe('stopped');
  });

  it('for all apps: the end of any session ends it, as before', async () => {
    const s = await checked();
    await s.start();
    s.apps.sessionEnded('sim');
    expect(s.run()?.state).toBe('running');
    s.c.setSessions(1);
    expect(s.run()?.state).toBe('stopped');
  });
});

describe('the check for agents (§27.3)', () => {
  const cases = ['error-500' as const];

  it('is the panel\'s check: every panel sees it, and that an agent started it', async () => {
    const s = await checked();
    const agent = s.c.agentCheck!;
    const changes = vi.fn();
    const sub = agent.onDidChange(changes);
    expect(agent.run()).toBeUndefined();
    agent.start({ endpoints: [s.key], cases, restart: true, app: PHONE });
    expect(s.run()).toMatchObject({ state: 'running', by: 'agent', app: PHONE });
    expect(agent.run()).toEqual(s.run());
    expect(s.restarted).toEqual([PHONE]);
    expect(changes).toHaveBeenCalled();
    sub.dispose();
    const n = changes.mock.calls.length;
    agent.stop();
    expect(s.run()).toMatchObject({ state: 'stopped', by: 'agent' });
    expect(changes).toHaveBeenCalledTimes(n);
    expect(s.host.checkRule).toBeUndefined();
    agent.stop(); // nothing runs: no error
  });

  it('never a second one next to a running one, and it can\'t stop the user\'s', async () => {
    const s = await checked();
    const agent = s.c.agentCheck!;
    const start = () => agent.start({ endpoints: [s.key], cases, restart: false });
    await s.start();
    expect(s.run()).not.toHaveProperty('by');
    const rule = s.host.checkRule;
    expect(start).toThrow(/^The user is running a resilience check/);
    expect(() => agent.stop()).toThrow(/^The user started this resilience check/);
    expect(s.host.checkRule).toBe(rule);
    expect(s.run()?.state).toBe('running');
    await s.ask({ type: 'stopFaultRun' });

    start();
    expect(start).toThrow(/that an agent started is still running/);
    await s.start(); // nor the user next to an agent's
    expect(problems(s.got).at(-1)).toMatch(/already running/);
    await s.ask({ type: 'stopFaultRun' }); // but the user's Stop stops it
    expect(s.run()).toMatchObject({ state: 'stopped', by: 'agent' });
  });

  it('an app that does not run is refused with a sentence', async () => {
    const s = await checked();
    expect(() => s.c.agentCheck!.start({ endpoints: [s.key], cases, restart: false, app: 'android:99' })).toThrow(/not running/);
  });

  it.each(['off', 'readOnly'])('agent access set to %s: an agent\'s check stops, the user\'s goes on', async (access) => {
    let now = 'readWrite';
    const s = await checked({ getAgentStatus: () => ({ access: now, clients: 1 }) });
    s.c.agentCheck!.start({ endpoints: [s.key], cases, restart: false });
    s.c.broadcastStatus();
    expect(s.run()?.state).toBe('running');
    now = access;
    s.c.broadcastStatus(); // what both hosts do when a setting changes
    expect(s.run()?.state).toBe('stopped');
    expect(s.host.checkRule).toBeUndefined();
    await s.start();
    s.c.broadcastStatus();
    expect(s.run()?.state).toBe('running');
  });

  it('there is none without app errors', () => {
    expect(setup().c.agentCheck).toBeUndefined();
  });
});

describe('"Mock this" on a WebSocket (§27.1)', () => {
  const frame = (dir: 'send' | 'receive', t: string, at: number) => ({ dir, kind: 'text' as const, text: t, size: t.length, at });
  const socket = (over: Partial<Exchange> = {}) => ex('w', {
    kind: 'websocket', url: 'wss://rt.example.com/socket?token=abc', status: 101, responseBody: undefined,
    frames: [frame('receive', '{"type":"hello"}', 0), frame('send', '{"type":"ask","id":1}', 10), frame('receive', '{"id":1,"ok":true}', 20), { dir: 'receive', kind: 'close', size: 2, at: 90, closeCode: 1000 }],
    ...over,
  });

  it.each(['wsMock', 'mock'])('action %s: one that answers like the server did, before the other rules', async (action) => {
    const mine: Rule = { id: 'mine', enabled: true, match: { url: '*' }, action: { kind: 'block', mode: 'reset' } };
    const saveRules = vi.fn();
    const s = setup({ saveRules });
    s.host.rules = [mine];
    s.host.push(socket());
    await s.ask({ type: 'createRuleFromExchange', id: 'w', action });
    expect(problems(s.got)).toEqual([]);
    const [rule, second] = s.host.rules;
    expect(second).toEqual(mine);
    expect(rule.match.url).toBe('wss://rt.example.com/socket*');
    expect(rule.action).toEqual({ kind: 'wsMock', onOpen: [{ text: '{"type":"hello"}' }], replies: [{ contains: '"type":"ask"', messages: [{ text: '{"id":{{$.id}},"ok":true}' }] }] });
    expect(saveRules).toHaveBeenCalledWith([rule, mine]);
  });

  it('what is not in it: with the first `rules` that has the rule, for the panel that asked and nobody else', async () => {
    const s = setup({ newRuleId: () => 'new' });
    const second: HostMsg[] = [];
    const late: HostMsg[] = [];
    s.c.attach((m) => void second.push(m));
    s.host.push(socket());
    await vi.advanceTimersByTimeAsync(100);
    s.got.length = second.length = 0;
    await s.ask({ type: 'createRuleFromExchange', id: 'w', action: 'wsMock' });
    expect(s.got).toEqual([{ type: 'rules', rules: [expect.objectContaining({ id: 'new' })], notes: [expect.stringMatching(/server closed this connection/)] }]);
    expect(second).toEqual([{ type: 'rules', rules: of(s.got, 'rules')[0].rules }]);
    expect(second[0]).not.toHaveProperty('notes');
    // said once
    s.c.attach((m) => void late.push(m));
    await s.ask({ type: 'setRules', rules: s.host.rules });
    s.host.emit('rule-hit', 'new', 3);
    await vi.advanceTimersByTimeAsync(100);
    expect(of([...s.got.slice(1), ...second, ...late], 'rules').length).toBeGreaterThan(5);
    expect([...s.got.slice(1), ...second, ...late].filter((m) => 'notes' in m)).toEqual([]);
  });

  it('nothing left out: no notes; a rule that is refused leaves none for the next one', async () => {
    const s = setup();
    s.host.push(socket({ id: 'plain', frames: [frame('receive', 'hi', 0)] }));
    s.host.push(socket());
    await s.ask({ type: 'createRuleFromExchange', id: 'plain', action: 'wsMock' });
    expect(of(s.got, 'rules')[0]).not.toHaveProperty('notes');
    s.got.length = 0;
    vi.spyOn(s.host, 'setRules').mockImplementationOnce(() => {
      throw new Error('no');
    });
    await s.ask({ type: 'createRuleFromExchange', id: 'w', action: 'wsMock' });
    expect(problems(s.got)).toEqual(['no']);
    s.c.setSharedRules([]);
    expect(of(s.got, 'rules')).toEqual([{ type: 'rules', rules: [expect.anything()] }]);
  });

  it('not on anything else, and no other mock on a WebSocket', async () => {
    const s = setup();
    s.host.push(socket());
    s.host.push(ex('h'));
    s.host.push(ex('g', { kind: 'grpc' }));
    s.host.push(ex('t', { kind: 'tunnel' }));
    for (const id of ['h', 'g', 't']) {
      await s.ask({ type: 'createRuleFromExchange', id, action: 'wsMock' });
      expect(problems(s.got).at(-1), id).toBe("Can't create a WebSocket mock from this request: it isn't a WebSocket connection.");
    }
    await s.ask({ type: 'createRuleFromExchange', id: 'w', action: 'grpcMock' });
    expect(problems(s.got).at(-1)).toMatch(/isn't a gRPC call/);
    expect(s.host.rules).toEqual([]);
  });
});
