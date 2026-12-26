import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp } from '../context';
import type { Exchange } from '../protocol';
import {
  composeSend, computeEdit, currentDraft, exchangeById, grpcComposerErrors, isBodyEditable, MAX_GRPC_SEND_MESSAGES, validateDraft,
  type DraftValidation, type HeaderRow, type RequestDraft, type ResponseDraft,
} from '../state';
import { formatJson } from '../json';
import { bearerToken } from '../jwt';
import { previewOf } from '../preview';
import { withBodies } from '../state/bodies';
import { BODY_LATE, composerWaits, RESEND_WAIT_MS } from '../state/composer';
import { base64ByteLength, bodyByteLength, headerValue, type JsonCheck } from '../util';
import { Button, isHeldKey } from './bits';
import { BODY_GONE, BodyPreview, BodyWait, FileActions, useAskBody, useBody, type BodyFile } from './BodyPreview';
import { Icon } from './Icon';
import { DecodeButton, JwtPanel, useJwt } from './Jwt';

// ---------------------------------------------------------------- headers editor

/** `at` = when the paused request was sent: its `Authorization: Bearer` JWT can then be decoded (CONTRACTS §25.2). */
export function HeadersEditor({ rows, onChange, disabled, at }: {
  rows: HeaderRow[]; onChange: (rows: HeaderRow[]) => void; disabled?: boolean; at?: number;
}) {
  const update = (i: number, patch: Partial<HeaderRow>) => onChange(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <div class="headers-editor">
      {rows.map((r, i) => (
        <div class="he-row" key={i}>
          <input class="he-name" aria-label="Header name" placeholder="name" spellcheck={false} value={r.name} disabled={disabled}
            onInput={(e) => update(i, { name: (e.target as HTMLInputElement).value })} />
          <input class="he-value" aria-label={`Value of ${r.name || 'header'}`} placeholder="value" spellcheck={false} value={r.value} disabled={disabled}
            onInput={(e) => update(i, { value: (e.target as HTMLInputElement).value })} />
          <Button kind="icon" title={`Remove ${r.name || 'header'}`} disabled={disabled}
            onClick={() => onChange(rows.filter((_, k) => k !== i))}>
            <Icon name="close" />
          </Button>
        </div>
      ))}
      {at !== undefined && rows.map((r, i) => (r.name.trim().toLowerCase() === 'authorization' ? <HeaderToken key={i} value={r.value} at={at} /> : null))}
      <button type="button" class="link" disabled={disabled} onClick={() => onChange([...rows, { name: '', value: '' }])}>
        + Add header
      </button>
    </div>
  );
}

function HeaderToken({ value, at }: { value: string; at: number }) {
  const jwt = useJwt(bearerToken(value));
  if (!jwt) return null;
  return (
    <div class="he-token">
      <span class="muted">authorization is a JSON Web Token</span><DecodeButton jwt={jwt} />
      {jwt.open && <JwtPanel jwt={jwt.jwt} at={at} />}
    </div>
  );
}

// ---------------------------------------------------------------- body editor

export function BodyEditor(props: {
  value: string;
  onInput: (v: string) => void;
  json?: JsonCheck;
  label: string;
  disabled?: boolean;
  rows?: number;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const { json } = props;
  const goTo = (offset: number) => {
    const ta = ref.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(offset, Math.min(offset + 1, ta.value.length));
  };
  // Re-indents only: every token (big ints, -0, 1.0, escapes) is kept byte for byte.
  const format = () => {
    const pretty = formatJson(props.value);
    if (pretty !== undefined && pretty !== props.value) props.onInput(pretty);
  };
  return (
    <div class="body-editor">
      <textarea
        ref={ref}
        class={`code-input${json && !json.ok ? ' invalid' : ''}`}
        aria-label={props.label}
        aria-invalid={json ? !json.ok : undefined}
        spellcheck={false}
        wrap="off"
        rows={props.rows ?? 12}
        value={props.value}
        disabled={props.disabled}
        onInput={(e) => props.onInput((e.target as HTMLTextAreaElement).value)}
      />
      {json && (
        json.ok ? (
          <div class="msg ok">
            Valid JSON
            <button type="button" class="link" onClick={format} disabled={props.disabled}>Format</button>
          </div>
        ) : (
          <div class="msg error" role="alert">
            Invalid JSON — line {json.line}, column {json.column}: {json.message}
            <button type="button" class="link" onClick={() => goTo(json.offset)}>Go to error</button>
          </div>
        )
      )}
    </div>
  );
}

// ---------------------------------------------------------------- paused-exchange editor

const METHOD_SUGGESTIONS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/** Method + URL inputs of a request draft (paused-request editor and the resend composer). */
export function MethodUrlLine({ draft, disabled, mod, onChange }: {
  draft: RequestDraft; disabled?: boolean; mod?: (field: string) => string; onChange: (patch: Partial<RequestDraft>) => void;
}) {
  const m = mod ?? (() => '');
  return (
    <div class="pe-line">
      <input class={`pe-method${m('method')}`} aria-label="Method" list="fi-methods" spellcheck={false}
        value={draft.method} disabled={disabled} onInput={(e) => onChange({ method: (e.target as HTMLInputElement).value })} />
      <datalist id="fi-methods">{METHOD_SUGGESTIONS.map((x) => <option key={x} value={x} />)}</datalist>
      <input class={`pe-url${m('url')}`} aria-label="URL" spellcheck={false}
        value={draft.url} disabled={disabled} onInput={(e) => onChange({ url: (e.target as HTMLInputElement).value })} />
    </div>
  );
}

/**
 * CONTRACTS §25.2 in the editor: what an editable body looks like as sent now (SVG, multipart). Closed at first, so
 * typing costs nothing. "Open" / "Save…" act on the body the proxy holds: only offered while it is not edited.
 */
function DraftPreview({ ex, draft, file }: { ex: Exchange; draft: RequestDraft | ResponseDraft; file: BodyFile }) {
  const [open, setOpen] = useState(false);
  const ct = draft.headers.find((h) => h.name.trim().toLowerCase() === 'content-type')?.value;
  const body = useMemo(() => ({ text: draft.body, encoding: 'utf8' as const }), [draft.body]);
  const kind = useMemo(() => previewOf(body, ct), [body, ct]);
  const edited = draft.body !== ((draft.kind === 'request' ? ex.requestBody : ex.responseBody)?.text ?? '');
  if (!kind) return null;
  return (
    <details class="draft-preview" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Preview{edited && <span class="muted"> (with your edits)</span>}</summary>
      {open && (
        <BodyPreview kind={kind} body={body} contentType={ct} headers={undefined}
          file={kind.kind === 'multipart' && !edited ? file : undefined} id={ex.id} />
      )}
    </details>
  );
}

function DraftErrors({ validation }: { validation: DraftValidation }) {
  if (!validation.errors.length) return null;
  return (
    <ul class="msg error errors" role="alert">
      {validation.errors.map((e) => <li key={e}>{e}</li>)}
    </ul>
  );
}

export function PauseEditor({ ex: sent }: { ex: Exchange }) {
  const { state, dispatch, post } = useApp();
  // CONTRACTS §26.10: a paused exchange comes with its bodies. If one doesn't, editing waits for it: a draft made without
  // the body would replace it with an empty one.
  const read = useBody({ id: sent.id, side: sent.state === 'paused-request' ? 'request' : 'response' },
    sent.state === 'paused-request' ? sent.requestBody : sent.responseBody);
  const waiting = read.kind === 'omitted';
  const ex = withBodies(sent, state);
  const draft = currentDraft(state, ex);
  const [confirming, setConfirming] = useState(false);
  // Any further change to the body invalidates a previous "send anyway?" prompt.
  useEffect(() => setConfirming(false), [draft?.body]);
  const side = ex.state === 'paused-request' ? 'request' : 'response';
  const original = side === 'request' ? ex.requestBody : ex.responseBody;
  const originalHeaders = side === 'request' ? ex.requestHeaders : ex.responseHeaders;
  const contentType = headerValue(originalHeaders, 'content-type');
  const kind = useMemo(() => previewOf(original, contentType), [ex.id, original?.text, original?.encoding, original?.truncated, contentType]);
  if (!draft) return null;

  const set = (patch: Partial<RequestDraft> | Partial<ResponseDraft>) => dispatch({ type: 'patchDraft', id: ex.id, patch });
  const validation = validateDraft(draft);
  const edit = computeEdit(ex, draft);
  const busy = !!state.resolving[ex.id];
  const locked = busy || waiting;
  const bodyEditable = isBodyEditable(original);
  const file: BodyFile = { id: ex.id, side, url: ex.url, at: ex.startedAt };
  // The read-only PDF card has its own buttons.
  const fileButtons = !!original && bodyByteLength(original)! > 0 && !(kind?.kind === 'pdf' && !kind.blocked && !bodyEditable);
  const sendsBody = !!edit && 'body' in edit;
  const jsonBad = validation.json && !validation.json.ok ? validation.json : undefined;
  const canSendEdits = !locked && !!edit && validation.errors.length === 0;
  const changed = edit ? Object.keys(edit) : [];

  const sendEdits = (force = false) => {
    if (!canSendEdits) return;
    if (sendsBody && jsonBad && !force) {
      setConfirming(true);
      return;
    }
    post({ type: 'resume', id: ex.id, edit });
    dispatch({ type: 'resolving', id: ex.id });
  };
  const resumeUnchanged = () => {
    post({ type: 'resume', id: ex.id });
    dispatch({ type: 'resolving', id: ex.id });
  };
  const abort = () => {
    post({ type: 'abort', id: ex.id });
    dispatch({ type: 'resolving', id: ex.id });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (isHeldKey(e)) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (canSendEdits) sendEdits();
      else if (!edit && !locked) resumeUnchanged();
    }
  };

  const mod = (field: string) => (changed.includes(field) ? ' modified' : '');

  return (
    <form class="pause-editor" onSubmit={(e) => e.preventDefault()} onKeyDown={onKeyDown}
      aria-label={draft.kind === 'request' ? 'Edit paused request' : 'Edit paused response'}>
      {draft.kind === 'request' ? (
        <MethodUrlLine draft={draft} disabled={locked} mod={mod} onChange={set} />
      ) : (
        <div class="pe-line">
          <label class="field-inline">
            Status
            <input class={`pe-status${mod('status')}`} aria-label="Status" inputMode="numeric" spellcheck={false}
              value={draft.status} disabled={locked} onInput={(e) => set({ status: (e.target as HTMLInputElement).value })} />
          </label>
        </div>
      )}

      <h4 class={`section-title${mod('headers')}`}>Headers</h4>
      <HeadersEditor rows={draft.headers} disabled={locked} at={ex.startedAt} onChange={(headers) => set({ headers })} />

      <div class="pe-body-head">
        <h4 class={`section-title${mod('body')}`}>Body</h4>
        {fileButtons && <FileActions file={file} type={kind?.type} truncated={original!.truncated} what={`the ${side} body, without your edits`} />}
      </div>
      {waiting ? <BodyWait body={read.body} /> : read.kind === 'gone' ? (
        <div class="msg info body-readonly" role="note">{BODY_GONE} It is forwarded unchanged (other fields can still be edited).</div>
      ) : bodyEditable ? (
        <BodyEditor label={draft.kind === 'request' ? 'Request body' : 'Response body'} value={draft.body}
          json={validation.json} disabled={busy} rows={8} onInput={(body) => set({ body })} />
      ) : (
        <div class="msg info body-readonly" role="note">
          {original?.encoding === 'base64'
            ? `binary (${base64ByteLength(original.text).toLocaleString()} bytes) — read-only. Binary bodies can't be edited as text; it is forwarded unchanged (headers and ${draft.kind === 'request' ? 'method/URL' : 'status'} can still be edited).`
            : 'Body was truncated at 5 MB — read-only, and forwarded unchanged (other fields can still be edited).'}
        </div>
      )}
      {bodyEditable
        ? <DraftPreview key={ex.id} ex={ex} draft={draft} file={file} />
        : kind && <BodyPreview kind={kind} body={original!} contentType={contentType} headers={originalHeaders} file={file} id={ex.id} />}

      <DraftErrors validation={validation} />

      {confirming && jsonBad && (
        <div class="confirm" role="alertdialog" aria-label="Send invalid JSON?">
          <span>
            The body is not valid JSON (line {jsonBad.line}, column {jsonBad.column}). The app will probably fail to parse it.
          </span>
          <Button kind="danger" onClick={() => sendEdits(true)}>Send anyway</Button>
          <Button onClick={() => setConfirming(false)}>Keep editing</Button>
        </div>
      )}

      <div class="pe-actions">
        <Button kind="primary" disabled={!canSendEdits} onClick={() => sendEdits()}
          title={!edit ? 'Nothing changed yet' : jsonBad && sendsBody ? 'Body is not valid JSON — you will be asked to confirm' : 'Send the edited fields (Ctrl/Cmd+Enter)'}>
          <Icon name="play" /> Resume with edits
        </Button>
        <Button onClick={resumeUnchanged} disabled={busy} title="Continue with the original, unmodified message">
          Resume unchanged
        </Button>
        <Button kind="danger" onClick={abort} disabled={busy} title="Reset the connection — the app sees a network error">
          <Icon name="stop" /> Abort
        </Button>
        <span class="pe-summary">
          {busy ? 'Sent — waiting for the proxy…' : changed.length ? `Edited: ${changed.join(', ')}` : 'No changes'}
        </span>
        {state.drafts[ex.id] && !busy && (
          <button type="button" class="link" onClick={() => dispatch({ type: 'discardDraft', id: ex.id })}>Discard edits</button>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- edit & resend composer

/** "Edit and resend": the request-draft editor → `send` (CONTRACTS §9.3). The host replies `sent`. */
export function Composer() {
  const { state, dispatch, post } = useApp();
  const c = state.composer;
  const [confirming, setConfirming] = useState(false);
  useEffect(() => setConfirming(false), [c?.draft.body]);
  // CONTRACTS §26.10: the answer fills in the draft (composerWithBody).
  const waitsFor = c && composerWaits(c) ? c.resentFrom : undefined;
  useAskBody(waitsFor);
  useEffect(() => {
    if (!waitsFor) return;
    const t = setTimeout(() => dispatch({ type: 'composerBody', late: true }), RESEND_WAIT_MS);
    return () => clearTimeout(t);
  }, [waitsFor]);
  if (!c) return null;
  if (c.grpc) return <GrpcComposerView />;
  const draft = c.draft;
  const original = c.resentFrom ? exchangeById(state, c.resentFrom) : undefined;
  const validation = validateDraft(draft);
  const jsonBad = validation.json && !validation.json.ok ? validation.json : undefined;
  const busy = c.sending;
  const canSend = !busy && !waitsFor && validation.errors.length === 0;
  const set = (patch: Partial<RequestDraft>) => dispatch({ type: 'patchComposer', patch });
  const close = () => dispatch({ type: 'closeComposer', discard: true });

  const send = (force = false) => {
    if (!canSend) return;
    if (jsonBad && !force) { setConfirming(true); return; }
    post({ type: 'send', request: composeSend(c), ...(c.resentFrom ? { resentFrom: c.resentFrom } : {}) });
    dispatch({ type: 'composerSending' });
  };

  return (
    <section class="detail composer" aria-label="Edit and resend" tabIndex={-1}>
      <form class="pause-editor composer-form" onSubmit={(e) => { e.preventDefault(); send(); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
          if (e.key === 'Escape' && !busy) { e.preventDefault(); close(); }
        }}>
        <div class="detail-title composer-head">
          <h3>{c.resentFrom ? 'Edit and resend' : 'New request'}</h3>
          {c.resentFrom && (
            original
              ? <button type="button" class="link" onClick={() => dispatch({ type: 'select', id: original.id })}
                  title="Show the original exchange (closes the composer; reopen it with “Edit and resend”)">
                  from {original.method} {original.url}
                </button>
              : <span class="muted">from an exchange that is no longer listed</span>
          )}
          <span class="spacer" />
          <Button kind="icon" title="Close (Esc)" onClick={close}><Icon name="close" /></Button>
        </div>
        <p class="hint">
          Sent through the proxy like app traffic: rules and the network profile apply, and it appears in the list.
        </p>
        <MethodUrlLine draft={draft} disabled={busy} onChange={set} />
        <h4 class="section-title">Headers</h4>
        <HeadersEditor rows={draft.headers} disabled={busy} onChange={(headers) => set({ headers })} />
        <h4 class="section-title">Body</h4>
        {c.bodyNote && (
          <div class={`msg ${c.bodyNote === BODY_LATE ? 'warn' : 'info'}`} role={c.bodyNote === BODY_LATE ? 'status' : 'note'}>
            {c.bodyNote}
            {c.bodyNote === BODY_LATE && !draft.body && !busy && (
              <button type="button" class="link" onClick={() => dispatch({ type: 'composerBody', late: false })}>Try again</button>
            )}
          </div>
        )}
        {waitsFor ? <BodyWait body={original?.requestBody} /> : (
          <BodyEditor label="Request body" value={draft.body} json={validation.json} disabled={busy} rows={8}
            onInput={(body) => set({ body })} />
        )}
        <DraftErrors validation={validation} />
        {confirming && jsonBad && (
          <div class="confirm" role="alertdialog" aria-label="Send invalid JSON?">
            <span>The body is not valid JSON (line {jsonBad.line}, column {jsonBad.column}) but its content-type says JSON.</span>
            <Button kind="danger" onClick={() => send(true)}>Send anyway</Button>
            <Button onClick={() => setConfirming(false)}>Keep editing</Button>
          </div>
        )}
        <div class="pe-actions">
          <Button kind="primary" type="submit" disabled={!canSend}
            title={waitsFor ? 'The original body is on its way' : 'Send this request through the proxy (Ctrl/Cmd+Enter)'}>
            <Icon name="play" /> Send
          </Button>
          <Button onClick={close} disabled={busy}>Cancel</Button>
          <span class="pe-summary">{busy ? 'Sending…' : 'The new exchange is selected once the proxy records it.'}</span>
        </div>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------- gRPC edit & resend (CONTRACTS §18.4)

/** "Edit and resend" of a gRPC call: URL (/pkg.Service/Method), metadata, and the request messages (JSON or base64). */
function GrpcComposerView() {
  const { state, dispatch, post } = useApp();
  const c = state.composer!;
  const g = c.grpc!;
  const draft = c.draft;
  const original = c.resentFrom ? exchangeById(state, c.resentFrom) : undefined;
  const busy = c.sending;
  const errors = grpcComposerErrors(c);
  const canSend = !busy && errors.length === 0;
  const list = g.mode === 'json' ? g.json ?? [] : g.base64;
  const setList = (next: string[]) => dispatch({ type: 'patchGrpcComposer', patch: g.mode === 'json' ? { json: next } : { base64: next } });
  const set = (patch: Partial<RequestDraft>) => dispatch({ type: 'patchComposer', patch });
  const close = () => dispatch({ type: 'closeComposer', discard: true });
  const send = () => {
    if (!canSend) return;
    post({ type: 'send', request: composeSend(c), ...(c.resentFrom ? { resentFrom: c.resentFrom } : {}) });
    dispatch({ type: 'composerSending' });
  };
  return (
    <section class="detail composer grpc-composer" aria-label="Edit and resend" tabIndex={-1}>
      <form class="pause-editor composer-form" onSubmit={(e) => { e.preventDefault(); send(); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
          if (e.key === 'Escape' && !busy) { e.preventDefault(); close(); }
        }}>
        <div class="detail-title composer-head">
          <h3>Edit and resend <span class="badge mini kind-badge kb-grpc">gRPC</span></h3>
          {original
            ? <button type="button" class="link" onClick={() => dispatch({ type: 'select', id: original.id })}
                title="Show the original call (closes the editor; reopen it with “Edit and resend”)">from {original.url}</button>
            : <span class="muted">from a call that is no longer listed</span>}
          <span class="spacer" />
          <Button kind="icon" title="Close (Esc)" onClick={close}><Icon name="close" /></Button>
        </div>
        <p class="hint">
          Sent through the proxy like app traffic: rules and the network profile apply, and the call appears in the list
          with every response message. The proxy opens its own HTTP/2 call (POST, content-type application/grpc), sends
          these messages and half-closes. Deadline 60 s unless a grpc-timeout header says otherwise.
        </p>
        <div class="pe-line">
          <input class="pe-url" aria-label="URL" spellcheck={false} value={draft.url} disabled={busy}
            onInput={(e) => set({ url: (e.target as HTMLInputElement).value })} />
        </div>
        <h4 class="section-title">Headers <span class="muted">(metadata)</span></h4>
        <HeadersEditor rows={draft.headers} disabled={busy} onChange={(headers) => set({ headers })} />
        <h4 class="section-title">Request messages</h4>
        {g.note && <div class="msg info" role="note">{g.note}</div>}
        <div class="radios" role="radiogroup" aria-label="Message format">
          <label class="radio" title={g.json ? undefined : 'The app\'s schema didn\'t decode these messages — edit them as base64'}>
            <input type="radio" name="grpc-send-mode" checked={g.mode === 'json'} disabled={!g.json || busy}
              onChange={() => dispatch({ type: 'patchGrpcComposer', patch: { mode: 'json' } })} />
            JSON (encoded with the app's schema)
          </label>
          <label class="radio">
            <input type="radio" name="grpc-send-mode" checked={g.mode === 'base64'} disabled={busy}
              onChange={() => dispatch({ type: 'patchGrpcComposer', patch: { mode: 'base64' } })} />
            Base64 protobuf
          </label>
        </div>
        <ol class="grpc-messages" aria-label="Request messages">
          {list.map((m, i) => (
            <li key={i} class="grpc-msg-row">
              <textarea class="code-input" rows={g.mode === 'json' ? 6 : 3} spellcheck={false} value={m} disabled={busy}
                aria-label={`Request message ${i + 1}`} onInput={(e) => setList(list.map((x, k) => (k === i ? (e.target as HTMLTextAreaElement).value : x)))} />
              <Button kind="icon" title={`Remove message ${i + 1}`} disabled={busy} onClick={() => setList(list.filter((_, k) => k !== i))}>
                <Icon name="close" />
              </Button>
            </li>
          ))}
        </ol>
        <button type="button" class="link" disabled={busy || list.length >= MAX_GRPC_SEND_MESSAGES}
          onClick={() => setList([...list, g.mode === 'json' ? '{}' : ''])}>+ Add message</button>
        {errors.length > 0 && (
          <ul class="msg error errors" role="alert">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
        )}
        <div class="pe-actions">
          <Button kind="primary" type="submit" disabled={!canSend} title="Send this call through the proxy (Ctrl/Cmd+Enter)">
            <Icon name="play" /> Send
          </Button>
          <Button onClick={close} disabled={busy}>Cancel</Button>
          <span class="pe-summary">{busy ? 'Sending…' : 'The new call is selected once the proxy records it.'}</span>
        </div>
      </form>
    </section>
  );
}
