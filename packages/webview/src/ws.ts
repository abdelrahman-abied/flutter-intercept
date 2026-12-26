/**
 * WebSocket messages the user sends, holds and edits (CONTRACTS §26.6). Pure. What is a message, and which rule pauses one,
 * says the proxy's own rules module: the proxy checks again whatever is sent.
 */
import { pausesWebSocketMessages, wsEditProblem, wsOutgoingProblem } from '@flutter-intercept/proxy/rules';
import type { Exchange, WsEdit, WsPause } from './protocol';
import { isOpenedId } from './state/insight';

/** A URL pattern that is about WebSockets: a breakpoint with one pauses messages, any other leaves them alone. */
export const isWsPattern = (url: string): boolean => pausesWebSocketMessages({ match: { url }, action: { kind: 'breakpoint', phase: 'both' } });

export type WsMode = 'text' | 'base64';

/** What is typed in "Send a message": kept while the panel lives, also for the connection the app opens next. */
export interface WsDraft { open: boolean; to: 'server' | 'app'; mode: WsMode; text: string }
export const NO_WS_DRAFT: WsDraft = { open: false, to: 'server', mode: 'text', text: '' };

const squeeze = (b64: string) => b64.replace(/\s+/g, '');

export const wsPayload = (mode: WsMode, text: string): { text: string } | { base64: string } =>
  (mode === 'text' ? { text } : { base64: squeeze(text) });

/** Why what was typed can't be sent, or undefined. An empty text is a message. */
export const wsSendProblem = (mode: WsMode, text: string): string | undefined => wsOutgoingProblem({ to: 'server', ...wsPayload(mode, text) });

/** The user can send on it: an open connection that goes through the proxy, not one from a file. */
export function canSendWs(ex: Pick<Exchange, 'id' | 'kind' | 'state' | 'captured'>): boolean {
  return ex.kind === 'websocket' && !ex.captured && !isOpenedId(ex.id)
    && (ex.state === 'pending' || ex.state === 'paused-request' || ex.state === 'paused-response');
}

export { wsPauseKey } from './state/wsDecision';

/** "Message 3 from the app is held before the server gets it." */
export function wsPauseTitle(p: Pick<WsPause, 'dir' | 'index'>, peer: 'server' | 'mock' = 'server'): string {
  return p.dir === 'send'
    ? `Message ${p.index + 1} from the app is held: the ${peer} hasn't got it yet.`
    : `Message ${p.index + 1} from the ${peer} is held: the app hasn't got it yet.`;
}

export const wsOriginal = (p: WsPause): { mode: WsMode; text: string } =>
  (p.kind === 'text' ? { mode: 'text', text: p.text ?? '' } : { mode: 'base64', text: p.base64 ?? '' });

/** The held message as edited, or undefined when that is what it was. */
export function wsEdit(p: WsPause, mode: WsMode, text: string): WsEdit | undefined {
  const was = wsOriginal(p);
  if (mode === was.mode && (mode === 'text' ? text === was.text : squeeze(text) === squeeze(was.text))) return undefined;
  return wsPayload(mode, text);
}

/** Why the edit isn't a message, or undefined. */
export const wsHoldProblem = (edit: WsEdit | undefined): string | undefined => wsEditProblem(edit);

/** The message as JSON would be broken by the edit: said, never refused (the app decides what it reads). */
export function wsJsonWarning(p: WsPause, mode: WsMode, text: string): string | undefined {
  if (mode !== 'text' || p.kind !== 'text' || !looksJson(p.text)) return undefined;
  try { JSON.parse(text); return undefined; } catch { return 'The message was JSON; this isn\'t valid JSON any more. It can be sent as it is.'; }
}

function looksJson(text: string | undefined): boolean {
  if (!text || !/^\s*[[{]/.test(text)) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}
