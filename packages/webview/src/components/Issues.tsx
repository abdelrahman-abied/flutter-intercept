// CONTRACTS §25.4: the count of duplicate requests and N+1 in the filter row, the list it opens, and the chip that says
// (and ends) "only the requests of this issue".
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../context';
import type { TrafficIssue } from '../protocol';
import { ISSUE_KIND, ISSUE_TITLE, issueFacts, issueLabel, issueLocation } from '../issues';
import { Button } from './bits';
import { Icon } from './Icon';

/** For a control that is gone after its click: the keyboard stays in the filter row. */
const focusFilter = () => document.querySelector<HTMLElement>('.filter-text')?.focus();

export function IssuesControl() {
  const { state } = useApp();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const issues = state.trafficIssues;
  // Without issues there is no list: it must not come back by itself, and take the focus, with the next one.
  useEffect(() => {
    if (issues.length || !open) return;
    setOpen(false);
    if (!document.activeElement || document.activeElement === document.body) focusFilter();
  }, [issues.length, open]);
  if (!issues.length) return null;
  const hidden = new Set(state.hiddenIssues);
  const visible = issues.filter((i) => !hidden.has(i.id));
  const off = issues.length - visible.length;
  const close = (restoreFocus: boolean) => { setOpen(false); if (restoreFocus) btn.current?.focus(); };
  return (
    <>
      <button ref={btn} type="button" class="toggle issues-toggle" aria-haspopup="dialog" aria-expanded={open}
        title={`Duplicate requests and N+1 (one request per item of a list)${off ? ` — ${off} hidden` : ''}`}
        onClick={() => setOpen(!open)}>
        <Icon name="repeat" /> Issues<span class="count">{visible.length}</span>
      </button>
      {open && <IssuesList visible={visible} hidden={issues.filter((i) => hidden.has(i.id))} toggle={btn} onClose={close} />}
    </>
  );
}

/** With less room than this below the toolbar, the list covers the toolbar too. */
const MIN_ROOM = 200;

/** Keeps the list inside the panel: it hangs from the toolbar, whose height depends on the width. */
function placePanel(el: HTMLElement): void {
  el.style.top = '';
  const top = el.getBoundingClientRect().top;
  const height = window.innerHeight;
  const room = height - top - 8;
  const over = room < MIN_ROOM && room < el.scrollHeight;
  if (over) el.style.top = `${el.offsetTop - top + 4}px`;
  el.style.maxHeight = `${Math.floor(over ? height - 12 : Math.min(room, Math.max(MIN_ROOM, height * 0.6)))}px`;
}

function IssuesList({ visible, hidden, toggle, onClose }: {
  visible: TrafficIssue[]; hidden: TrafficIssue[]; toggle: { current: HTMLButtonElement | null }; onClose: (restoreFocus: boolean) => void;
}) {
  const { dispatch } = useApp();
  const [showHidden, setShowHidden] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const outside = (t: EventTarget | null) => t instanceof Node && !ref.current?.contains(t) && !toggle.current?.contains(t);
  useLayoutEffect(() => {
    const place = () => ref.current && placePanel(ref.current);
    place();
    title.current?.focus();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, []);
  useEffect(() => {
    const onDown = (e: Event) => { if (outside(e.target)) onClose(false); };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, []);
  const hide = (id: string, value: boolean) => {
    dispatch({ type: 'hideIssue', id, hidden: value });
    title.current?.focus(); // the button that had the focus is gone
  };
  const show = (id: string) => { dispatch({ type: 'showIssue', id }); onClose(true); };
  return (
    <section ref={ref} class="issues-panel" role="dialog" aria-labelledby="issues-title"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(true); } }}
      onFocusOut={(e) => { if (outside(e.relatedTarget)) onClose(false); }}>
      <div class="issues-head">
        <h2 id="issues-title" ref={title} tabIndex={-1}>Requests the app could avoid</h2>
        <span class="spacer" />
        <Button kind="icon" title="Close (Esc)" onClick={() => onClose(true)}><Icon name="close" /></Button>
      </div>
      <p class="hint">Identical requests, and one request per item of a list (N+1). Judged from the traffic: nothing is blocked or changed.</p>
      {visible.length > 0
        ? <ul class="issues" aria-label="Issues">{visible.map((i) => <IssueRow key={i.id} issue={i} onShow={show} onHide={hide} />)}</ul>
        : <p class="muted">All issues are hidden.</p>}
      {hidden.length > 0 && (
        <button type="button" class="link issues-hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>
          {showHidden ? 'Hidden issues' : 'Show hidden issues'} ({hidden.length})
        </button>
      )}
      {hidden.length > 0 && showHidden && (
        <ul class="issues" aria-label="Hidden issues">{hidden.map((i) => <IssueRow key={i.id} issue={i} isHidden onShow={show} onHide={hide} />)}</ul>
      )}
    </section>
  );
}

function IssueRow({ issue: i, isHidden, onShow, onHide }: {
  issue: TrafficIssue; isHidden?: boolean; onShow: (id: string) => void; onHide: (id: string, hidden: boolean) => void;
}) {
  const { post } = useApp();
  const label = issueLabel(i);
  const src = i.source;
  return (
    <li class={`issue${isHidden ? ' is-hidden' : ''}`}>
      <div class="issue-line">
        <span class={`badge issue-kind ik-${i.kind === 'n+1' ? 'nplus1' : i.kind}`} title={ISSUE_TITLE[i.kind]}>{ISSUE_KIND[i.kind]}</span>
        <span class="issue-what">
          <span class="method">{i.method}</span> <code class="issue-route">{i.route}</code> <span class="muted issue-host">{i.host}</span>
        </span>
        <span class="issue-buttons">
          <Button onClick={() => onShow(i.id)}
            title={i.count > i.ids.length ? `Show ${i.ids.length} of these ${i.count} requests in the list` : 'Show only these requests in the list'}>
            Show requests<span class="sr-only"> of {label}</span>
          </Button>
          <Button onClick={() => onHide(i.id, !isHidden)} title={isHidden ? 'List and count this issue again' : 'Don\'t list or count this issue any more (it can be shown again)'}>
            {isHidden ? 'Show again' : 'Hide'}<span class="sr-only"> {label}</span>
          </Button>
        </span>
      </div>
      <div class="issue-sub">
        <span>{issueFacts(i)}</span>
        {src && (
          <span class="issue-source">
            from{' '}
            <button type="button" class="link" title={`Open ${src.location} in the editor`}
              onClick={() => post({ type: 'openSource', id: src.exchangeId, frame: src.frame })}>
              {src.fn || '<anonymous>'} <span class="mono">{issueLocation(src.location)}</span>
            </button>
          </span>
        )}
      </div>
    </li>
  );
}

/** What narrows the list or waits for a second request, each with its way out (CONTRACTS §25.4 / §25.5). */
export function FilterChip({ text, title, action, onClear }: { text: string; title: string; action: string; onClear: () => void }) {
  return (
    <button type="button" class="toggle chip" title={title} onClick={() => { onClear(); focusFilter(); }}>
      <span class="chip-text">{text}</span><span class="sr-only"> — {action}</span><Icon name="close" />
    </button>
  );
}
