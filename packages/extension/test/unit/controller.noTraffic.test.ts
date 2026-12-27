// CONTRACTS §28.1 and §28.8: the two messages of the panel, the method of the agents, and that nothing else asks.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NoTrafficAnswer } from '../../src/ui/protocol';
import { cleanUp, of, problems, setup } from './v0180.fakes';

afterEach(cleanUp);

const answers: NoTrafficAnswer[] = [{ reason: 'off', certain: true, text: 'Flutter Intercept is turned off.', action: 'turn-on' }];
const fake = () => ({ explain: vi.fn(async () => answers), act: vi.fn(async () => undefined), cleared: vi.fn() });

describe('why no traffic, in the controller', () => {
  it('the panel asks and gets the answers; only the one who asked', async () => {
    const noTraffic = fake();
    const s = setup({ noTraffic });
    const other: unknown[] = [];
    s.c.attach((m) => void other.push(m));
    await s.ask({ type: 'explainNoTraffic' });
    expect(of(s.got, 'noTraffic')).toEqual([{ type: 'noTraffic', answers }]);
    expect(other).toEqual([]);
    expect(noTraffic.explain.mock.calls).toEqual([['panel', expect.any(Function)]]);
  });

  it('opening the panel, traffic and clearing it ask nothing', async () => {
    const noTraffic = fake();
    const s = setup({ noTraffic });
    await s.ask({ type: 'ready' });
    await s.ask({ type: 'clear' });
    expect(noTraffic.explain).not.toHaveBeenCalled();
    expect(noTraffic.act).not.toHaveBeenCalled();
    expect(noTraffic.cleared).toHaveBeenCalledTimes(1);
  });

  it('a button', async () => {
    const noTraffic = fake();
    const s = setup({ noTraffic });
    await s.ask({ type: 'noTrafficAction', action: 'restart-app' });
    expect(noTraffic.act.mock.calls).toEqual([['restart-app', 'panel', expect.any(Function)]]);
    noTraffic.act.mockRejectedValueOnce(new Error('The app is not running any more.'));
    await s.ask({ type: 'noTrafficAction', action: 'reconnect' });
    expect(problems(s.got)).toEqual([expect.stringContaining('not running any more')]);
  });

  it.each([
    [{ type: 'explainNoTraffic', x: 1 }],
    [{ type: 'noTrafficAction' }],
    [{ type: 'noTrafficAction', action: 'constructor' }],
    [{ type: 'noTrafficAction', action: 'clear-filters' }], // the panel does this one itself
    [{ type: 'noTrafficAction', action: ['turn-on'] }],
    [{ type: 'noTrafficAction', action: 'turn-on', app: 'x' }],
  ])('refuses %j', async (m) => {
    const noTraffic = fake();
    const s = setup({ noTraffic });
    await s.ask(m as never);
    expect(problems(s.got)).toHaveLength(1);
    expect(noTraffic.explain).not.toHaveBeenCalled();
    expect(noTraffic.act).not.toHaveBeenCalled();
  });

  it('for the agents', async () => {
    const noTraffic = fake();
    expect(await setup({ noTraffic }).c.whyNoTraffic()).toEqual(answers);
    expect(noTraffic.explain.mock.calls).toEqual([['agent', undefined]]);
    await expect(setup().c.whyNoTraffic()).rejects.toThrow('not available');
  });
});
