// CONTRACTS §26.6: a message sent by the user on an open WebSocket, and the editor for one that a breakpoint holds.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../context';
import type { Exchange, WsEdit, WsPause } from '../protocol';
import type { WsDecision } from '../state/wsDecision';
import { formatBytes } from '../util';
import {
  NO_WS_DRAFT, wsEdit, wsHoldProblem, wsJsonWarning, wsOriginal, wsPauseKey, wsPauseTitle, wsPayload, wsSendProblem, type WsMode,
} from '../ws';
import { wsPeer } from '../wsMock';
import { Button, isHeldKey } from './bits';
import { Icon } from './Icon';

/** Under the Messages head while the connection is open. What is typed stays after sending: often it is sent again. */
export function WsSendForm({ ex, onClose }: { ex: Exchange; onClose: () => void }) {
  const { state, dispatch, post } = useApp();
  const draft = state.insight.wsDraft ?? NO_WS_DRAFT;
  const { to, mode, text } = draft;
  const input = useRef<HTMLTextAreaElement>(null);
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (!opened.current) input.current?.focus();
    opened.current = true;
  }, []);
  const error = mode === 'base64' && !text ? undefined : wsSendProblem(mode, text);
  // An empty text message is a message; without any base64 there is nothing to read one from.
  const canSend = !error && (mode === 'text' || !!text.trim());
  const set = (patch: Partial<typeof draft>) => dispatch({ type: 'patchWsDraft', patch });
  const send = () => { if (canSend) post({ type: 'sendWsMessage', id: ex.id, to, ...wsPayload(mode, text) }); };
  const peer = wsPeer(ex);
  const whom = to === 'server' ? peer : 'app';
  return (
    <form class="ws-send" aria-label="Send a message" onSubmit={(e) => { e.preventDefault(); send(); }}
      onKeyDown={(e) => {
        if (isHeldKey(e)) return; // one press, one message
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
      }}>
      <div class="ws-send-line">
        <div class="seg small" role="group" aria-label="Send to">
          <button type="button" class="seg-btn" aria-pressed={to === 'server'} onClick={() => set({ to: 'server' })}
            title={`The ${peer} gets it as if the app had sent it`}>↑ To the {peer}</button>
          <button type="button" class="seg-btn" aria-pressed={to === 'app'} onClick={() => set({ to: 'app' })}
            title={`The app gets it as if the ${peer} had sent it`}>↓ To the app</button>
        </div>
        <div class="seg small" role="group" aria-label="Message as">
          <button type="button" class="seg-btn" aria-pressed={mode === 'text'} onClick={() => set({ mode: 'text' })}>Text</button>
          <button type="button" class="seg-btn" aria-pressed={mode === 'base64'} onClick={() => set({ mode: 'base64' })} title="A binary message, written as base64">Base64</button>
        </div>
        <span class="spacer" />
        <Button kind="icon" title="Close (Esc)" onClick={onClose}><Icon name="close" /></Button>
      </div>
      <textarea ref={input} class="code-input" rows={3} spellcheck={false} dir="auto" value={text} aria-invalid={!!error}
        aria-label={mode === 'text' ? 'Message' : 'Message (base64)'} placeholder={mode === 'text' ? '{"type":"ping"}' : 'AAEC…'}
        onInput={(e) => set({ text: (e.target as HTMLTextAreaElement).value })} />
      {error && <div class="msg error" role="alert">{error}</div>}
      <div class="re-actions">
        <Button kind="primary" type="submit" disabled={!canSend}
          title={canSend ? `Send it to the ${whom} now, also while other messages are held (Ctrl/Cmd+Enter)` : 'Enter a message'}>
          <Icon name="send" /> Send to {whom}
        </Button>
      </div>
    </form>
  );
}

/** The message a breakpoint holds: edit, let go, drop. One form for all of a connection, so the keyboard stays in it. */
export function WsPauseEditor({ ex, p }: { ex: Exchange; p: WsPause }) {
  const { state, dispatch, post } = useApp();
  const held = `${ex.id} ${wsPauseKey(p)}`;
  const was = wsOriginal(p);
  const [draft, setDraft] = useState({ held, ...was });
  // Another message: the edit was for the one before.
  const { mode, text } = draft.held === held ? draft : was;
  const set = (patch: { mode?: WsMode; text?: string }) => setDraft({ held, mode, text, ...patch });
  const form = useRef<HTMLFormElement>(null);
  /** The button of the last decision: the next held message puts the focus back on it (it was disabled meanwhile). */
  const pressed = useRef<{ held: string; name: string }>();
  useLayoutEffect(() => {
    const last = pressed.current;
    if (!last || last.held === held) return;
    pressed.current = undefined;
    const now = document.activeElement;
    if (now && now !== document.body) return;
    (form.current?.querySelector<HTMLElement>(`button[data-act="${last.name}"]:not([disabled])`) ?? form.current?.querySelector<HTMLElement>('textarea'))?.focus();
  }, [held]);

  const busy = !!state.resolving[ex.id];
  const edit = wsEdit(p, mode, text);
  const error = wsHoldProblem(edit);
  const warning = edit && wsJsonWarning(p, mode, text);
  const canEdit = !busy && !!edit && !error;
  /** `at` names the message this was rendered for: a decision that comes too late never hits the next one. */
  const resume = (name: WsDecision['act'], e?: WsEdit) => {
    pressed.current = { held, name };
    post({ type: 'resume', id: ex.id, edit: { ...e, at: { dir: p.dir, index: p.index } } });
    dispatch({ type: 'resolving', id: ex.id, ws: { key: wsPauseKey(p), act: name } });
  };
  const abort = () => {
    post({ type: 'abort', id: ex.id });
    dispatch({ type: 'resolving', id: ex.id });
  };
  return (
    <form ref={form} class="pause-editor ws-pause-editor" aria-label="Edit the held WebSocket message" onSubmit={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (isHeldKey(e) || e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
        e.preventDefault();
        if (canEdit) resume('edit', edit);
        else if (!edit && !busy) resume('go');
      }}>
      <div class="msg info ws-pause-what" role="note">
        <span role="status">{wsPauseTitle(p, wsPeer(ex))}</span> <span class="muted">({p.kind}, {formatBytes(p.size)})</span> Later messages in
        this direction wait behind it; the other direction goes on.
      </div>
      <div class="radios" role="radiogroup" aria-label="Edit as">
        {(['text', 'base64'] as const).map((m) => (
          <label key={m} class="radio">
            <input type="radio" name="ws-pause-mode" checked={mode === m} disabled={busy}
              onChange={() => set(m === was.mode ? was : { mode: m, text: '' })} />
            {m === 'text' ? 'Text' : 'Base64 (binary message)'}
          </label>
        ))}
      </div>
      <textarea class={`code-input${edit ? ' modified' : ''}`} rows={10} spellcheck={false} dir="auto"
        aria-label={mode === 'text' ? 'Held message' : 'Held message (base64)'} value={text} disabled={busy} aria-invalid={!!error}
        onInput={(e) => set({ text: (e.target as HTMLTextAreaElement).value })} />
      {error && <div class="msg error" role="alert">{error}</div>}
      {warning && <div class="msg warn" role="status">{warning}</div>}
      <div class="pe-actions">
        <button type="button" class="btn btn-primary" data-act="edit" disabled={!canEdit} onClick={() => resume('edit', edit)}
          title={!edit ? 'Nothing changed yet' : 'Send the edited message instead (Ctrl/Cmd+Enter)'}>
          <Icon name="play" /> Resume with edit
        </button>
        <button type="button" class="btn btn-secondary" data-act="go" disabled={busy} onClick={() => resume('go')} title="Forward the held message unchanged">
          Resume unchanged
        </button>
        <button type="button" class="btn btn-secondary" data-act="drop" disabled={busy} onClick={() => resume('drop', { drop: true })}
          title="Drop this message: it is never delivered (recorded as dropped); the connection stays open">
          Drop message
        </button>
        <Button kind="danger" onClick={abort} disabled={busy} title="Close the connection both ways: the app sees a connection reset">
          <Icon name="stop" /> Abort
        </Button>
        <span class="pe-summary">{busy ? 'Sent — waiting for the proxy…' : edit ? 'Edited' : 'No changes'}</span>
      </div>
    </form>
  );
}
