/**
 * Agent tools: WebSockets made up and messages sent (CONTRACTS §27.4). Holding messages stays the user's: a forgotten one would stop the app.
 */
import type { Rule } from '@flutter-intercept/proxy';
import { wsMockPieces, wsMockRuleProblem, type WsMockAction } from '@flutter-intercept/proxy/rules';
import { REDACTED } from '../redact';
import type { ToolInput } from '../schema';
import { agentState, isWsMocked } from '../shared';
import { AgentToolError, ToolResult } from '../types';
import { namesSecret, type AgentViews } from '../views';
import type { ToolHandlers } from './types';

const bad = (m: string) => new AgentToolError(m, 'invalid');

/** Why a reply's `{{$…}}` can't be used, or undefined: the proxy fills them with what agents see (`Rule.byAgent`), so this one would only ever be "[redacted]". */
function templateProblem(text: string): string | undefined {
  const secret = wsMockPieces(text).find((p, n) => n % 2 && namesSecret(p));
  return secret === undefined ? undefined : `{{${secret.slice(0, 60)}}} names a value that agents only see redacted, so the app would get "[redacted]"; name another value, e.g. {{$.id}}`;
}

export function addWsMock(ag: AgentViews, i: ToolInput<'add_ws_mock'>): ToolResult {
  const { onOpen, replies, repeat, close, protocol } = i;
  const action: WsMockAction = {
    kind: 'wsMock',
    ...(onOpen ? { onOpen } : {}),
    ...(replies ? { replies } : {}),
    ...(repeat ? { repeat } : {}),
    ...(close ? { close } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
  };
  const says = [
    onOpen?.length ? `${onOpen.length} on open` : '',
    replies?.length ? `${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}` : '',
    repeat ? `every ${repeat.everyMs} ms` : '',
    close ? `closes after ${close.afterMs} ms` : '',
  ].filter(Boolean);
  const fallback = `WebSocket mock ${i.url}${says.length ? `: ${says.join(', ')}` : ''}`;
  const rule: Rule = {
    id: ag.newId(),
    enabled: true,
    name: ag.label(i.name, fallback.length > 300 ? `${fallback.slice(0, 299)}…` : fallback),
    match: ag.match(i),
    action,
    ...ag.spending(i),
  };
  const why = wsMockRuleProblem(rule);
  if (why) throw bad(`add_ws_mock refused: ${why}`);
  if (ag.redact) {
    for (const [n, r] of (replies ?? []).entries()) {
      for (const { text } of r.messages) {
        const why = text === undefined ? undefined : templateProblem(text);
        if (why) throw bad(`add_ws_mock refused: reply ${n + 1}: ${why}`);
      }
    }
  }
  return ag.insertRule(rule);
}

export function sendWsMessage(ag: AgentViews, i: ToolInput<'send_ws_message'>): ToolResult {
  const e = ag.find(i.id);
  const refused = (m: string, code: 'invalid' | 'state' = 'invalid') => new AgentToolError(`send_ws_message refused: ${m}`, code);
  if (e.kind !== 'websocket') throw refused(`exchange "${e.id}" is not a WebSocket connection`);
  if (e.captured) throw refused(`exchange "${e.id}" does not go through the proxy`);
  if (agentState(e) !== 'pending') throw refused(`the connection "${e.id}" is closed (state: ${e.state}); list_requests kind "websocket", state "pending" lists the open ones`, 'state');
  if (i.text.includes(REDACTED)) throw refused('"[redacted]" is a placeholder, not a value');
  if (i.to === 'server') {
    // §27.4: the app's own server only. A map to a local port could be an agent's own, and lead anywhere on this computer.
    const instead = isWsMocked(e) ? 'a mock answers this connection' : /(?:^|· )Replayed from /.test(e.simulated ?? '') ? 'a recording answers this connection' : /(?:^|· )Mapped to /.test(e.simulated ?? '') ? 'this connection was mapped to another server' : undefined;
    if (instead) throw refused(`${instead}, so there is no server of the app to send to; use to: "app"`);
  }
  if (!ag.deps.host.sendWsMessage) throw new AgentToolError('this version of the proxy cannot send WebSocket messages', 'state');
  const since = (e.framesDropped ?? 0) + (e.frames?.length ?? 0);
  // before it goes out: what the app or the server makes of it may come back at once
  ag.appErrors.agentSends();
  try {
    ag.deps.host.sendWsMessage(e.id, { to: i.to, text: i.text });
  } catch (err) {
    throw new AgentToolError(`could not send the message: ${(err as Error).message}`, 'state');
  }
  return { sent: true, to: i.to, since };
}

export const wsTools: ToolHandlers = {
  add_ws_mock: (ag, i) => addWsMock(ag, i),
  send_ws_message: (ag, i) => sendWsMessage(ag, i),
};
