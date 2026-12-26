// The `wsMock` action editor (CONTRACTS §27.1): what the mock says when the connection opens and what it answers first; the
// rest ("More") is for those who need it. What is wrong is said at its field (`../wsMock` checks, with the proxy's limits).
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ActionFields } from '../state';
import {
  isBlankRow, newWsReply, newWsRow, shortMs, WS_MOCK_LIMITS, type WsMockCheck, type WsMockForm, type WsReplyForm, type WsRow, type WsRowCheck, wsJsonNote,
} from '../wsMock';
import { Button } from './bits';
import { Icon } from './Icon';

/** A mock made from a busy connection has many messages: the first ones are enough to see what it does. */
const ROWS_SHOWN = 10;
/** With more replies each is one line until it is opened. */
const REPLIES_OPEN = 3;

const value = (e: Event) => (e.target as HTMLInputElement).value;
const without = <T,>(list: readonly T[], i: number): T[] => list.filter((_, k) => k !== i);
const replaced = <T,>(list: readonly T[], i: number, v: T): T[] => list.map((x, k) => (k === i ? v : x));

/** What is wrong with a field, next to it and read out with it (`described`). */
const Wrong = ({ id, why }: { id: string; why?: string }) => (why ? <div id={id} class="msg error">{why}</div> : null);
const described = (id: string, why?: string) => ({ 'aria-invalid': !!why, 'aria-describedby': why ? id : undefined });

/** Puts the focus where the last button pressed leads: into what it added, or next to what it took away. */
function useFocusNext() {
  const box = useRef<HTMLDivElement>(null);
  const next = useRef<string>();
  useLayoutEffect(() => {
    if (!next.current) return;
    box.current?.querySelector<HTMLElement>(next.current)?.focus();
    next.current = undefined;
  });
  return { box, focus: (selector: string) => { next.current = selector; } };
}

export function WsMockEditor({ f, check, set }: { f: WsMockForm; check?: WsMockCheck; set: (patch: Partial<ActionFields>) => void }) {
  const patch = (p: Partial<WsMockForm>) => set({ wsMock: { ...f, ...p } });
  const { box, focus } = useFocusNext();
  const rest = moreText(f);
  const [more, setMore] = useState(!!rest);
  const { replies } = f;
  const setReply = (i: number, p: Partial<WsReplyForm>) => patch({ replies: replaced(replies, i, { ...replies[i], ...p }) });
  const move = (from: number, to: number) => {
    const list = without(replies, from);
    list.splice(to, 0, replies[from]);
    patch({ replies: list });
    // At the end of the way the button is off: the other one takes over.
    focus(`#ws-reply-${to} .ws-${to < from ? (to > 0 ? 'up' : 'down') : to < list.length - 1 ? 'down' : 'up'}`);
  };
  const silent = !rest && f.onOpen.every(isBlankRow) && replies.every((r) => !r.contains && r.messages.every(isBlankRow));
  const showMore = more || !!check?.more;
  return (
    <div class="ws-mock" ref={box}>
      <div class="hint">
        Takes the place of the server for matching WebSocket connections: the app connects, and gets only what is set here.
      </div>

      <fieldset>
        <legend>When the connection opens, send</legend>
        <Messages id="open" name="at the start" rows={f.onOpen} checks={check?.onOpen} focus={focus}
          placeholder={'{"type":"welcome"}'} onChange={(onOpen) => patch({ onOpen })} />
      </fieldset>

      <fieldset>
        <legend>When the app sends a message</legend>
        <div class="hint">The first reply that fits answers it; a message that fits none gets no answer.</div>
        {replies.length > 0 && (
          <ol class="ws-replies" aria-label="Replies">
            {replies.map((r, i) => {
              const c = check?.replies[i];
              const wrong = !!c && !!(c.contains || c.times || c.messages.some((m) => m.text || m.delayMs));
              const open = wrong || (r.open ?? replies.length <= REPLIES_OPEN);
              return (
                <li key={i} id={`ws-reply-${i}`} class="ws-reply">
                  <div class="ws-reply-head">
                    {replies.length > REPLIES_OPEN ? (
                      <button type="button" class="ws-toggle" aria-expanded={open} disabled={wrong} title={wrong ? 'Something in it is not right' : undefined}
                        onClick={() => setReply(i, { open: !open })}>
                        <Icon name={open ? 'chevronDown' : 'chevronRight'} />
                        <span class="ws-reply-name">Reply {i + 1}</span>
                        {!open && <span class="muted ws-reply-sum"><bdi>{replyText(r)}</bdi></span>}
                      </button>
                    ) : <span class="ws-reply-name">Reply {i + 1}</span>}
                    <span class="spacer" />
                    {replies.length > 1 && (
                      <>
                        <Button kind="icon" class="ws-up" title={`Move reply ${i + 1} up`} disabled={i === 0} onClick={() => move(i, i - 1)}><Icon name="up" /></Button>
                        <Button kind="icon" class="ws-down" title={`Move reply ${i + 1} down`} disabled={i === replies.length - 1} onClick={() => move(i, i + 1)}><Icon name="down" /></Button>
                      </>
                    )}
                    <Button kind="icon" title={`Remove reply ${i + 1}`}
                      onClick={() => { patch({ replies: without(replies, i) }); focus('.ws-add-reply'); }}><Icon name="close" /></Button>
                  </div>
                  {open && (
                    <>
                      <div class="field-row">
                        <label class="field grow">
                          <span>When the message contains</span>
                          <input class="mono ws-contains" dir="auto" value={r.contains} placeholder={'any message, e.g. "type":"ping"'} spellcheck={false}
                            {...described(`ws-r${i}-contains`, c?.contains)} onInput={(e) => setReply(i, { contains: value(e) })} />
                        </label>
                        <label class="field small-field" title="After that, the next reply that fits answers">
                          <span>How often</span>
                          <input value={r.times} inputMode="numeric" placeholder="always" {...described(`ws-r${i}-times`, c?.times)}
                            onInput={(e) => setReply(i, { times: value(e) })} />
                        </label>
                      </div>
                      <Wrong id={`ws-r${i}-contains`} why={c?.contains} />
                      <Wrong id={`ws-r${i}-times`} why={c?.times} />
                      <div class="field-label">Answer with</div>
                      <Messages id={`r${i}`} name={`of reply ${i + 1}`} rows={r.messages} checks={c?.messages} focus={focus}
                        placeholder={'{"type":"pong"}'} onChange={(messages) => setReply(i, { messages })} />
                      {(r.contains || r.times || !r.messages.length) && r.messages.every(isBlankRow) && (
                        <div class="hint">Nothing to send: the app gets no answer to such a message.</div>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ol>
        )}
        <button type="button" class="link ws-add-reply" disabled={replies.length >= WS_MOCK_LIMITS.replies}
          onClick={() => {
            patch({ replies: [...replies, { ...newWsReply(), open: true }] });
            focus(`#ws-reply-${replies.length} .ws-contains`);
          }}>+ Add reply</button>
        {replies.length >= WS_MOCK_LIMITS.replies && <span class="hint"> At most {WS_MOCK_LIMITS.replies} replies.</span>}
        <div class="hint">
          In an answer <code>{'{{$.id}}'}</code> stands for the <code>id</code> in the app's message: write <code>{'"id":{{$.id}}'}</code>, or{' '}
          <code>{'"id":"{{$.id}}"'}</code> when it is a text there.
        </div>
      </fieldset>

      <div class="ws-more">
        <button type="button" class="ws-toggle" aria-expanded={showMore} disabled={!!check?.more} onClick={() => setMore(!more)}>
          <Icon name={showMore ? 'chevronDown' : 'chevronRight'} />
          <span class="ws-reply-name">More</span>
          <span class="muted ws-reply-sum">{showMore ? '' : rest || 'repeat a message, close the connection, subprotocol'}</span>
        </button>
        {showMore && <More f={f} check={check} patch={patch} focus={focus} />}
      </div>
      {silent && <div class="hint ws-silent">Nothing is set yet: the connection would open, and the app would hear nothing.</div>}
      {check?.all && <div class="msg error">{check.all}</div>}
    </div>
  );
}

function More({ f, check, patch, focus }: {
  f: WsMockForm; check?: WsMockCheck; patch: (p: Partial<WsMockForm>) => void; focus: (selector: string) => void;
}) {
  const field = (key: 'repeatEvery' | 'repeatTimes' | 'closeAfter' | 'closeCode' | 'closeReason' | 'protocol', label: string, placeholder: string, cls = 'small-field') => (
    <label class={`field ${cls}`}>
      <span>{label}</span>
      <input value={f[key]} inputMode={cls === 'small-field' ? 'numeric' : undefined} placeholder={placeholder} spellcheck={false} {...described(`ws-${key}`, check?.[key])}
        onInput={(e) => patch({ [key]: value(e) })} />
    </label>
  );
  const errors = (...keys: ('repeatEvery' | 'repeatTimes' | 'closeAfter' | 'closeCode' | 'closeReason' | 'protocol')[]) =>
    keys.map((k) => <Wrong key={k} id={`ws-${k}`} why={check?.[k]} />);
  return (
    <>
      <fieldset>
        <legend>Again and again, send</legend>
        <Messages id="repeat" name="that is repeated" rows={f.repeat} checks={check?.repeat} focus={focus}
          placeholder={'{"type":"price","value":42}'} onChange={(repeat) => patch({ repeat })} />
        {f.repeat.length > 0 && (
          <div class="field-row">
            {field('repeatEvery', 'Every (ms)', '1000')}
            {field('repeatTimes', 'How often', 'always')}
          </div>
        )}
        {errors('repeatEvery', 'repeatTimes')}
      </fieldset>
      <fieldset>
        <legend>Close the connection</legend>
        <div class="field-row">
          {field('closeAfter', 'After (ms)', 'never')}
          {field('closeCode', 'Code', '1000')}
          {field('closeReason', 'Reason', 'optional', 'grow')}
        </div>
        {errors('closeAfter', 'closeCode', 'closeReason')}
      </fieldset>
      <div class="field-row">{field('protocol', 'Subprotocol', 'the first one the app offers', 'grow')}</div>
      {errors('protocol')}
    </>
  );
}

/** Messages that go out one after the other, each after its own delay. */
function Messages({ id, name, rows, checks, placeholder, onChange, focus }: {
  id: string; name: string; rows: WsRow[]; checks?: WsRowCheck[]; placeholder: string; onChange: (rows: WsRow[]) => void; focus: (selector: string) => void;
}) {
  const [all, setAll] = useState(false);
  const wrong = checks?.some((c, i) => i >= ROWS_SHOWN && (c.text || c.delayMs));
  const shown = all || wrong || rows.length <= ROWS_SHOWN ? rows : rows.slice(0, ROWS_SHOWN);
  const full = rows.length >= WS_MOCK_LIMITS.messages;
  const setRow = (i: number, p: Partial<WsRow>) => {
    const { empty, ...row } = rows[i];
    // An empty message stays one until something is typed into it.
    onChange(replaced(rows, i, { ...row, ...(empty && p.text === undefined ? { empty } : {}), ...p }));
  };
  return (
    <div class="ws-messages" id={`ws-${id}`}>
      {shown.map((r, i) => {
        const c = checks?.[i];
        const json = wsJsonNote(r);
        const label = `Message ${i + 1} ${name}`;
        const at = `ws-${id}-${i}`;
        return (
          <div key={i} class="ws-message" role="group" aria-label={label}>
            <textarea class="code-input" dir="auto" rows={Math.min(6, Math.max(2, r.text.split('\n', 7).length))} spellcheck={false} value={r.text}
              aria-label={label} {...described(`${at}-text`, c?.text)} placeholder={r.empty ? '(an empty message)' : r.binary ? 'AAECAw==' : placeholder}
              onInput={(e) => setRow(i, { text: value(e) })} />
            <div class="ws-message-set">
              <label class="ws-delay">after <input value={r.delayMs} inputMode="numeric" placeholder="0" aria-label={`Delay of ${label.toLowerCase()}, milliseconds`}
                {...described(`${at}-delay`, c?.delayMs)} onInput={(e) => setRow(i, { delayMs: value(e) })} /> ms</label>
              <label class="check" title="The box holds a binary message as base64"><input type="checkbox" checked={r.binary} onChange={() => setRow(i, { binary: !r.binary })} /> base64</label>
              <span class="spacer" />
              <Button kind="icon" title={`Remove ${label.toLowerCase()}`} onClick={() => { onChange(without(rows, i)); focus(`#ws-${id} .ws-add`); }}>
                <Icon name="close" />
              </Button>
            </div>
            <Wrong id={`${at}-text`} why={c?.text} />
            <Wrong id={`${at}-delay`} why={c?.delayMs} />
            {json && !c?.text && <div class="hint warn-text">{json}</div>}
          </div>
        );
      })}
      <div class="ws-message-more">
        <button type="button" class="link ws-add" disabled={full}
          onClick={() => { onChange([...rows, newWsRow()]); setAll(true); focus(`#ws-${id} .ws-message:nth-of-type(${rows.length + 1}) textarea`); }}>
          + Add message
        </button>
        {full && <span class="hint">At most {WS_MOCK_LIMITS.messages} messages.</span>}
        {shown.length < rows.length && <button type="button" class="link" onClick={() => setAll(true)}>Show all {rows.length} messages</button>}
      </div>
    </div>
  );
}

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** One line for a closed reply: `"type":"ping" → {"type":"pong"}, +2`. */
export function replyText(r: WsReplyForm): string {
  const sent = r.messages.filter((m) => !isBlankRow(m));
  const first = !sent.length ? 'no answer' : sent[0].binary ? 'binary' : clip(sent[0].text.replace(/\s+/g, ' '), 60) || '(empty)';
  return `${r.contains ? clip(r.contains, 60) : 'any message'} → ${first}${sent.length > 1 ? `, +${sent.length - 1}` : ''}`;
}

/** What is set under "More", '' when nothing is. */
export function moreText(f: WsMockForm): string {
  const n = f.repeat.filter((r) => !isBlankRow(r)).length;
  const ms = (s: string) => (/^\d+$/.test(s.trim()) ? shortMs(+s) : s);
  return [
    n ? `${n} message${n === 1 ? '' : 's'} every ${ms(f.repeatEvery)}` : '',
    f.closeAfter.trim() || f.closeCode.trim() || f.closeReason ? `closes after ${ms(f.closeAfter) || '?'}` : '',
    f.protocol.trim(),
  ].filter(Boolean).join(', ');
}
