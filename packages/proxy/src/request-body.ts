// What the proxy adds to mockttp's forwarding of a request body.

import * as http from 'http';
import { Readable } from 'stream';
import type { OngoingRequest } from 'mockttp';
import { getHeader, type HeaderBag } from './body';
import { ByteList } from './byte-list';
import { requestInternals } from './mockttp-internals';
import { pairValue } from './rewrite-flow';

const framed = (get: (name: string) => unknown) => get('content-length') !== undefined || get('transfer-encoding') !== undefined;

/**
 * An HTTP/2 request may have a body without a content-length. mockttp and Node write the one of a GET or HEAD (over TLS
 * also of a DELETE, OPTIONS…) to an HTTP/1.1 server without any framing: the server reads it as the next request
 * (request smuggling). Here it goes out chunked; where the head can't be changed any more, it isn't sent at all.
 */
export function frameHttp2Body(req: OngoingRequest): void {
  const r = requestInternals(req);
  if (!String(r.httpVersion ?? '').startsWith('2') || !r.body) return;
  const { stream } = req as unknown as { stream?: { endAfterHeaders?: boolean } };
  if (stream?.endAfterHeaders || framed((n) => pairValue(r.rawHeaders, n))) return;
  // To an http:// server mockttp writes the head itself; it does this for the other methods.
  if (/^(?:GET|HEAD)$/.test(String(req.method)) && /^http:/i.test(req.url)) r.rawHeaders = [...r.rawHeaders, ['Transfer-Encoding', 'chunked']];
  const { body } = r;
  const asStream = body.asStream.bind(body);
  body.asStream = () => {
    const s = asStream();
    const pipe = s.pipe;
    s.pipe = function <T extends NodeJS.WritableStream>(this: Readable, to: T, o?: { end?: boolean }): T {
      if (to instanceof http.ClientRequest) frame(to, s); // HTTP/1.1 (http2-wrapper's requests are another class)
      return (pipe as (to: T, o?: { end?: boolean }) => T).call(this, to, o);
    } as Readable['pipe'];
    return s;
  };
}

function frame(to: http.ClientRequest, body: Readable): void {
  if (!to.headersSent) {
    if (!framed((n) => to.getHeader(n))) to.setHeader('Transfer-Encoding', 'chunked');
    return;
  }
  const head = String((to as unknown as { _header?: string })._header ?? '');
  if (/\r\n(?:content-length|transfer-encoding):/i.test(head)) return;
  body.on('data', (c: Buffer) => c.length && to.destroy(new Error("The request has a body without a length, which can't be sent to this HTTP/1.1 server.")));
}

/** Bytes of one request read ahead of the server. */
export const READ_AHEAD_BYTES = 5 * 1024 * 1024;

/**
 * The app's request body on its way to the server, read on (bounded) also while nobody takes it: only a connection that
 * is read says that the app left, and a held call must end with its page.
 */
export class ReadAhead extends Readable {
  private readonly waiting = new ByteList();
  private counted = 0;
  private wanted = false;
  private ended = false;
  private useless = false;

  constructor(
    private readonly from: Readable,
    private readonly o: { reserve: (n: number) => boolean; release: (n: number) => void },
  ) {
    super({ highWaterMark: 16 * 1024 });
    this.on('error', () => undefined);
    from.on('data', (c: Buffer) => this.onData(c));
    from.once('end', () => {
      this.ended = true;
      if (!this.waiting.length) this.push(null);
    });
    from.on('error', (e: Error) => this.destroy(e));
    from.once('close', () => this.ended || this.destroy(new Error('Aborted')));
  }

  private onData(c: Buffer): void {
    if (this.destroyed) return; // read and dropped
    if (this.wanted && !this.waiting.length) {
      this.wanted = this.push(c);
      return;
    }
    this.waiting.add(c);
    const more = this.waiting.length + c.length <= READ_AHEAD_BYTES && this.o.reserve(c.length);
    if (more) this.counted += c.length;
    else if (this.useless) this.giveUp();
    else this.from.pause();
  }

  override _read(): void {
    this.wanted = true;
    if (this.waiting.length) {
      const all = this.waiting.take();
      this.o.release(this.counted);
      this.counted = 0;
      for (const c of all) this.wanted = this.push(c);
    }
    if (this.ended) this.push(null);
    else if (this.from.isPaused()) this.from.resume();
  }

  /** The server's answer is complete: what it doesn't take of the request any more is read and dropped. */
  answered(): void {
    this.useless = true;
    if (this.from.isPaused()) this.giveUp();
  }

  /** The call is over: a server that has answered and left this much unread won't read it. */
  over(): void {
    this.useless = true;
    if (this.waiting.length) this.giveUp();
  }

  private giveUp(): void {
    this.destroy(new Error('Aborted'));
  }

  override _destroy(e: Error | null, cb: (e: Error | null) => void): void {
    this.waiting.take();
    this.o.release(this.counted);
    this.counted = 0;
    this.from.resume();
    cb(e);
  }
}

/** Puts the read-ahead between the app's request and whatever forwards it; undefined: no body. */
export function readAhead(req: OngoingRequest, o: { reserve: (n: number) => boolean; release: (n: number) => void }): ReadAhead | undefined {
  const { body } = requestInternals(req);
  if (!body || getHeader(req.headers as HeaderBag, 'content-length')?.trim() === '0') return undefined;
  const ahead = new ReadAhead(body.asStream(), o);
  body.asStream = () => ahead;
  return ahead;
}
