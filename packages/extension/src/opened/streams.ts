/**
 * WebSocket messages, SSE events and gRPC calls in a HAR (CONTRACTS §26.7, §11, §16.4): Chrome's `_webSocketMessages` and
 * `_eventSourceMessages` (also written by other tools and by our own export) and our `_grpc`. Same limits as live frames.
 * `size`, `closeCode`, `encoding: "base64"` (a ping's or pong's bytes) and the marks `dropped`, `edited`, `injected` on a message
 * are read where a file has them; Chrome's don't.
 */
import type { Exchange, Frame, GrpcInfo } from '@flutter-intercept/proxy';
import { capFrames, FRAME_PAYLOAD_CAP, MAX_EVENT_ID_CHARS, MAX_EVENT_NAME_CHARS, MAX_RECORDED_FRAMES } from '../recordings/frames';
import { amountOf, base64Bytes, countOf, headersOf, isObj, lineOf, listOf, textOf, utf8Prefix, type Obj } from './values';

/** What our redacted export writes in place of a binary message (agent/har.ts). */
const BINARY_LEFT_OUT = /^\[binary (\d{1,15}) bytes\]$/;
const WS_KIND: Record<number, Frame['kind']> = { 0: 'text', 1: 'text', 2: 'binary', 8: 'close', 9: 'ping', 10: 'pong' };
/** Epoch seconds are far below this, epoch milliseconds far above. */
const SECONDS_BELOW = 1e11;

type Streams = Pick<Exchange, 'frames' | 'framesDropped'>;

function timeOf(v: unknown, fallback: number): number {
  const t = amountOf(v, 1e14);
  return t === undefined ? fallback : t < SECONDS_BELOW ? Math.round(t * 1000) : Math.round(t);
}

/** `text` / `size` / `truncated` of a text payload, ≤ 64 KB as live frames. `size`: what the file says it was. */
function textPayload(f: Frame, data: string, size: number | undefined): Frame {
  const bytes = Buffer.byteLength(data, 'utf8');
  f.size = Math.max(bytes, size ?? 0);
  if (bytes > FRAME_PAYLOAD_CAP) f.text = utf8Prefix(Buffer.from(data.slice(0, FRAME_PAYLOAD_CAP), 'utf8'), FRAME_PAYLOAD_CAP) ?? '';
  else if (data) f.text = data;
  // a close frame's size counts its code (2 bytes) too
  if (f.size > Math.min(bytes, FRAME_PAYLOAD_CAP) + (f.kind === 'close' ? 2 : 0)) f.truncated = true;
  return f;
}

/** What happened to a message here (§17.2, §26.6): one that was never delivered must not look like the others. */
function marks(f: Frame, m: Obj): void {
  if (m.dropped === true) f.dropped = true;
  if (m.edited === true) f.edited = true;
}

function binaryPayload(f: Frame, data: string, size: number | undefined): Frame {
  const left = BINARY_LEFT_OUT.exec(data);
  const bytes = left ? undefined : base64Bytes(data);
  if (!left && !bytes) return textPayload(f.kind === 'binary' ? { ...f, kind: 'text' } : f, data, size); // no base64 after all: shown as it is
  const kept = bytes?.subarray(0, FRAME_PAYLOAD_CAP);
  f.size = Math.max(bytes?.length ?? 0, size ?? 0, left ? Number(left[1]) : 0);
  if (kept?.length) f.base64 = kept.toString('base64');
  if (f.size > (kept?.length ?? 0)) f.truncated = true;
  return f;
}

/** The newest frames the panel keeps; `dropped`: how many the file says were already gone. */
function capped(raw: unknown[], dropped: number, read: (item: Obj) => Frame | undefined): Streams {
  const frames: Frame[] = [];
  const from = Math.max(0, raw.length - MAX_RECORDED_FRAMES);
  for (let i = from; i < raw.length; i++) {
    const item = raw[i];
    const f = isObj(item) ? read(item) : undefined;
    if (f) frames.push(f);
  }
  const c = capFrames(frames, dropped + from);
  return { frames: c.frames, ...(c.dropped ? { framesDropped: c.dropped } : {}) };
}

export function webSocketFrames(messages: unknown, dropped: number, startedAt: number): Streams {
  return capped(listOf(messages), dropped, (m) => {
    const kind = m.opcode === undefined ? 'text' : WS_KIND[m.opcode as number];
    if (!kind || (m.type !== 'send' && m.type !== 'receive')) return undefined;
    const f: Frame = { dir: m.type, at: timeOf(m.time, startedAt), kind, size: 0 };
    if (kind === 'close' && Number.isInteger(m.closeCode) && (m.closeCode as number) >= 1000 && (m.closeCode as number) <= 4999) f.closeCode = m.closeCode as number;
    const data = typeof m.data === 'string' ? m.data : '';
    const size = countOf(m.size);
    marks(f, m);
    if (m.injected === true) f.injected = true;
    // the bytes of a ping or pong that are no text; redacted, "[binary N bytes]" of N bytes
    const control = (kind === 'ping' || kind === 'pong') && (m.encoding === 'base64' || (size !== undefined && BINARY_LEFT_OUT.exec(data)?.[1] === String(size)));
    return kind === 'binary' || control ? binaryPayload(f, data, size) : textPayload(f, data, size);
  });
}

export function eventFrames(messages: unknown, dropped: number, startedAt: number): Streams {
  return capped(listOf(messages), dropped, (m) => {
    const f: Frame = { dir: 'receive', at: timeOf(m.time, startedAt), kind: 'event', size: 0 };
    const name = lineOf(m.eventName, MAX_EVENT_NAME_CHARS);
    const id = lineOf(m.eventId, MAX_EVENT_ID_CHARS);
    if (name && name !== 'message') f.event = name;
    if (id) f.id = id;
    textPayload(f, typeof m.data === 'string' ? m.data : '', countOf(m.size));
    f.text ??= ''; // an event always has its data, also an empty one
    return f;
  });
}

const GRPC_PATH = /\/([^/?#]{1,500})\/([^/?#]{1,500})(?:[?#]|$)/;

/** Our own `_grpc`: call, trailers and messages. Undefined when it names no call. */
export function grpcFields(v: unknown, url: string, startedAt: number): Pick<Exchange, 'grpc' | 'responseTrailers' | 'frames' | 'framesDropped'> | undefined {
  if (!isObj(v)) return undefined;
  const path = GRPC_PATH.exec(url);
  const service = lineOf(v.service, 500) ?? path?.[1];
  const method = lineOf(v.method, 500) ?? path?.[2];
  if (!service || !method) return undefined;
  const code = countOf(v.statusCode);
  const message = textOf(v.statusMessage, 4096);
  const streams = capped(listOf(v.messages), countOf(v.messagesDropped) ?? 0, (m) => {
    if (m.type !== 'send' && m.type !== 'receive') return undefined;
    const f: Frame = { dir: m.type, at: timeOf(m.time, startedAt), kind: 'message', size: 0 };
    const data = typeof m.data === 'string' ? m.data : '';
    const bytes = BINARY_LEFT_OUT.test(data) ? undefined : base64Bytes(data);
    const kept = bytes?.subarray(0, FRAME_PAYLOAD_CAP);
    const size = countOf(m.size) ?? 0;
    // `sizeUnknown` (§16.8): the size is the compressed one, which can be below what was unpacked
    f.size = m.sizeUnknown === true ? size : Math.max(bytes?.length ?? 0, size);
    if (m.sizeUnknown === true) f.sizeUnknown = true;
    marks(f, m);
    if (kept?.length) f.base64 = kept.toString('base64');
    if (m.compressed === true) f.compressed = true;
    if (m.truncated === true || f.size > (kept?.length ?? 0)) f.truncated = true;
    return f;
  });
  const seen = (dir: Frame['dir']) => (streams.frames ?? []).filter((f) => f.dir === dir).length;
  const requestEncoding = lineOf(v.requestEncoding, 100);
  const responseEncoding = lineOf(v.responseEncoding, 100);
  const deadlineMs = amountOf(v.deadlineMs);
  const grpc: GrpcInfo = {
    service,
    method,
    ...(code !== undefined ? { statusCode: code } : {}),
    ...(message !== undefined ? { statusMessage: message } : {}),
    ...(v.trailersOnly === true ? { trailersOnly: true } : {}),
    ...(requestEncoding ? { requestEncoding } : {}),
    ...(responseEncoding ? { responseEncoding } : {}),
    messagesSent: countOf(v.messagesSent) ?? seen('send'),
    messagesReceived: countOf(v.messagesReceived) ?? seen('receive'),
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    ...(v.web === 'binary' || v.web === 'text' ? { web: v.web } : {}),
  };
  const trailers = headersOf(v.trailers);
  return { grpc, ...(Object.keys(trailers).length ? { responseTrailers: trailers } : {}), ...streams };
}
