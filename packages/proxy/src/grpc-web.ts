// gRPC-Web (CONTRACTS §19.1): Flutter Web's GrpcWebClientChannel through the browser. The call stays an HTTP/1.1 flow;
// this module reads its bodies as gRPC: 5-byte prefixed frames, a trailer frame (flag 0x80, HTTP/1-style lines), and
// for the `-text` variants base64 bodies, possibly in several separately padded base64 chunks. Bounded like §16.
import type { TransformCallback } from 'stream';
import * as zlib from 'zlib';
import { ByteList } from './byte-list';
import { FRAME_PAYLOAD_CAP } from './frames';
import { decodeGrpcMessage, encodeGrpcMessage, frameMessage, GrpcMessageTransform, type GrpcTransformOptions, type GrpcWireMessage } from './grpc';

export type GrpcWebVariant = 'binary' | 'text';

/** `application/grpc-web`, `+proto` → binary; `application/grpc-web-text`, `+proto` → text; else undefined. */
export function grpcWebVariant(ct: string | string[] | undefined): GrpcWebVariant | undefined {
  const v = (Array.isArray(ct) ? ct[0] : ct ?? '').split(';')[0].trim().toLowerCase();
  if (v === 'application/grpc-web' || v === 'application/grpc-web+proto') return 'binary';
  if (v === 'application/grpc-web-text' || v === 'application/grpc-web-text+proto') return 'text';
  return undefined;
}

/**
 * `/package.Service/Method` of a gRPC-Web address: its last two segments (a gateway may serve the calls below a path of
 * its own, `/api/package.Service/Method`). Any other path as it is.
 */
export function grpcWebPath(pathname: string): string {
  const m = /\/[^/]+\/[^/]+$/.exec(pathname);
  return m ? m[0] : pathname;
}

/** Trailer bytes kept per call (the trailer frame is a few lines). */
export const GRPC_WEB_TRAILER_KEEP_BYTES = 16 * 1024;
/**
 * REVIEW-13 #1: bounds on the reader's WORK, not only its bytes. Decoded output of an HTTP content-encoding per response;
 * frames read per direction (headers only past the recorded ones); trailer names kept.
 */
export const GRPC_WEB_DECODE_CAP_BYTES = 16 * 1024 * 1024;
export const GRPC_WEB_MAX_FRAMES = 10_000;
export const GRPC_WEB_MAX_TRAILER_NAMES = 100;
/** Trailer / metadata names never used as keys (prototype-safe maps, REVIEW-13 #3). */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Incremental base64 decoder for `-text` bodies: whitespace ignored, decoded in whole 4-character groups, and a group
 * with padding ends a base64 segment (the next chunk may start a new one). Anything else ends it: `onBad` with the
 * characters that were not decoded.
 */
export class Base64Stream {
  private pending = '';
  private broken = false;
  constructor(
    private readonly out: (b: Buffer) => void,
    private readonly onBad: (why: string, rest: string) => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.broken) return;
    let s = this.pending + chunk.toString('latin1').replace(/\s+/g, '');
    if (/[^A-Za-z0-9+/=_-]/.test(s)) return this.bad('the -text body is not base64', s);
    for (;;) {
      const eq = s.indexOf('=');
      if (eq < 0) break;
      const at = Math.floor(eq / 4) * 4; // the group with the first padding character ends the segment
      if (s.length < at + 4) break;
      if (!/^[^=]{2}(?:==|[^=]=)$/.test(s.slice(at, at + 4))) return this.bad('the -text body is not base64', s);
      this.out(Buffer.from(s.slice(0, at + 4), 'base64'));
      s = s.slice(at + 4);
    }
    if (!s.includes('=')) {
      const whole = s.length - (s.length % 4);
      if (whole) this.out(Buffer.from(s.slice(0, whole), 'base64'));
      s = s.slice(whole);
    }
    this.pending = s;
  }

  /** At the end: a last group without its padding is decoded; a single character left over is not base64. */
  end(): void {
    if (this.broken || !this.pending.length) return;
    if (/^[^=]{2,3}$/.test(this.pending)) this.out(Buffer.from(this.pending, 'base64'));
    else this.bad('the -text body ended inside a base64 group', this.pending);
    this.pending = '';
  }

  private bad(why: string, rest: string): void {
    this.broken = true;
    this.pending = '';
    this.onBad(why, rest);
  }
}

/**
 * One direction of a hooked gRPC-Web call (CONTRACTS §27.5): the native transform (whole messages to the hooks, a changed
 * one uncompressed) for gRPC-Web's framing. The trailer frame goes to `onTrailers`, which returns its payload for the app
 * (the same bytes: unchanged; undefined: the call is over) and stays the last frame. The `-text` variant is decoded
 * whatever its chunk borders are, and each message goes out as base64 of its own, padded at its end. Bytes that can't be
 * read (`onProblem` says why) pass through as they are from there on.
 */
export class GrpcWebTransform extends GrpcMessageTransform {
  private readonly text?: Base64Stream;
  private readonly pieces = new ByteList();
  /** `-text`: characters that are no base64; from here on the text itself passes. */
  private undecoded?: string;
  /** `-text`: bytes of a message that don't fill a base64 group yet (0–2). */
  private carry: Buffer = Buffer.alloc(0);
  private trailersSeen = false;

  constructor(
    variant: GrpcWebVariant,
    o: GrpcTransformOptions,
    private readonly web: {
      /** Only the direction to the app has one. */
      onTrailers?: (payload: Buffer) => Promise<Buffer | undefined>;
      onProblem: (why: string) => void;
    },
  ) {
    super(o);
    if (variant === 'text') {
      this.text = new Base64Stream(
        (b) => this.pieces.add(b),
        (why, rest) => {
          this.undecoded = rest;
          web.onProblem(why);
        },
      );
    }
  }

  protected override accepts(flag: number, size: number): 'message' | 'special' | 'raw' {
    let why: string;
    if (this.trailersSeen) why = 'frames after the trailer frame';
    else if (this.index >= GRPC_WEB_MAX_FRAMES) why = `more than ${GRPC_WEB_MAX_FRAMES} frames`;
    else if (flag === 0x80 && this.web.onTrailers) {
      if (size <= GRPC_WEB_TRAILER_KEEP_BYTES) return 'special';
      why = `a trailer frame over ${GRPC_WEB_TRAILER_KEEP_BYTES / 1024} KB`;
    } else if (flag === 0 || flag === 1) return 'message';
    else why = `not gRPC-Web framing (flags 0x${flag.toString(16).padStart(2, '0')})`;
    this.web.onProblem(why);
    return 'raw';
  }

  protected override async special(header: Buffer, payload: Buffer): Promise<void> {
    this.trailersSeen = true;
    const next = await this.web.onTrailers!(payload);
    if (next === undefined || this.destroyed) return;
    if (next !== payload) header.writeUInt32BE(next.length, 1);
    this.out(header, false);
    this.out(next, true);
  }

  protected override out(b: Buffer, end: boolean): void {
    if (!this.text) return super.out(b, end);
    const all = this.carry.length ? Buffer.concat([this.carry, b]) : b;
    const n = end ? all.length : all.length - (all.length % 3);
    this.carry = Buffer.from(all.subarray(n));
    if (n) this.push(Buffer.from(all.toString('base64', 0, n), 'latin1'));
  }

  protected override async work(chunk: Buffer): Promise<void> {
    if (!this.text) return super.work(chunk);
    if (this.undecoded !== undefined) return void this.push(chunk);
    this.text.push(chunk);
    await this.decoded();
  }

  override _flush(cb: TransformCallback): void {
    this.text?.end();
    this.decoded().then(() => super._flush(cb), cb);
  }

  private async decoded(): Promise<void> {
    // One chunk may hold thousands of base64 segments.
    const b = this.pieces.join();
    if (b.length) await super.work(b);
    if (!this.undecoded || this.destroyed) return;
    this.outPartial();
    this.mode = 'raw';
    this.push(Buffer.from(this.undecoded, 'latin1'));
    this.undecoded = '';
  }
}

/**
 * gRPC-Web frame parser: [flags][len BE32][payload]. Flag 0x00 / 0x01 = a message (uncompressed / compressed), 0x80 =
 * the trailer frame. Message payloads are kept up to 64 KB (or 256 KB compressed, for the §16.8 prefix decompression)
 * and counted past that; trailers up to GRPC_WEB_TRAILER_KEEP_BYTES. Anything else stops parsing (`onBad`).
 */
export class GrpcWebFrameParser {
  private header = Buffer.alloc(5);
  private fill = 0;
  private remaining = -1;
  private flags = 0;
  private size = 0;
  private readonly parts = new ByteList();
  private kept = 0;
  private keep = 0;
  private broken = false;
  private frames = 0;
  private trailersSeen = false;
  /** Reading stopped (a protocol error or the frame cap): further bytes are ignored. */
  get stopped(): boolean {
    return this.broken;
  }

  constructor(
    private readonly o: {
      onMessage: (m: GrpcWireMessage) => void;
      onTrailers: (raw: Buffer) => void;
      onBad: (why: string) => void;
      compressedKeep: number;
      /** Stop after this many frames (default GRPC_WEB_MAX_FRAMES). */
      maxFrames?: number;
    },
  ) {}

  push(chunk: Buffer): void {
    let off = 0;
    while (!this.broken && off < chunk.length) {
      if (this.remaining < 0) {
        const take = Math.min(5 - this.fill, chunk.length - off);
        chunk.copy(this.header, this.fill, off, off + take);
        this.fill += take;
        off += take;
        if (this.fill < 5) return;
        this.fill = 0;
        this.flags = this.header[0];
        if (this.flags !== 0x00 && this.flags !== 0x01 && this.flags !== 0x80) {
          this.broken = true;
          this.o.onBad(`not gRPC-Web framing (flags 0x${this.flags.toString(16).padStart(2, '0')})`);
          return;
        }
        if (this.trailersSeen) {
          // The trailer frame ends the stream: anything after it is a protocol error (and never parsed again).
          this.broken = true;
          this.o.onBad('frames after the trailer frame');
          return;
        }
        if (++this.frames > (this.o.maxFrames ?? GRPC_WEB_MAX_FRAMES)) {
          this.broken = true;
          this.o.onBad(`more than ${this.o.maxFrames ?? GRPC_WEB_MAX_FRAMES} frames`);
          return;
        }
        if (this.flags === 0x80) this.trailersSeen = true;
        this.size = this.header.readUInt32BE(1);
        this.remaining = this.size;
        this.parts.take();
        this.kept = 0;
        this.keep = this.flags === 0x80 ? Math.min(this.size, GRPC_WEB_TRAILER_KEEP_BYTES) : Math.min(this.size, this.flags === 0x01 ? this.o.compressedKeep : FRAME_PAYLOAD_CAP);
        if (this.remaining === 0) this.emit();
        continue;
      }
      const take = Math.min(this.remaining, chunk.length - off);
      const want = this.keep - this.kept;
      if (want > 0) {
        const part = chunk.subarray(off, off + Math.min(want, take));
        this.parts.add(Buffer.from(part));
        this.kept += part.length;
      }
      off += take;
      this.remaining -= take;
      if (this.remaining === 0) this.emit();
    }
  }

  /** The body ended: inside a frame = truncated. */
  end(): void {
    if (!this.broken && (this.remaining > 0 || this.fill > 0)) this.o.onBad('the body ended inside a gRPC-Web frame');
  }

  private emit(): void {
    const kept = this.parts.join();
    this.remaining = -1;
    try {
      if (this.flags === 0x80) this.o.onTrailers(kept);
      else this.o.onMessage({ compressed: this.flags === 0x01, size: this.size, kept, complete: kept.length === this.size });
    } catch {
      /* recording never breaks the flow */
    }
  }
}

/**
 * The trailer frame's `name: value` lines (names lower-cased; repeated names become a list). Bounded (the first 16 KB,
 * GRPC_WEB_MAX_TRAILER_NAMES names, linear merging), prototype-safe (`__proto__` / `constructor` / `prototype` names are
 * skipped), control characters stripped from values (REVIEW-13 #1 / #3).
 */
export function parseGrpcWebTrailers(raw: Buffer): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const lists = new Map<string, string[]>();
  let names = 0;
  for (const line of raw.subarray(0, GRPC_WEB_TRAILER_KEEP_BYTES).toString('latin1').split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(k) || UNSAFE_KEYS.has(k)) continue;
    const v = cleanMetadataValue(line.slice(i + 1));
    const list = lists.get(k);
    if (list) {
      if (list.length < 100) list.push(v);
      continue;
    }
    if (++names > GRPC_WEB_MAX_TRAILER_NAMES) break;
    lists.set(k, [v]);
  }
  for (const [k, l] of lists) out[k] = l.length === 1 ? l[0] : l;
  return out;
}

/** A metadata value without control characters (CR, NUL, ESC…; tab kept), trimmed. */
export function cleanMetadataValue(v: string): string {
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, '').trim();
}

/** `grpc-status` / `grpc-message` of a header or trailer set. */
export function grpcStatusOf(h: Record<string, string | string[] | undefined>): { code?: number; message?: string } {
  const s = h['grpc-status'];
  const v = (Array.isArray(s) ? s[0] : s)?.trim();
  const code = v && /^\d{1,10}$/.test(v) ? Number(v) : undefined;
  const message = decodeGrpcMessage(h['grpc-message']);
  return { ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}) };
}

/**
 * Reads one gRPC-Web call from the bytes the proxy sees: request body, response head, response body (all optional,
 * any chunking). HTTP content-encodings of the response (gzip / br / deflate) are decoded streaming, bounded.
 */
export class GrpcWebRecorder {
  private req?: { feed: (b: Buffer) => void; end: () => void };
  private res?: { feed: (b: Buffer) => void; end: () => void };
  private decoded = 0;
  private stoppedAll = false;
  private zlibStream?: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress;
  private endedRes = false;
  private resolveDone?: () => void;
  /** Resolves when the response has been read to its end (or reading stopped). */
  readonly done = new Promise<void>((r) => (this.resolveDone = r));

  /** Stop all reading now (the call is forgotten / aborted): decoders destroyed, later bytes ignored. */
  stop(): void {
    this.stoppedAll = true;
    this.zlibStream?.removeAllListeners('data');
    this.zlibStream?.destroy();
    this.resolveDone?.();
  }

  constructor(
    private readonly variant: GrpcWebVariant,
    private readonly o: {
      onMessage: (dir: 'send' | 'receive', m: GrpcWireMessage) => void;
      onTrailers: (t: Record<string, string | string[]>) => void;
      onProblem: (text: string) => void;
      compressedKeep: number;
    },
  ) {}

  requestData(b: Buffer): void {
    if (this.stoppedAll) return;
    (this.req ??= this.reader('send', this.variant)).feed(b);
  }

  requestEnd(): void {
    this.req?.end();
  }

  /** The response head: its own variant (the content-type it carries) and HTTP content-encoding. */
  responseHead(headers: Record<string, string | string[]>): void {
    const variant = grpcWebVariant(headers['content-type']) ?? this.variant;
    const enc = String(headers['content-encoding'] ?? '').trim().toLowerCase();
    const r = this.reader('receive', variant);
    if (!enc || enc === 'identity') {
      this.res = r;
      return;
    }
    const opts = { chunkSize: 64 * 1024 };
    const z = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip(opts) : enc === 'deflate' ? zlib.createInflate(opts) : enc === 'br' ? zlib.createBrotliDecompress(opts) : undefined;
    if (!z) {
      this.o.onProblem(`The response body is ${enc}-encoded; its gRPC-Web frames were not read.`);
      this.res = { feed: () => undefined, end: () => this.resolveDone?.() };
      return;
    }
    this.zlibStream = z;
    const stopDecoding = () => {
      z.removeAllListeners('data');
      z.destroy();
      this.resolveDone?.();
    };
    z.on('data', (d: Buffer) => {
      if (this.stoppedAll) return stopDecoding();
      const room = GRPC_WEB_DECODE_CAP_BYTES - this.decoded;
      this.decoded += d.length;
      r.feed(room < d.length ? d.subarray(0, Math.max(0, room)) : d);
      if (this.decoded >= GRPC_WEB_DECODE_CAP_BYTES) {
        this.o.onProblem(`Only the first ${GRPC_WEB_DECODE_CAP_BYTES / 1024 / 1024} MB of the decoded response were read.`);
        return stopDecoding();
      }
      if (r.stopped()) stopDecoding(); // the reader has what it keeps: no more decoding work
    });
    z.on('error', () => {
      this.o.onProblem(`The response body could not be ${enc}-decoded.`);
      this.resolveDone?.();
    });
    z.on('end', () => {
      r.end();
      this.resolveDone?.();
    });
    this.res = { feed: (b) => void (z.destroyed || this.stoppedAll || z.write(b)), end: () => void (z.destroyed ? this.resolveDone?.() : z.end()) };
  }

  responseData(b: Buffer): void {
    if (this.stoppedAll) return;
    (this.res ??= this.reader('receive', this.variant)).feed(b);
  }

  responseEnd(): void {
    if (this.endedRes) return;
    this.endedRes = true;
    if (this.res) this.res.end();
    if (!this.zlibStream || this.zlibStream.destroyed) this.resolveDone?.();
  }

  private reader(dir: 'send' | 'receive', variant: GrpcWebVariant): { feed: (b: Buffer) => void; end: () => void; stopped: () => boolean } {
    const bad = (why: string) => this.o.onProblem(`gRPC-Web ${dir === 'send' ? 'request' : 'response'}: ${why}; its remaining frames were not read.`);
    const frames = new GrpcWebFrameParser({
      onMessage: (m) => this.o.onMessage(dir, m),
      onTrailers: (raw) => {
        if (dir === 'receive') this.o.onTrailers(parseGrpcWebTrailers(raw));
      },
      onBad: bad,
      compressedKeep: this.o.compressedKeep,
    });
    if (variant === 'binary') return { feed: (b) => frames.stopped || frames.push(b), end: () => frames.end(), stopped: () => frames.stopped };
    const b64 = new Base64Stream((b) => frames.push(b), bad);
    return {
      feed: (b) => frames.stopped || b64.push(b),
      end: () => {
        b64.end();
        frames.end();
      },
      stopped: () => frames.stopped,
    };
  }
}

/**
 * A trailer's value for the wire, one character per byte: as it was read (latin1), or UTF-8 when it has other characters
 * (never the low byte of each, which can be a line break; Node refuses them in a header). No control characters.
 */
export function grpcWebTrailerValue(v: string): string {
  const s = cleanMetadataValue(v);
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\xff]/.test(s) ? Buffer.from(s, 'utf8').toString('latin1') : s;
}

/** The trailer frame's payload for these trailers: one `name: value` line per value. */
export function grpcWebTrailerPayload(trailers: Record<string, string | string[] | undefined>): Buffer {
  const lines = Object.entries(trailers).flatMap(([k, v]) => (v === undefined ? [] : Array.isArray(v) ? v : [v]).map((x) => `${k.toLowerCase()}: ${grpcWebTrailerValue(String(x))}\r\n`));
  return Buffer.from(lines.join(''), 'latin1');
}

/**
 * A gRPC-Web answer body (grpcMock): message frames (uncompressed), then the trailer frame with the status and the
 * custom trailers; base64 for the `-text` variant.
 */
export function grpcWebBody(variant: GrpcWebVariant, messages: Buffer[], code: number, message: string | undefined, trailers: Record<string, string>): Buffer {
  const t = grpcWebTrailerPayload({ 'grpc-status': String(code), ...(message ? { 'grpc-message': encodeGrpcMessage(message) } : {}), ...trailers });
  const head = Buffer.alloc(5);
  head[0] = 0x80;
  head.writeUInt32BE(t.length, 1);
  const body = Buffer.concat([...messages.map((m) => frameMessage(m)), head, t]);
  return variant === 'text' ? Buffer.from(body.toString('base64'), 'latin1') : body;
}

/** The response content-type for a variant (with +proto like grpc-web clients send). */
export function grpcWebContentType(variant: GrpcWebVariant): string {
  return variant === 'text' ? 'application/grpc-web-text+proto' : 'application/grpc-web+proto';
}

/** Headers a browser needs to read a gRPC-Web answer cross-origin (the status lives in headers for trailers-only). */
export const GRPC_WEB_EXPOSE_HEADERS = 'grpc-status, grpc-message, grpc-status-details-bin';
