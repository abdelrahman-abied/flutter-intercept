// A head sent before its first body byte keeps Latin-1 header values as the server wrote them (Node's flushHeaders()
// writes them as UTF-8 on HTTP/1).
import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import { afterEach, expect, it } from 'vitest';
import type { InterceptProxy } from '../src';
import { startProxy } from './helpers';

let server: http.Server | undefined;
let proxy: InterceptProxy | undefined;
afterEach(async () => {
  await proxy?.stop();
  server?.closeAllConnections();
  server?.close();
});

/** The raw bytes of the answer's head, read through the proxy. */
function rawHead(proxyPort: number, url: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1', () => s.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n\r\n`));
    let got = Buffer.alloc(0);
    s.on('data', (d) => {
      got = Buffer.concat([got, d]);
      const end = got.indexOf('\r\n\r\n');
      if (end < 0) return;
      s.destroy();
      resolve(got.subarray(0, end));
    });
    s.on('error', reject);
    s.on('close', () => reject(new Error('closed without a head')));
  });
}

const value = Buffer.concat([Buffer.from('x-name: '), Buffer.from('café', 'latin1')]);

it.each(['event stream', 'cut-off answer'])('%s: a Latin-1 header value is not encoded twice', async (what) => {
  const sse = what === 'event stream';
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': sse ? 'text/event-stream' : 'text/plain', 'x-name': 'café' });
    res.write(sse ? 'data: 1\n\n' : 'x'.repeat(2000));
    if (!sse) res.end();
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  proxy = await startProxy();
  if (!sse) proxy.setRules([{ id: 'f', enabled: true, match: { url: '*' }, action: { kind: 'fault', fault: 'truncate', afterBytes: 0 } as never }]);
  const head = await rawHead(proxy.port!, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  expect(head.includes(value)).toBe(true);
});
