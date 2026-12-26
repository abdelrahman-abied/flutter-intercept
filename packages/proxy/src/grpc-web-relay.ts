// A flow module of InterceptProxy (QUALITY-1 Q1); it sees the proxy through ProxyContext.

import type * as http from 'http';
import { PassThrough, type Readable, type Writable } from 'stream';
import * as zlib from 'zlib';
import type { OngoingRequest } from 'mockttp';
import { resetOrDestroy } from 'mockttp/dist/util/socket-util';
import { cleanHeaders, getHeader, type HeaderBag } from './body';
import { ByteList } from './byte-list';
import { isLoopbackOrigin, requestOrigin } from './cors';
import { FRAMING_HEADERS, HOP_BY_HOP_HEADERS } from './grpc-meta';
import type { GrpcPlan } from './grpc-hooks';
import { grpcEncodingOf, type GrpcTransformOptions } from './grpc';
import { grpcStatusOf, grpcWebPath, GrpcWebTransform, grpcWebTrailerPayload, grpcWebTrailerValue, type GrpcWebVariant, grpcWebVariant, parseGrpcWebTrailers } from './grpc-web';
import { requestInternals } from './mockttp-internals';
import { flushHead, grpcPathOf, REQUEST_PAUSE_LIMIT_BYTES } from './proxy-util';
import { frameHttp2Body, type ReadAhead, readAhead } from './request-body';
import { headerPairs, pairsToObject, rewritePairs } from './rewrite-flow';
import type { GrpcHookCall } from './flow-types';
import type { ProxyContext } from './proxy-context';

/** Decoded bytes of one HTTP-compressed answer (gzip, deflate, br) that the hooks read; an answer over it is cut off. */
export const GRPC_WEB_HOOK_DECODE_CAP_BYTES = 256 * 1024 * 1024;

/** Of a body that isn't the server's any more. */
const BODY_DIGESTS = ['content-md5', 'digest', 'content-digest', 'repr-digest'];

/**
 * Response headers that are HTTP's, CORS's or the server's, not gRPC metadata: a trailers-only answer has both in one
 * head, and editing its trailers must not take these away (or set them).
 */
const HTTP_HEADERS: ReadonlySet<string> = new Set([
  ...HOP_BY_HOP_HEADERS,
  ...FRAMING_HEADERS,
  ...BODY_DIGESTS,
  'accept-ranges',
  'age',
  'alt-svc',
  'cache-control',
  'content-language',
  'content-type',
  'date',
  'etag',
  'expires',
  'last-modified',
  'pragma',
  'server',
  'set-cookie',
  'strict-transport-security',
  'timing-allow-origin',
  'vary',
  'via',
]);
const isHttpHeader = (name: string) => HTTP_HEADERS.has(name) || /^(?:access-control|content-security|cross-origin|x-content-type|x-envoy)-/.test(name);

type Response = http.ServerResponse;
type Pairs = Array<[string, string]>;

interface WebCall extends GrpcHookCall {
  req: OngoingRequest;
  res: Response;
  variant: GrpcWebVariant;
  plan: GrpcPlan;
  /** The request's body, while a breakpoint may hold the call. */
  ahead?: ReadAhead;
}

/** writeHead's headers argument (flat, pairs or an object) as pairs. */
function toPairs(arg: unknown): Pairs {
  if (!arg || typeof arg !== 'object') return [];
  if (!Array.isArray(arg)) return headerPairs(arg as HeaderBag).map(([k, v]) => [k, String(v)]);
  if (Array.isArray(arg[0])) return (arg as Pairs).map(([k, v]) => [String(k), String(v)]);
  const out: Pairs = [];
  for (let i = 0; i + 1 < arg.length; i += 2) out.push([String(arg[i]), String(arg[i + 1])]);
  return out;
}

const httpVersion = (req: OngoingRequest): string => String(req.httpVersion ?? '');

const encodingOf = (h: HeaderBag): string | undefined => {
  const v = getHeader(h, 'content-encoding')?.trim().toLowerCase();
  return v && v !== 'identity' ? v : undefined;
};

/**
 * CONTRACTS §27.5: the transport of a gRPC-Web call with a breakpoint, mutate or script rule. The call stays an HTTP
 * request that mockttp forwards; the messages of each hooked direction go through the hooks of native calls
 * (grpc-hooks.ts decides) on their way. A direction nothing hooks streams, read by the passive reader (GrpcWebFlow).
 */
export class GrpcWebRelay {
  constructor(private readonly px: ProxyContext) {}

  /** mockttp's step (own `handle`, like the event-stream replay): `passthrough` is its forwarding step. */
  async onGrpcWeb(req: OngoingRequest, res: Response, passthrough: { handle(...a: unknown[]): Promise<unknown> }, options: unknown): Promise<void> {
    const flow = this.px.book.flows.get(req.id);
    if (!flow?.grpcWeb) return void res.destroy(); // the app left before the call could start
    const ex = this.px.book.newExchange(req, flow);
    this.px.book.track(ex, flow);
    const call: WebCall = {
      ex,
      info: ex.grpc!,
      flow,
      path: grpcWebPath(grpcPathOf(ex.url)),
      req,
      res,
      variant: flow.grpcWeb,
      plan: this.px.hooks.grpcPlan(flow),
      isLive: () => this.px.book.live.get(ex.id)?.ex === ex,
      abort: () => this.abort(call),
    };
    call.statusHook = call.plan.status;
    call.info.requestEncoding = grpcEncodingOf((req.headers as HeaderBag)['grpc-encoding']);
    if (!call.info.requestEncoding) delete call.info.requestEncoding;
    res.once('close', () => release(call)); // the page went away (GrpcWebFlow records that), or it has its answer
    const held = { bytes: 0 };
    try {
      if (!(await this.px.edits.latency(ex, flow))) return void res.destroy();
      // A page that leaves a held call must be noticed, however much of its request the server left unread.
      if (flow.action?.kind === 'breakpoint') call.ahead = readAhead(req, { reserve: (n) => this.px.hooks.grpcReserve(n), release: (n) => this.px.hooks.grpcRelease(n) });
      if (call.plan.send && !(await this.holdRequest(call, held))) return void res.destroy();
      frameHttp2Body(req); // the hooks may have taken the content-length away
      const answer = new Answer(this.px, call);
      try {
        await passthrough.handle(req, res, options);
      } catch (e) {
        // Before the answer's head: mockttp answers 502 with the reason, as on every route.
        if (!answer.failed(e as Error)) throw e;
      }
      await answer.done;
    } finally {
      call.ahead?.over();
      this.px.hooks.grpcRelease(held.bytes);
    }
  }

  /**
   * The app's request through the hooks. A body of a known, small size is forwarded once all of it is decided (its new
   * size known, no connection to the server kept waiting meanwhile); any other from its first decided bytes on, chunked.
   * false: the call ended meanwhile.
   */
  private async holdRequest(call: WebCall, held: { bytes: number }): Promise<boolean> {
    const { req } = call;
    const headers = req.headers as HeaderBag;
    const enc = encodingOf(headers);
    if (enc) {
      this.px.grpc.grpcNote(call, `The request body is ${enc}-encoded; its messages were forwarded unchanged (not paused / not mutated).`);
      return true;
    }
    const internals = requestInternals(req);
    const body = internals.body!;
    const size = Number(getHeader(headers, 'content-length') ?? NaN);
    const sized = Number.isFinite(size);
    if (sized && size <= 0) return true;
    const from = body.asStream();
    const t = this.px.hooks.grpcTransform(
      call,
      'send',
      this.px.grpc.grpcRecording(call, 'send'),
      (o) => new GrpcWebTransform(call.variant, o, { onProblem: (why) => this.px.grpc.grpcNote(call, unread('request', why)) }),
    );
    from.on('error', () => t.destroy());
    from.pipe(t);
    const parts = new ByteList();
    let total = 0;
    const got = await new Promise<'all' | 'some' | 'gone'>((resolve) => {
      t.on('data', (c: Buffer) => {
        parts.add(c);
        total += c.length;
        const more = sized && size <= REQUEST_PAUSE_LIMIT_BYTES && total <= REQUEST_PAUSE_LIMIT_BYTES && this.px.hooks.grpcReserve(c.length);
        if (more) held.bytes += c.length;
        else {
          t.pause();
          resolve('some');
        }
      });
      t.once('end', () => resolve('all'));
      t.once('close', () => resolve('gone'));
      t.once('error', () => resolve('gone'));
    });
    if (got === 'gone' || !call.isLive()) return false;
    const out = new PassThrough();
    out.on('error', () => undefined);
    for (const p of parts.take()) out.write(p);
    if (got === 'all') out.end();
    else {
      t.removeAllListeners('data');
      t.once('close', () => t.readableEnded || out.destroy(new Error('Aborted')));
      t.pipe(out);
    }
    body.asStream = () => out;
    if (sized) {
      const framing: Pairs = got === 'all' ? [['Content-Length', String(total)]] : httpVersion(req).startsWith('1') ? [['Transfer-Encoding', 'chunked']] : [];
      internals.rawHeaders = rewritePairs(internals.rawHeaders, { remove: ['content-length', ...BODY_DIGESTS], set: framing });
    }
    return true;
  }

  /** abort(id) on a paused call: the app's connection is reset, and the request to the server with it. */
  private abort(call: WebCall): void {
    release(call);
    if (call.isLive()) {
      call.ex.error = 'Aborted at a breakpoint.';
      this.px.book.finish(call.ex, 'aborted');
    }
    resetOrDestroy(call.req as unknown as Parameters<typeof resetOrDestroy>[0]);
  }
}

/** The answer is complete, or the call over: its links hold nothing any more. */
function release(call: WebCall): void {
  for (const t of call.transforms ?? []) t.destroy();
}

const unread = (what: 'request' | 'response', why: string) => `gRPC-Web ${what}: ${why}; the rest was forwarded unchanged (not paused / not mutated).`;

/**
 * The answer of a hooked call on its way to the app: sits before the taps (which so record what the app gets) and puts
 * the hooks between mockttp's forwarding and the response.
 */
class Answer {
  /** Resolves when the app's response has ended (or its connection is gone). */
  readonly done: Promise<void>;
  private readonly writeHead: Response['writeHead'];
  private readonly write: Response['write'];
  private readonly end: Response['end'];
  /** Where the server's bytes go; undefined: the answer isn't hooked. */
  private input?: Writable;
  private headOut = false;
  private seen = false;
  private statusDone = false;
  /** Our own 'drain' for mockttp's pipe, not the app's connection's. */
  private ours = false;
  private finish!: () => void;

  constructor(
    private readonly px: ProxyContext,
    private readonly call: WebCall,
  ) {
    const { res } = call;
    this.writeHead = res.writeHead;
    this.write = res.write;
    this.end = res.end;
    this.done = new Promise((resolve) => (this.finish = resolve));
    res.once('close', this.finish);
    if (res.destroyed) this.finish();
    const { receive, status } = call.plan;
    if (receive || status) res.writeHead = ((...a: unknown[]) => this.onHead(a)) as Response['writeHead'];
    res.write = ((chunk: unknown, ...a: unknown[]) => (this.input ? this.input.write(chunk as Buffer) : (this.write as Fn).call(res, chunk, ...a))) as Response['write'];
    res.end = ((...a: unknown[]) => this.onEnd(a)) as Response['end'];
  }

  /**
   * The forwarding failed. false: before the head went out, so an error can still be answered. After it, the app's
   * connection breaks off (as the server's did) instead of ending like a complete answer.
   */
  failed(e: Error): boolean {
    if (this.headOut) {
      this.breakOff(`The connection to the server failed (${e?.message ?? 'closed'}).`);
      return true;
    }
    const { res } = this.call;
    this.input = undefined;
    this.callOver(); // also a trailers-only answer held at its head
    res.writeHead = this.writeHead;
    res.write = this.write;
    res.end = this.end;
    return false;
  }

  private breakOff(why: string): void {
    const { call, px } = this;
    release(call);
    if (call.isLive()) px.book.fail(call.ex, why);
    call.res.destroy();
  }

  private onEnd(a: unknown[]): Response {
    const { res } = this.call;
    if (this.input) {
      const chunk = typeof a[0] === 'function' ? undefined : a[0];
      if (chunk !== undefined && chunk !== null) this.input.write(chunk as Buffer);
      this.input.end();
      this.call.ahead?.answered();
      return res;
    }
    this.callOver();
    (this.end as Fn).apply(res, a);
    this.finish();
    return res;
  }

  /** The answer ends: a message still held is of no use any more (a server may answer before it has read them all). */
  private callOver(): void {
    const { call, px } = this;
    release(call);
    const paused = px.paused.get(call.ex.id);
    if (!paused || !call.isLive()) return;
    delete call.ex.grpcPause;
    call.ex.state = 'pending';
    paused.settle({ kind: 'gone' });
  }

  private onHead(a: unknown[]): Response {
    const { call, px } = this;
    const { res, ex, info } = call;
    const pass = () => {
      (this.writeHead as Fn).apply(res, a);
      return res;
    };
    if (this.seen) return pass();
    this.seen = true;
    const status = Number(a[0]);
    const message = typeof a[1] === 'string' ? a[1] : undefined;
    const pairs = toPairs(message === undefined ? (a[1] ?? a[2]) : a[2]);
    const headers = pairsToObject(pairs);
    const variant = grpcWebVariant(headers['content-type']);
    if (status === 204 || status === 304 || !call.isLive()) return pass();
    if (!variant) {
      const ct = getHeader(headers, 'content-type');
      px.grpc.grpcNote(call, `The answer is not gRPC-Web (${ct ? ct.slice(0, 80) : 'no content type'}); it was passed through unchanged.`);
      return pass();
    }
    const empty = getHeader(headers, 'content-length')?.trim() === '0'; // a trailers-only answer stays that
    const enc = empty ? undefined : encodingOf(headers);
    const decoder = enc ? decoderFor(enc) : undefined;
    if (enc && !decoder) {
      px.grpc.grpcNote(call, `The response body is ${enc}-encoded; its messages were forwarded unchanged (not paused / not mutated).`);
      return pass();
    }
    const resEnc = grpcEncodingOf(headers['grpc-encoding']);
    if (resEnc) info.responseEncoding = resEnc;
    ex.status = status;
    ex.responseHeaders = cleanHeaders(headers);
    const { first, last } = this.pipeline(variant, decoder);
    this.input = first;
    // The size changes, or isn't known yet.
    const drop = empty ? [] : ['content-length', ...BODY_DIGESTS, ...(enc ? ['content-encoding'] : [])];
    const chunked = !empty && httpVersion(call.req) === '1.1' && !headers['transfer-encoding'];
    const head = rewritePairs(pairs, { remove: drop, set: chunked ? [['Transfer-Encoding', 'chunked']] : [] });
    this.sendHead(status, message, head).then(
      (sent) => sent && this.pump(last),
      (e: Error) => this.breakOff(`The answer could not be sent (${e.message}).`), // never an unhandled rejection
    );
    return res;
  }

  /** The head, at once; the one of a trailers-only answer once its status is decided (CONTRACTS §17.2, §18.2). */
  private async sendHead(status: number, message: string | undefined, pairsIn: Pairs): Promise<boolean> {
    const { call, px } = this;
    const { res, ex, info } = call;
    let pairs = pairsIn;
    const all = pairsToObject(pairs) as Record<string, string | string[]>;
    const s = grpcStatusOf(all);
    if (s.code !== undefined) {
      info.trailersOnly = true;
      info.statusCode = s.code;
      if (s.message !== undefined) info.statusMessage = s.message;
      if (call.statusHook) {
        this.statusDone = true;
        const meta = Object.fromEntries(Object.entries(all).filter(([k]) => !isHttpHeader(k)));
        const end = await px.hooks.grpcEnd(call, meta);
        if (!end || !call.isLive() || res.destroyed) return false;
        if (end.changed) {
          const next = Object.entries(end.trailers).filter(([k]) => !isHttpHeader(k));
          const refused = Object.keys(end.trailers).filter(isHttpHeader);
          if (refused.length) px.grpc.grpcNote(call, `${refused.map((k) => `"${k.slice(0, 40)}"`).join(', ')} can't be set here: the status of this answer is in its HTTP headers.`);
          pairs = rewritePairs(pairs, { remove: [...Object.keys(meta), ...next.map(([k]) => k)], set: headerPairs(Object.fromEntries(next)).map(([k, v]) => [k, grpcWebTrailerValue(String(v))]) });
          pairs = this.exposed(pairs, next.map(([k]) => k).filter((k) => !(k in meta)));
          ex.responseHeaders = cleanHeaders(pairsToObject(pairs));
        }
      }
    }
    this.headOut = true;
    const flat = pairs.flat();
    if (message === undefined) (this.writeHead as Fn).call(res, status, flat);
    else (this.writeHead as Fn).call(res, status, message, flat);
    flushHead(res); // the app sees the head now, whatever is held after it
    px.book.emitChange(ex);
    return true;
  }

  /**
   * Names a changed head has and the server's didn't: a page reads only the ones the server exposes. Added for the app's
   * own (loopback) origin only, and only where the server allows the page to read the answer at all (REVIEW-5 #3).
   */
  private exposed(pairs: Pairs, names: string[]): Pairs {
    const h = pairsToObject(pairs);
    const have = getHeader(h, 'access-control-expose-headers') ?? '';
    const missing = names.filter((n) => !have.split(',').some((x) => x.trim() === '*' || x.trim().toLowerCase() === n));
    if (!missing.length || !getHeader(h, 'access-control-allow-origin') || !isLoopbackOrigin(requestOrigin(this.call.req.headers as HeaderBag))) return pairs;
    return rewritePairs(pairs, { remove: [], set: [['Access-Control-Expose-Headers', [have, ...missing].filter(Boolean).join(', ')]] });
  }

  /** [HTTP decoding →] messages and trailer frame through the hooks. */
  private pipeline(variant: GrpcWebVariant, decoder: ReturnType<typeof decoderFor>): { first: Writable; last: Readable } {
    const { call, px } = this;
    const create = (o: GrpcTransformOptions) =>
      new GrpcWebTransform(variant, o, {
        onTrailers: (raw) => this.onTrailers(raw),
        onProblem: (why) => px.grpc.grpcNote(call, unread('response', why)),
      });
    // Only the end is hooked: the messages stream through (the passive reader records them).
    const t = call.plan.receive
      ? px.hooks.grpcTransform(call, 'receive', px.grpc.grpcRecording(call, 'receive'), create)
      : create({ cap: () => -1, reserve: () => true, release: () => undefined, onMessage: () => ({ kind: 'forward' }), onOversize: () => undefined });
    if (!call.plan.receive) (call.transforms ??= []).push(t);
    t.on('error', (e: Error) => this.breakOff(`The answer could not be read (${e.message}).`));
    const { res } = call;
    const first = decoder ?? t;
    if (decoder) {
      let n = 0;
      decoder.on('data', (d: Buffer) => {
        n += d.length;
        if (n > GRPC_WEB_HOOK_DECODE_CAP_BYTES) decoder.destroy(new Error(`over ${GRPC_WEB_HOOK_DECODE_CAP_BYTES / 1024 / 1024} MB`));
      });
      decoder.on('error', (e: Error) => this.breakOff(`The server's compressed answer could not be decoded (${e.message}).`));
      t.once('close', () => decoder.destroy());
      decoder.pipe(t);
    }
    first.on('drain', () => {
      this.ours = true;
      res.emit('drain'); // mockttp's pipe into the response goes on
      this.ours = false;
    });
    return { first, last: t };
  }

  /** The hooks' output to the app, at its pace. */
  private pump(t: Readable): void {
    const { res } = this.call;
    res.on('drain', () => this.ours || t.resume());
    t.on('data', (c: Buffer) => {
      if (!(this.write as Fn).call(res, c)) t.pause();
    });
    t.once('end', () => {
      this.callOver();
      (this.end as Fn).call(res);
      this.finish();
    });
  }

  /** The trailer frame: recorded, then held / scripted as the end of the call. Its payload for the app. */
  private async onTrailers(raw: Buffer): Promise<Buffer | undefined> {
    const { call, px } = this;
    const { ex, info } = call;
    const t = parseGrpcWebTrailers(raw);
    ex.responseTrailers = t;
    const s = grpcStatusOf(t);
    if (s.code !== undefined) info.statusCode = s.code;
    if (s.message !== undefined) info.statusMessage = s.message;
    if (!call.statusHook || this.statusDone) return raw;
    this.statusDone = true;
    const end = await px.hooks.grpcEnd(call, t);
    if (!end) return undefined;
    if (!end.changed) return raw;
    ex.responseTrailers = end.trailers;
    return grpcWebTrailerPayload(end.trailers);
  }
}

type Fn = (...a: unknown[]) => unknown;

function decoderFor(enc: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined {
  const o = { chunkSize: 64 * 1024 };
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip(o);
  if (enc === 'deflate') return zlib.createInflate(o);
  return enc === 'br' ? zlib.createBrotliDecompress(o) : undefined;
}
