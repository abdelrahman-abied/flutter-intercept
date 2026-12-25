// CONTRACTS §25.6 host side: single-id lookups go to the proxy's O(1) getters, never through getExchanges().
import { describe, expect, it, vi } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { InterceptProxyHost } from '../../src/proxyHost';
import { withFakeProxy } from './proxy.fakes';

const ex = (id: string): Exchange => ({ id, startedAt: 1, method: 'GET', url: 'https://a.example.com/', requestHeaders: {}, state: 'completed' });

describe('InterceptProxyHost.getExchange / hasExchange', () => {
  it('asks the running proxy for the one exchange; nothing before start and after stop', async () => {
    const getExchanges = vi.fn(() => [ex('a')]);
    const getExchange = vi.fn((id: string) => (id === 'a' ? ex('a') : undefined));
    const hasExchange = vi.fn((id: string) => id === 'a');
    const h = new InterceptProxyHost(withFakeProxy({ getPort: () => 9100, factory: () => ({ getExchanges, getExchange, hasExchange }), log: () => undefined }));
    expect([h.getExchange('a'), h.hasExchange('a')]).toEqual([undefined, false]);
    await h.start();
    getExchanges.mockClear();
    expect(h.getExchange('a')).toEqual(ex('a'));
    expect(h.getExchange('b')).toBeUndefined();
    expect([h.hasExchange('a'), h.hasExchange('b'), h.hasExchange('__proto__')]).toEqual([true, false, false]);
    expect(getExchanges).not.toHaveBeenCalled();
    await h.stop();
    expect([h.getExchange('a'), h.hasExchange('a')]).toEqual([undefined, false]);
  });
});
