// Replaying recorded WebSocket / SSE exchanges (CONTRACTS §14.5). Pure helpers: the timing plan and payloads; the
// proxy (intercept-proxy.ts) does the I/O.
import type { Frame } from './types';

/** Gaps between replayed frames are kept, up to this (a recording paused for minutes replays in seconds). */
export { MAX_REPLAY_GAP_MS } from './grpc-meta';
export { wsScript, type TimedStep, type WsScript } from './ws-script';
import { frameGap, type TimedStep } from './ws-script';
/** A redacted binary frame (no payload kept) is replayed as this many zero bytes at most (its recorded size). */
export const REDACTED_BINARY_MAX = 64 * 1024;

/** One SSE event in wire format (`event:` / `id:` / `data:` lines, blank line). */
export function sseEventText(f: Frame): string {
  let out = '';
  if (f.event !== undefined && f.event !== '') out += `event: ${f.event.replace(/[\r\n]/g, ' ')}\n`;
  if (f.id !== undefined) out += `id: ${f.id.replace(/[\r\n]/g, ' ')}\n`;
  for (const line of (f.text ?? '').split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  return `${out}\n`;
}

/** SSE: the recorded events, the first at once, then the recorded gaps (≤ 5 s, negative clamped). */
export function sseSchedule(frames: readonly Frame[] | undefined): TimedStep[] {
  const out: TimedStep[] = [];
  let prev: number | undefined;
  for (const f of frames ?? []) {
    if (!f || f.kind !== 'event') continue;
    out.push({ delayMs: out.length ? frameGap(prev, f.at) : 0, frame: f });
    prev = f.at;
  }
  return out;
}

/** The whole recorded stream as one body (when it can't be streamed in time). */
export function sseBody(frames: readonly Frame[] | undefined): string {
  return sseSchedule(frames)
    .map((s) => sseEventText(s.frame))
    .join('');
}

/** The payload to send for a recorded frame (text, base64, or zeros of the recorded size when redacted). */
export function framePayload(f: Frame): { data: Buffer | string; binary: boolean } {
  if (f.kind === 'text' || f.kind === 'event') return { data: f.text ?? '', binary: false };
  if (f.base64 !== undefined) return { data: Buffer.from(f.base64, 'base64'), binary: true };
  if (f.text !== undefined) return { data: Buffer.from(f.text, 'utf8'), binary: f.kind === 'binary' };
  return { data: Buffer.alloc(Math.min(Math.max(0, f.size | 0), REDACTED_BINARY_MAX)), binary: true };
}
