/**
 * HAR 1.2 export of recorded exchanges (CONTRACTS §8 `export_har`), redacted per setting, written
 * under `<project>/.dart_tool/flutter_intercept/exports/<timestamp>.har`. Pure except `writeHar`.
 *
 * CONTRACTS §16.4: gRPC calls are entries too (`httpVersion` HTTP/2) with `_grpc`: the call info, trailers and one item
 * per message `{type, time, size, sizeUnknown?, compressed?, truncated?, dropped?, edited?, data (base64), json?}`. Redacted, a message never carries
 * its bytes: `json` (schema-decoded, secret-named fields "[redacted]") when the injected decoder can decode it, else
 * `data: "[binary N bytes]"`; metadata is redacted like headers, and custom `-bin` metadata is always "[redacted]".
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Body, Exchange, Frame } from '@flutter-intercept/proxy';
import { Headers, ownHeaderEntries, redactBody, redactFrameText, redactGrpcMetadata, redactHeaders, redactMockFrameText, redactSecretValues, redactText, redactUrl } from './redact';
import { isWsMocked } from './shared';
import { redactJsonValue } from './samples';
import { agentState } from './shared';
import { realPath, samePath } from '../source/paths';

/** Decoded JSON per `message` frame of a gRPC exchange (frame order; undefined = not decodable). */
export type HarGrpcDecoder = (e: Exchange) => (unknown | undefined)[];

export interface HarOptions {
  redact: boolean;
  creatorVersion?: string;
  /** CONTRACTS §16.4: schema decoding for gRPC messages (src/grpc/service.ts). */
  grpcDecode?: HarGrpcDecoder;
}

/** opened/har.ts reads it. */
const TRUNCATED = 'body truncated by Flutter Intercept (size cap)';

type NV = { name: string; value: string };

function headerList(h: Headers | undefined): NV[] {
  const out: NV[] = [];
  for (const [name, v] of ownHeaderEntries(h)) for (const value of Array.isArray(v) ? v : [v]) out.push({ name, value });
  return out;
}

function headerValue(h: Headers | undefined, name: string): string | undefined {
  for (const [k, v] of ownHeaderEntries(h)) if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
  return undefined;
}

function queryList(url: string): NV[] {
  try {
    const out: NV[] = [];
    new URL(url).searchParams.forEach((value, name) => out.push({ name, value }));
    return out;
  } catch {
    return [];
  }
}

function bodyBytes(b: Body | undefined): number {
  if (!b) return 0;
  return b.encoding === 'base64' ? Buffer.from(b.text, 'base64').length : Buffer.byteLength(b.text, 'utf8');
}

/** The HAR `text` + `encoding` of a body (CONTRACTS §14.6: a binary multipart body is written parsed and redacted). */
function bodyText(b: Body, headers: Headers | undefined, redact: boolean): { text: string; encoding?: 'base64' } {
  if (!redact) return { text: b.text, ...(b.encoding === 'base64' ? { encoding: 'base64' as const } : {}) };
  const r = redactBody(b, headers);
  return { text: r.text, ...(r.encoding === 'base64' ? { encoding: 'base64' as const } : {}) };
}

/** REVIEW-5 #7: an ISO time for HAR even when `ms` is not a valid date (imported entries); epoch 0 then. */
function isoTime(ms: number): string {
  const d = new Date(Number.isFinite(ms) ? ms : 0);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

const finiteOr = (v: number | undefined, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

const ms = (v: number | undefined): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

/**
 * CONTRACTS §13.2: `Exchange.timings` → HAR `timings`. `blocked` = requestMs + pausedMs + delayMs, `dns`, `connect`
 * (TCP + TLS, as HAR defines it), `ssl`, `send`, `wait`, `receive`. The optional phases are -1 when unknown or not
 * applicable (a reused connection); `send` / `wait` / `receive` are required non-negative by HAR 1.2, so unknown is 0
 * there. Without timings (older recordings) the whole duration counts as `wait`.
 */
export function harTimings(e: Pick<Exchange, 'timings' | 'durationMs'>): Record<string, number> {
  const t = e.timings;
  if (!t) return { send: 0, wait: Math.max(0, finiteOr(e.durationMs, 0)), receive: 0 };
  const sum = (...vs: (number | undefined)[]): number => {
    const known = vs.map(ms).filter((v): v is number => v !== undefined);
    return known.length ? known.reduce((a, b) => a + b, 0) : -1;
  };
  const tls = t.reused ? undefined : ms(t.tlsMs);
  return {
    blocked: sum(t.requestMs, t.pausedMs, t.delayMs),
    dns: t.reused ? -1 : (ms(t.dnsMs) ?? -1),
    connect: t.reused ? -1 : sum(t.connectMs, tls),
    ssl: tls ?? -1,
    send: ms(t.sendMs) ?? 0,
    wait: ms(t.waitMs) ?? 0,
    receive: ms(t.receiveMs) ?? 0,
  };
}

/** `size` = the whole message's. Left out where redaction changed a text that is complete: a reader would take it for a cut one. */
const sizeOf = (f: Frame, shown: string) => (f.text === undefined || f.truncated || shown === f.text ? { size: f.size } : {});

/** What was done to a message here (CONTRACTS §17.2, §26.6); opened/streams.ts reads it, so one never delivered doesn't look like the others. */
const marksOf = (f: Frame) => ({ ...(f.dropped ? { dropped: true } : {}), ...(f.edited ? { edited: true } : {}) });

const OPCODES: Record<string, number> = { text: 1, binary: 2, close: 8, ping: 9, pong: 10 };

/**
 * CONTRACTS §11: WebSocket frames as Chrome's `_webSocketMessages`, SSE events as `_eventSourceMessages`
 * (time in seconds, redacted like get_frames).
 */
function frameFields(e: Exchange, redact: boolean): Record<string, unknown> {
  if (!e.kind || !e.frames?.length || e.kind === 'grpc') return {};
  const text = (t: string | undefined) => (t === undefined ? '' : redact ? redactFrameText(t) : t);
  const mocked = redact && isWsMocked(e);
  if (e.kind === 'websocket') {
    return {
      _webSocketMessages: e.frames.map((f) => {
        // Redacted: binary summarised like get_frames (REVIEW-5 #17).
        const bytes = f.base64 !== undefined && f.text === undefined;
        const data = bytes ? (redact ? `[binary ${f.size} bytes]` : f.base64!) : mocked && f.dir === 'receive' && f.text !== undefined ? redactMockFrameText(f.text) : text(f.text);
        return {
          type: f.dir,
          time: finiteOr(f.at, 0) / 1000,
          opcode: OPCODES[f.kind] ?? 1,
          data,
          // opcode 2 says it; a ping's or pong's data are mostly text
          ...(bytes && !redact && (f.kind === 'ping' || f.kind === 'pong') ? { encoding: 'base64' } : {}),
          ...sizeOf(f, data),
          ...(f.closeCode !== undefined ? { closeCode: f.closeCode } : {}),
          ...(f.injected ? { injected: true } : {}),
          ...marksOf(f),
        };
      }),
    };
  }
  return {
    _eventSourceMessages: e.frames.map((f) => {
      const data = text(f.text);
      return {
        time: finiteOr(f.at, 0) / 1000,
        eventName: f.event ?? 'message',
        eventId: f.id === undefined ? '' : redact ? redactSecretValues(f.id, true) : f.id,
        data,
        ...sizeOf(f, data),
        ...(f.closeCode !== undefined ? { closeCode: f.closeCode } : {}),
      };
    }),
  };
}

/** CONTRACTS §16.4: the `_grpc` field of a gRPC entry. */
function grpcFields(e: Exchange, opts: HarOptions): Record<string, unknown> {
  if (e.kind !== 'grpc') return {};
  const r = opts.redact;
  let decoded: (unknown | undefined)[] = [];
  if (opts.grpcDecode) {
    try {
      decoded = opts.grpcDecode(e);
    } catch {
      decoded = [];
    }
  }
  const info = e.grpc;
  const messages: Record<string, unknown>[] = [];
  let n = 0;
  for (const f of e.frames ?? []) {
    if (f.kind !== 'message') continue;
    const json = decoded[n++];
    const item: Record<string, unknown> = {
      type: f.dir,
      time: finiteOr(f.at, 0) / 1000,
      size: f.size,
      ...(f.sizeUnknown ? { sizeUnknown: true } : {}),
      ...(f.compressed ? { compressed: true } : {}),
      ...(f.truncated ? { truncated: true } : {}),
      ...marksOf(f),
    };
    if (r) {
      if (json !== undefined) item.json = redactJsonValue(json);
      else item.data = `[binary ${f.size} bytes]`;
    } else {
      if (f.base64 !== undefined) item.data = f.base64;
      if (json !== undefined) item.json = json;
    }
    messages.push(item);
  }
  const trailers = r ? redactGrpcMetadata(e.responseTrailers) : e.responseTrailers;
  return {
    _grpc: {
      ...(info
        ? {
            service: info.service,
            method: info.method,
            ...(info.web ? { web: info.web } : {}),
            ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
            ...(info.statusMessage !== undefined ? { statusMessage: r ? redactText(info.statusMessage) : info.statusMessage } : {}),
            ...(info.trailersOnly ? { trailersOnly: true } : {}),
            ...(info.requestEncoding ? { requestEncoding: info.requestEncoding } : {}),
            ...(info.responseEncoding ? { responseEncoding: info.responseEncoding } : {}),
            messagesSent: info.messagesSent,
            messagesReceived: info.messagesReceived,
            ...(info.deadlineMs !== undefined ? { deadlineMs: info.deadlineMs } : {}),
          }
        : {}),
      trailers: headerList(trailers),
      messages,
      ...(e.framesDropped ? { messagesDropped: e.framesDropped } : {}),
    },
  };
}

export function buildHar(exchanges: Exchange[], opts: HarOptions): Record<string, unknown> {
  const r = opts.redact;
  const entries = [...exchanges]
    .sort((a, b) => finiteOr(a.startedAt, 0) - finiteOr(b.startedAt, 0))
    .map((e) => {
      const url = r ? redactUrl(e.url) : e.url;
      const grpc = e.kind === 'grpc';
      const redactH = grpc ? redactGrpcMetadata : redactHeaders;
      const reqHeaders = r ? redactH(e.requestHeaders) : e.requestHeaders;
      const resHeaders = r ? redactH(e.responseHeaders) : e.responseHeaders;
      const httpVersion = grpc ? 'HTTP/2' : 'HTTP/1.1';
      const reqMime = headerValue(e.requestHeaders, 'content-type') ?? 'application/octet-stream';
      const resMime = headerValue(e.responseHeaders, 'content-type') ?? '';
      const time = Math.max(0, finiteOr(e.durationMs, 0));
      const entry: Record<string, unknown> = {
        startedDateTime: isoTime(e.startedAt),
        time,
        request: {
          method: e.method,
          url,
          httpVersion,
          cookies: [],
          headers: headerList(reqHeaders),
          queryString: queryList(url),
          headersSize: -1,
          bodySize: e.requestBody ? bodyBytes(e.requestBody) : 0,
          ...(e.requestBody
            ? {
                postData: {
                  mimeType: reqMime,
                  ...bodyText(e.requestBody, e.requestHeaders, r),
                  ...(e.requestBody.truncated ? { comment: TRUNCATED } : {}),
                },
              }
            : {}),
        },
        response: {
          status: e.status ?? 0,
          statusText: '',
          httpVersion,
          cookies: [],
          headers: headerList(resHeaders),
          content: {
            size: bodyBytes(e.responseBody),
            mimeType: resMime,
            ...(e.responseBody
              ? bodyText(e.responseBody, e.responseHeaders, r)
              : {}),
            ...(e.responseBody?.truncated ? { comment: TRUNCATED } : {}),
          },
          redirectURL: headerValue(resHeaders, 'location') ?? '',
          headersSize: -1,
          bodySize: e.responseBody ? bodyBytes(e.responseBody) : -1,
        },
        cache: {},
        timings: harTimings(e),
        ...(e.timings?.reused ? { _reusedConnection: true } : {}),
        _state: agentState(e),
        ...(e.matchedRuleId ? { _matchedRuleId: e.matchedRuleId } : {}),
        ...(e.error ? { _error: r ? redactText(e.error) : e.error } : {}),
        ...(e.framesDropped ? { _framesDropped: e.framesDropped } : {}),
        ...(e.graphql ? { _graphql: { ...e.graphql } } : {}),
        ...(e.captured ? { _captured: e.captured } : {}),
        // CONTRACTS §26.5: often a path, which may end in a token
        ...(e.screen ? { _screen: r ? redactText(redactUrl(e.screen)) : e.screen } : {}),
        // CONTRACTS §19.4
        ...(e.notes?.length ? { _notes: e.notes.map((n) => (r ? redactText(String(n)) : String(n))) } : {}),
        // CONTRACTS §20.2
        ...(e.learnedPassthrough ? { _learnedPassthrough: { reason: e.learnedPassthrough.reason, host: e.learnedPassthrough.host, port: e.learnedPassthrough.port } } : {}),
        // CONTRACTS §20.7
        ...(e.needsClientCertificate ? { _needsClientCertificate: { host: e.needsClientCertificate.host, port: e.needsClientCertificate.port } } : {}),
        ...frameFields(e, r),
        ...grpcFields(e, opts),
      };
      return entry;
    });
  return {
    log: {
      version: '1.2',
      creator: { name: 'Flutter Intercept', version: opts.creatorVersion ?? '0' },
      pages: [],
      entries,
      comment: r ? 'Secrets redacted (flutterIntercept.agent.redactSecrets).' : 'Not redacted.',
    },
  };
}

export const EXPORT_DIR = path.join('.dart_tool', 'flutter_intercept', 'exports');

/**
 * REVIEW-6 #9: `<root>/<rel>` as a real directory INSIDE the project: every existing component is `lstat`ed (a
 * symlink or a non-directory is refused, so a repo can't point `.dart_tool/…` at a tracked or synced folder) and
 * realpath-checked; missing ones are created one at a time (never `recursive`). Returns the real path.
 */
export async function ensureDirInside(root: string, rel: string): Promise<string> {
  const realRoot = await realPath(root);
  let cur = realRoot;
  for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
    if (seg === '.' || seg === '..') throw new Error(`refusing to write outside the project (${rel})`);
    const next = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(next);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      try {
        await fs.promises.mkdir(next);
      } catch (m) {
        if ((m as NodeJS.ErrnoException).code !== 'EEXIST') throw m;
      }
      st = await fs.promises.lstat(next);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing to write into ${path.relative(realRoot, next) || seg}: it is ${st.isSymbolicLink() ? 'a symbolic link' : 'not a folder'} (it must stay inside the project)`);
    }
    const real = await realPath(next);
    if (!samePath(real, next)) throw new Error(`refusing to write into ${path.relative(realRoot, next)}: it resolves outside the project`);
    cur = next;
  }
  return cur;
}

/** Writes `har` to `<projectRoot>/.dart_tool/flutter_intercept/exports/<timestamp>.har`; returns the path. */
export async function writeHar(projectRoot: string, har: Record<string, unknown>, now: Date = new Date()): Promise<string> {
  return writeExportFile(projectRoot, JSON.stringify(har, null, 2), '.har', now);
}

/**
 * CONTRACTS §13.8: writes `text` to `<projectRoot>/.dart_tool/flutter_intercept/exports/<timestamp><ext>` (e.g.
 * `.openapi.json`) with the same safe-directory checks as `writeHar`; never replaces an existing file. Returns the path.
 */
export async function writeExportFile(projectRoot: string, text: string, ext: string, now: Date = new Date()): Promise<string> {
  if (!/^(\.[a-z0-9_]+)+$/i.test(ext)) throw new Error(`unexpected export file extension ${JSON.stringify(ext)}`);
  const dir = await ensureDirInside(projectRoot, EXPORT_DIR);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${stamp}${ext}` : `${stamp}-${n}${ext}`;
    try {
      // `wx`: never follows or replaces an existing entry (file or symlink planted in the folder).
      await fs.promises.writeFile(path.join(dir, name), text, { encoding: 'utf8', flag: 'wx' });
      // Reported under the project path as given (every component below it was checked to be a real folder).
      return path.join(projectRoot, EXPORT_DIR, name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 1000) throw e;
    }
  }
}
