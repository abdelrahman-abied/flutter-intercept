// CONTRACTS §25.6: getExchange / hasExchange, one exchange by id without a snapshot of the whole store.
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Exchange, InterceptProxy } from '../src';
import { inState, nextExchange, settled, startProxy, viaProxy } from './helpers';

let proxy: InterceptProxy;
let origin: http.Server;
let base: string;
let release: () => void;

beforeEach(async () => {
  const held = new Promise<void>((r) => (release = r));
  origin = http.createServer((req, res) => {
    if (req.url === '/held') void held.then(() => res.end('late'));
    else res.setHeader('content-type', 'text/plain').end('ok');
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
  proxy = await startProxy({ maxExchanges: 3 });
});
afterEach(async () => {
  release();
  await proxy.stop();
  origin.closeAllConnections();
  await new Promise((r) => origin.close(r));
});

const add = (n: number, more: Partial<Exchange> = {}) =>
  proxy.record({ method: 'GET', url: `https://api.example/${n}`, ...more } as Omit<Exchange, 'id'>);

describe('getExchange / hasExchange', () => {
  it('the same snapshot as getExchanges(), for traffic and for records', async () => {
    await viaProxy(proxy.port, `${base}/a`);
    add(1, { notes: ['n'], frames: [{ dir: 'receive', at: 1, kind: 'text', text: 'hi', size: 2 }] });
    const all = await settled(proxy);
    expect(all).toHaveLength(2);
    expect(all[1].frames).toHaveLength(1);
    for (const ex of all) {
      expect(proxy.hasExchange(ex.id)).toBe(true);
      expect(proxy.getExchange(ex.id)).toEqual(ex);
    }
  });

  it('is a copy: changing it leaves the stored exchange as it is', () => {
    const id = add(1, { notes: ['n'] });
    const ex = proxy.getExchange(id)!;
    ex.url = 'changed';
    ex.notes!.push('changed');
    expect(proxy.getExchange(id)).toMatchObject({ url: 'https://api.example/1', notes: ['n'] });
    expect(proxy.getExchange(id)).not.toBe(proxy.getExchange(id));
  });

  it('follows update()', () => {
    const id = add(1, { state: 'pending' });
    proxy.update(id, { state: 'completed', status: 201 });
    expect(proxy.getExchange(id)).toMatchObject({ id, state: 'completed', status: 201 });
  });

  it('unknown ids', () => {
    add(1);
    for (const id of ['', 'nope', '__proto__', 'constructor', undefined as unknown as string]) {
      expect(proxy.getExchange(id)).toBeUndefined();
      expect(proxy.hasExchange(id)).toBe(false);
    }
  });

  it('gone once the ring buffer evicts it, already in the removed event', () => {
    const inEvent: boolean[] = [];
    proxy.on('removed', (ids: string[]) => ids.forEach((id) => inEvent.push(proxy.hasExchange(id))));
    const ids = [1, 2, 3, 4, 5].map((n) => add(n));
    expect(ids.map((id) => proxy.hasExchange(id))).toEqual([false, false, true, true, true]);
    expect(ids.map((id) => proxy.getExchange(id)?.url)).toEqual([undefined, undefined, 'https://api.example/3', 'https://api.example/4', 'https://api.example/5']);
    expect(inEvent).toEqual([false, false]);
  });

  it('clear() forgets finished exchanges; one in flight stays and can still be looked up', async () => {
    const id = add(1);
    const pending = nextExchange(proxy, inState('pending', '/held'));
    const answer = viaProxy(proxy.port, `${base}/held`);
    const held = (await pending).id;
    proxy.clear();
    expect([proxy.hasExchange(id), proxy.getExchange(id)]).toEqual([false, undefined]);
    expect(proxy.hasExchange(held)).toBe(true);
    expect(proxy.getExchange(held)).toEqual(proxy.getExchanges()[0]);
    release();
    await answer;
    await settled(proxy);
    expect(proxy.getExchange(held)?.state).toBe('completed');
    proxy.clear();
    expect(proxy.hasExchange(held)).toBe(false);
  });
});
