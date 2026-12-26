// CONTRACTS §26.6: messages the user sends, holds and edits. What a message is says the proxy's own rules module.
import { describe, expect, it } from 'vitest';
import type { WsPause } from '../src/protocol';
import { canSendWs, isWsPattern, wsEdit, wsHoldProblem, wsJsonWarning, wsOriginal, wsPauseTitle, wsPayload, wsSendProblem } from '../src/ws';
import { ex } from './fixtures';

const MB = 1024 * 1024;
const held = (over: Partial<WsPause> = {}): WsPause => ({ dir: 'send', index: 2, kind: 'text', text: '{"a":1}', size: 7, ...over });

describe('sending', () => {
  it('text or base64; white space in base64 is only its layout', () => {
    expect(wsPayload('text', ' a b ')).toEqual({ text: ' a b ' });
    expect(wsPayload('base64', 'AA\nEC ')).toEqual({ base64: 'AAEC' });
    expect(wsSendProblem('text', '')).toBeUndefined();
    expect(wsSendProblem('base64', 'AA EC')).toBeUndefined();
    expect(wsSendProblem('base64', '{"a":1}')).toMatch(/base64/);
  });
  it('1 MB at most, counted in bytes; an edit may have 8', () => {
    expect(wsSendProblem('text', 'x'.repeat(MB))).toBeUndefined();
    expect(wsSendProblem('text', 'x'.repeat(MB + 1))).toBe('The message is over 1 MB.');
    expect(wsSendProblem('text', 'é'.repeat(MB / 2 + 1))).toBe('The message is over 1 MB.');
    expect(wsSendProblem('base64', 'AAAA'.repeat(MB / 3 + 2))).toBe('The message is over 1 MB.');
    expect(wsHoldProblem({ text: 'x'.repeat(MB + 1) })).toBeUndefined();
    expect(wsHoldProblem({ text: 'x'.repeat(8 * MB + 1) })).toBe('The message is over 8 MB.');
    expect(wsHoldProblem(undefined)).toBeUndefined();
  });
  it('only on an open connection of the proxy', () => {
    const ws = { kind: 'websocket' as const, state: 'pending' as const };
    expect(canSendWs(ex(ws))).toBe(true);
    expect(canSendWs(ex({ ...ws, state: 'paused-response' }))).toBe(true);
    expect(canSendWs(ex({ ...ws, state: 'completed' }))).toBe(false);
    expect(canSendWs(ex({ ...ws, kind: 'sse' }))).toBe(false);
    expect(canSendWs(ex({ ...ws, id: 'open-f1-0' }))).toBe(false);
    expect(canSendWs(ex({ ...ws, captured: 'vm-profile' }))).toBe(false);
  });
});

describe('a held message', () => {
  it('is only edited when it is another message', () => {
    expect(wsEdit(held(), 'text', '{"a":1}')).toBeUndefined();
    expect(wsEdit(held(), 'text', '{"a":2}')).toEqual({ text: '{"a":2}' });
    expect(wsEdit(held(), 'base64', 'AAEC')).toEqual({ base64: 'AAEC' });
    const binary = held({ kind: 'binary', text: undefined, base64: 'AAEC' });
    expect(wsOriginal(binary)).toEqual({ mode: 'base64', text: 'AAEC' });
    expect(wsEdit(binary, 'base64', 'AA EC\n')).toBeUndefined();
    expect(wsEdit(binary, 'text', '')).toEqual({ text: '' });
  });
  it('says when JSON stops being JSON, and only then', () => {
    expect(wsJsonWarning(held(), 'text', '{"a":')).toMatch(/isn't valid JSON any more/);
    expect(wsJsonWarning(held(), 'text', '[]')).toBeUndefined();
    expect(wsJsonWarning(held({ text: 'ping' }), 'text', 'pong')).toBeUndefined();
    expect(wsJsonWarning(held({ text: '{broken' }), 'text', '{still')).toBeUndefined();
  });
  it('names the message and who waits for it', () => {
    expect(wsPauseTitle(held())).toBe('Message 3 from the app is held: the server hasn\'t got it yet.');
    expect(wsPauseTitle(held({ dir: 'receive', index: 0 }))).toBe('Message 1 from the server is held: the app hasn\'t got it yet.');
  });
});

it('a pattern is about WebSockets by its scheme only', () => {
  expect(['ws://a/*', ' WSS://a', 'wss://*'].map(isWsPattern)).toEqual([true, true, true]);
  expect(['https://a/ws://b', '*', '', 'ws:/a', '/wss:\\/\\/a/'].map(isWsPattern)).toEqual([false, false, false, false, false]);
});
