// A recorded WebSocket as the script of its server: for replays (CONTRACTS §14.5) and for "Mock this" (§27.1). Pure and free
// of Node APIs (rules.ts imports it, and the webview bundles that).
import { MAX_REPLAY_GAP_MS } from './grpc-meta';
import type { Frame } from './types';

/** The recorded time between two frames, 0–MAX_REPLAY_GAP_MS. */
export const frameGap = (from: number | undefined, to: number | undefined): number => {
  if (from === undefined || to === undefined || !Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.min(MAX_REPLAY_GAP_MS, Math.max(0, to - from));
};

export interface TimedStep {
  /** Wait this long after the previous step (ms, 0–MAX_REPLAY_GAP_MS). */
  delayMs: number;
  frame: Frame;
}

export interface WsScript {
  /** Server frames sent after the upgrade, before the app's first message. */
  opening: TimedStep[];
  /** asks[k]: the app's k-th message (0-based). */
  asks: Frame[];
  /** replies[k]: server frames that followed the app's k-th message in the recording. */
  replies: TimedStep[][];
}

const isClientMessage = (f: Frame) => f.dir === 'send' && (f.kind === 'text' || f.kind === 'binary');

/**
 * WebSocket: the server side of the recording keyed to the app's messages (by order, not content). The first
 * server frame of a reply waits as long after the app's message as it did in the recording; later frames keep their
 * gaps (all ≤ 5 s). Frames after the server's close are dropped; the app's own pings / pongs / close are not keys.
 */
export function wsScript(frames: readonly Frame[] | undefined): WsScript {
  const script: WsScript = { opening: [], asks: [], replies: [] };
  let current = script.opening;
  let anchor: number | undefined;
  for (const f of frames ?? []) {
    if (!f || typeof f !== 'object') continue;
    // CONTRACTS §26.6: what the app never sent (sent from the panel) starts no turn, what it never got isn't played.
    if ((f.dir === 'send' && f.injected) || (f.dir === 'receive' && f.dropped)) continue;
    if (isClientMessage(f)) {
      current = [];
      script.asks.push(f);
      script.replies.push(current);
      anchor = f.at;
      continue;
    }
    if (f.dir !== 'receive') continue;
    const delayMs = current === script.opening && current.length === 0 ? 0 : frameGap(anchor, f.at);
    current.push({ delayMs, frame: f });
    anchor = f.at;
    if (f.kind === 'close') break;
  }
  return script;
}
