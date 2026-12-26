// CONTRACTS §26.6, §26.9 in the proxy host: WebSocket messages and the resilience check's rule go to the running proxy only.
import { describe, expect, it, vi } from 'vitest';
import type { InterceptProxyOptions, Rule } from '@flutter-intercept/proxy';
import { InterceptProxyHost } from '../../src/proxyHost';
import { withFakeProxy } from './proxy.fakes';

const rule = { id: 'check-1', enabled: true, times: 1, match: { url: '*' }, action: { kind: 'mock', status: 500, body: '' } } as Rule;

function setup() {
  const proxies: { opts: InterceptProxyOptions; setCheckRule: ReturnType<typeof vi.fn>; setRules: ReturnType<typeof vi.fn>; sendWsMessage: ReturnType<typeof vi.fn> }[] = [];
  const host = new InterceptProxyHost(withFakeProxy({
    getPort: () => 9100,
    log: () => undefined,
    factory: (opts: InterceptProxyOptions) => {
      const p = { opts, setCheckRule: vi.fn(), setRules: vi.fn(), sendWsMessage: vi.fn() };
      proxies.push(p);
      return { setCheckRule: p.setCheckRule, setRules: p.setRules, sendWsMessage: p.sendWsMessage };
    },
  }));
  return { host, proxies };
}

describe('the rule of the resilience check', () => {
  it('is passed on, and is not one of the rules', async () => {
    const { host, proxies } = setup();
    await host.start();
    host.setCheckRule(rule);
    host.setCheckRule(rule, { app: 'android:1' }); // CONTRACTS §27.2
    expect(proxies[0].setCheckRule.mock.calls).toEqual([[rule, undefined], [rule, { app: 'android:1' }]]);
    expect(host.getRules()).toEqual([]);
    host.setCheckRule(undefined);
    expect(proxies[0].setCheckRule).toHaveBeenLastCalledWith(undefined, undefined);
  });

  it('is not kept: a proxy that starts later doesn\'t get it, in no form', async () => {
    const { host, proxies } = setup();
    await host.start();
    host.setCheckRule(rule);
    await host.stop();
    await host.start();
    expect(proxies).toHaveLength(2);
    expect(proxies[1].setCheckRule).not.toHaveBeenCalled();
    expect(JSON.stringify([proxies[1].opts, proxies[1].setRules.mock.calls])).not.toContain('check-1');
  });

  it('without a proxy it is refused, and taking it away is no error', () => {
    const { host } = setup();
    expect(() => host.setCheckRule(rule)).toThrow('The proxy is not running.');
    expect(() => host.setCheckRule(undefined)).not.toThrow();
  });
});

it('a WebSocket message goes to the running proxy, or is refused with a reason', async () => {
  const { host, proxies } = setup();
  expect(() => host.sendWsMessage('ws', { to: 'app', text: 'a' })).toThrow(/not running/);
  await host.start();
  host.sendWsMessage('ws', { to: 'app', text: 'a' });
  expect(proxies[0].sendWsMessage.mock.calls).toEqual([['ws', { to: 'app', text: 'a' }]]);
});
