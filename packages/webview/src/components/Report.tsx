// CONTRACTS §28.3: Copy as… → Report…: a text about one request for a colleague. It is made to be sent, so it is shown before anything is copied.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../context';
import type { ReportView } from '../state/help';
import { HELP_WAIT_MS } from '../state/help';
import { Button } from './bits';
import { trapTab } from './Certificates';
import { focusFilter } from './Flyout';
import { Icon } from './Icon';

export const REPORT_NOTE = 'Secrets that were recognised are removed. Read it before you send it.';

export function ReportDialog() {
  const { state } = useApp();
  const r = state.help.report;
  return r ? <Dialog key={r.id} r={r} /> : null;
}

/** False when the text could not be put on the clipboard: some IDE browsers don't allow it. */
async function copyFrom(el: HTMLTextAreaElement | null, text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    el?.focus();
    el?.select();
    try { return document.execCommand('copy'); } catch { return false; }
  }
}

function Dialog({ r }: { r: ReportView }) {
  const { dispatch, post } = useApp();
  const ref = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState<'yes' | 'no'>();
  const ready = r.markdown !== undefined;
  const waiting = r.askedAt !== undefined;

  useLayoutEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    title.current?.focus();
    return () => { if (opener?.isConnected && opener !== document.body) opener.focus(); else setTimeout(focusFilter, 0); };
  }, []);
  useEffect(() => {
    if (r.askedAt === undefined) return;
    const t = setTimeout(() => dispatch({ type: 'reportLate' }), Math.max(0, r.askedAt + HELP_WAIT_MS - Date.now()));
    return () => clearTimeout(t);
  }, [r.askedAt]);
  useLayoutEffect(() => {
    const el = area.current;
    if (!ready || !el) return;
    // A text field starts at its end; this is read from the start.
    el.setSelectionRange(0, 0);
    el.scrollTop = 0;
    // The text is what to read next, unless the user is somewhere else already.
    if (document.activeElement === title.current) el.focus();
  }, [ready]);

  const close = () => dispatch({ type: 'closeReport' });
  const again = () => {
    title.current?.focus(); // the button goes away
    dispatch({ type: 'reportAsked', id: r.id, label: r.label, at: Date.now() });
    post({ type: 'makeReport', id: r.id });
  };
  const copy = async () => setCopied(await copyFrom(area.current, r.markdown!) ? 'yes' : 'no');
  const save = () => {
    setCopied(undefined);
    dispatch({ type: 'reportSaving' });
    post({ type: 'saveReport', id: r.id });
  };
  const keys = /mac/i.test(navigator.platform) ? '⌘C' : 'Ctrl+C';
  return (
    <div class="modal-backdrop">
      <div ref={ref} class="modal report-dialog" role="dialog" aria-modal="true" aria-labelledby="report-title" aria-describedby="report-note"
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
          trapTab(e, ref.current);
        }}>
        <div class="modal-head">
          <h2 id="report-title" ref={title} tabIndex={-1}>Report: <bdi>{r.label}</bdi></h2>
          <span class="spacer" />
          <Button kind="icon" title="Close (Esc)" onClick={close}><Icon name="close" /></Button>
        </div>
        <div class="modal-body">
          {!r.problem || ready ? <p id="report-note" class="report-note"><Icon name="warning" /> <span>{REPORT_NOTE}</span></p> : null}
          {ready ? (
            <textarea ref={area} class="report-text code" readOnly value={r.markdown} aria-label="Report as text" spellcheck={false} />
          ) : (
            <p class={waiting ? 'report-wait' : 'report-idle'} role="status">{waiting && <><span class="connection-spinner" aria-hidden="true" /> Making the report…</>}</p>
          )}
          {r.problem && <div class="msg error" role="alert">{r.problem}</div>}
        </div>
        <div class="modal-actions">
          <span class="report-done" role="status">
            {copied === 'yes' ? 'Copied.' : copied === 'no' ? `It couldn't be copied from here. The text is selected: press ${keys}.` : r.saved}
          </span>
          <span class="spacer" />
          {!ready && !waiting && <Button kind="primary" onClick={again}>Try again</Button>}
          {(ready || waiting) && <Button kind="primary" disabled={!ready} onClick={() => void copy()}><Icon name="copy" /> Copy</Button>}
          {(ready || waiting) && <Button disabled={!ready} onClick={save} title="Save it as a Markdown file">Save…</Button>}
        </div>
      </div>
    </div>
  );
}
