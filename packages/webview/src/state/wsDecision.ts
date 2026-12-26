/**
 * CONTRACTS §26.6: what the user decided about a held WebSocket message, until the host answers. The next message is held
 * in the same phase, so the decision remembers which message it was for.
 */
import type { Exchange, Frame, WsPause } from '../protocol';

export interface WsDecision {
  /** `wsPauseKey` of the message that was on screen. */
  key: string;
  act: 'edit' | 'go' | 'drop';
  /** How many frames the connection had when it was decided: the message is recorded after them. */
  seen: number;
}

export const wsPauseKey = (p: Pick<WsPause, 'dir' | 'index'>): string => `${p.dir}:${p.index}`;

/** The key of the message held on `ex` now. */
export const heldKey = (ex: Exchange | undefined): string | undefined => ex?.wsPause && wsPauseKey(ex.wsPause);

export const framesSeen = (ex: Exchange): number => (ex.framesDropped ?? 0) + (ex.frames?.length ?? 0);

export const tooLateText = (act: WsDecision['act']): string =>
  `That message had already gone on${act === 'go' ? '.' : act === 'edit' ? ", so your change wasn't used." : ", so it wasn't dropped."}`;

const isMessage = (f: Frame) => (f.kind === 'text' || f.kind === 'binary') && !f.injected;

/**
 * The message went on by itself before the decision reached the proxy: it is recorded, but not as it was decided. False
 * when that can't be told (no longer among the frames the panel gets). "Unchanged" ends the same either way.
 */
export function wentOnBefore(ex: Exchange, d: WsDecision): boolean {
  if (d.act === 'go') return false;
  const from = d.seen - (ex.framesDropped ?? 0);
  if (from < 0) return false;
  const dir = d.key.slice(0, d.key.indexOf(':'));
  const f = ex.frames?.slice(from).find((x) => x.dir === dir && isMessage(x));
  return !!f && !f.dropped && !(d.act === 'edit' && f.edited);
}
