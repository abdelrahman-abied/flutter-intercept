// CONTRACTS §26.4: app errors next to Issues, the badge in the list and the line at the top of a request's detail. The text of
// an error and every name in it come from the app: they are shown as text, isolated (dir="auto"), so right-to-left text
// can't turn our own words around.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp } from '../context';
import type { AppError, ErrorLink, Exchange } from '../protocol';
import {
  BADGE, type Blame, blameTitle, errorKey, errorOrigin, errorsByExchange, errorTitle, GONE, LEAD, reasonWords,
} from '../appErrors';
import { clipName } from '../collections';
import { exchangeById, visibleErrors } from '../state';
import { formatTime, fullFrameLocation, shortFrameLocation } from '../util';
import { appLabel } from '../apps';
import { routeLabel } from './actions';
import { appOfError, useAppOf } from './Apps';
import { Button, StatusText } from './bits';
import { Flyout, focusFilter } from './Flyout';
import { Icon } from './Icon';
import { StackFrames } from './StackFrames';

/** Why a request and an error belong together: the only place that says it, for the list, its badge and the detail. */
export function ErrorReason({ link, durationMs }: { link: ErrorLink; durationMs?: number }) {
  return (
    <span class="err-reason">
      {reasonWords(link, durationMs).map((w, i) => (typeof w === 'string' ? w : <code key={i} dir="auto">{w.code}</code>))}
    </span>
  );
}

/** The errors by request, without the hidden ones. */
export function useBlame(): ReadonlyMap<string, Blame[]> {
  const { state } = useApp();
  const { appErrors, hiddenErrors } = state.insight;
  return useMemo(() => errorsByExchange(visibleErrors({ appErrors, hiddenErrors })), [appErrors, hiddenErrors]);
}

export function ErrorBadge({ blame, durationMs }: { blame: Blame[]; durationMs?: number }) {
  const { confidence } = blame[0].link;
  return (
    <span class={`badge mini err-badge eb-${confidence}`} title={blameTitle(blame, durationMs)}>
      <Icon name="warning" /><span class="err-word">{BADGE[confidence]}</span>
    </span>
  );
}

export function AppErrorsControl() {
  const { state, dispatch } = useApp();
  const btn = useRef<HTMLButtonElement>(null);
  const { appErrors, hiddenErrors, panel } = state.insight;
  const open = panel?.kind === 'errors';
  const none = !appErrors.length;
  // Without errors there is no list: it must not come back by itself, and take the focus, with the next one.
  useEffect(() => {
    if (!none || !open) return;
    dispatch({ type: 'openPanel' });
    if (!document.activeElement || document.activeElement === document.body) focusFilter();
  }, [none, open]);
  if (none) return null;
  const visible = visibleErrors(state.insight);
  const off = appErrors.length - visible.length;
  const close = (restoreFocus: boolean) => { dispatch({ type: 'openPanel' }); if (restoreFocus) btn.current?.focus(); };
  return (
    <>
      <button ref={btn} type="button" class="toggle panel-toggle errors-toggle" aria-haspopup="dialog" aria-expanded={open}
        title={`Errors the app reported, with the request each one points to${off ? ` — ${off} hidden` : ''}`}
        onClick={() => dispatch({ type: 'openPanel', panel: open ? undefined : { kind: 'errors' } })}>
        <Icon name="warning" /> App errors<span class={`count${visible.length ? ' err-count' : ''}`}>{visible.length}</span>
      </button>
      {open && <ErrorsList key={panel.errorId} visible={visible} hidden={appErrors.filter((e) => hiddenErrors.includes(errorKey(e)))}
        focusId={panel.errorId} toggle={btn} onClose={close} />}
    </>
  );
}

function ErrorsList({ visible, hidden, focusId, toggle, onClose }: {
  visible: AppError[]; hidden: AppError[]; focusId?: string; toggle: { current: HTMLButtonElement | null }; onClose: (restoreFocus: boolean) => void;
}) {
  const { dispatch } = useApp();
  const [showHidden, setShowHidden] = useState(() => hidden.some((e) => e.id === focusId));
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusId) document.getElementById(`err-${focusId}`)?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const hide = (e: AppError, value: boolean) => {
    dispatch({ type: 'hideError', key: errorKey(e), hidden: value });
    title.current?.focus(); // the button that had the focus is gone
  };
  const row = (e: AppError, isHidden: boolean) => (
    <ErrorRow key={errorKey(e)} error={e} isHidden={isHidden} marked={e.id === focusId} onHide={() => hide(e, !isHidden)}
      onShow={(id) => { dispatch({ type: 'showExchange', id }); toggle.current?.focus(); }} />
  );
  const newestFirst = (l: AppError[]) => [...l].reverse();
  return (
    <Flyout id="errors-title" title="Errors the app reported" titleRef={title} toggle={toggle} onClose={onClose}>
      <p class="hint">
        Uncaught exceptions and what Flutter reports. A request is named only where something in it fits the error; the time
        alone never counts.
      </p>
      {visible.length > 0
        ? <ul class="issues" aria-label="App errors">{newestFirst(visible).map((e) => row(e, false))}</ul>
        : <p class="muted">All app errors are hidden.</p>}
      {hidden.length > 0 && (
        <button type="button" class="link issues-hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>
          {showHidden ? 'Hidden app errors' : 'Show hidden app errors'} ({hidden.length})
        </button>
      )}
      {hidden.length > 0 && showHidden && <ul class="issues" aria-label="Hidden app errors">{newestFirst(hidden).map((e) => row(e, true))}</ul>}
    </Flyout>
  );
}

function ErrorRow({ error: e, isHidden, marked, onHide, onShow }: {
  error: AppError; isHidden: boolean; marked: boolean; onHide: () => void; onShow: (exchangeId: string) => void;
}) {
  const { state, post } = useApp();
  const [details, setDetails] = useState(false);
  const title = errorTitle(e.message);
  const from = useAppOf()(e.app ?? appOfError(e.links, (id) => exchangeById(state, id)));
  const more = e.message.trim() !== title;
  const app = e.appFrame !== undefined ? e.frames[e.appFrame] : undefined;
  return (
    <li id={`err-${e.id}`} class={`issue app-error${isHidden ? ' is-hidden' : ''}${marked ? ' marked' : ''}`}>
      <div class="issue-line">
        <span class="issue-what err-title" dir="auto">{title}</span>
        {e.count > 1 && <span class="badge mini err-times" title={`Last at ${formatTime(e.lastAt).slice(0, 8)}`}>{e.count} times</span>}
        <span class="issue-buttons">
          {(more || e.frames.length > 0) && (
            <Button expanded={details} onClick={() => setDetails(!details)} title={details ? 'Hide the whole message and the stack' : 'The whole message and the stack'}>
              Details<span class="sr-only"> of {title}</span>
            </Button>
          )}
          <Button onClick={onHide} title={isHidden ? 'List, count and mark this error again' : 'Don\'t list, count or mark this error any more (it can be shown again)'}>
            {isHidden ? 'Show again' : 'Hide'}<span class="sr-only"> {title}</span>
          </Button>
        </span>
      </div>
      <div class="issue-sub">
        <span>{formatTime(e.at).slice(0, 8)}</span>
        {from && <span class="err-app" title="The app that reported it"><bdi>{appLabel(from)}</bdi></span>}
        <span dir="auto">{errorOrigin(e)}</span>
        {app ? (
          <span class="issue-source">
            at{' '}
            <button type="button" class="link" title={`Open ${fullFrameLocation(app)} in the editor`} onClick={() => post({ type: 'openErrorSource', id: e.id })}>
              {app.fn || '<anonymous>'} <span class="mono">{shortFrameLocation(app)}</span>
            </button>
          </span>
        ) : <span>no line of the app in the stack</span>}
      </div>
      {e.links.length > 0 && (
        <ul class="err-links" aria-label="Requests">
          {e.links.map((l) => <LinkRow key={l.exchangeId} link={l} ex={exchangeById(state, l.exchangeId)} onShow={() => onShow(l.exchangeId)} />)}
        </ul>
      )}
      {details && (
        <div class="err-details">
          {more && <pre class="code" dir="auto">{e.message}</pre>}
          {e.frames.length > 0 && <StackFrames frames={e.frames} appFrame={e.appFrame} onOpen={(frame) => post({ type: 'openErrorSource', id: e.id, frame })} />}
        </div>
      )}
    </li>
  );
}

function LinkRow({ link, ex, onShow }: { link: ErrorLink; ex?: Exchange; onShow: () => void }) {
  const route = ex && clipName(routeLabel(ex), 160);
  return (
    <li class={`err-link el-${link.confidence}`}>
      <span class="err-link-text">
        <span class="err-lead">{LEAD[link.confidence]}:</span>{' '}
        {ex && <><code class="err-route" dir="auto" title={`${ex.method} ${ex.url}`}>{route}</code> <StatusText ex={ex} /> — </>}
        <ErrorReason link={link} durationMs={ex?.durationMs} />
        {!ex && <span class="muted"> ({GONE})</span>}
      </span>
      {ex && <Button onClick={onShow} title={`Select ${ex.method} ${ex.url} in the list`}>Show request<span class="sr-only"> {route}</span></Button>}
    </li>
  );
}

/** At the top of a request's detail: the app error it is linked to, why, and what to do next. */
export function ErrorLine({ ex, blame, onMock, mockOff }: { ex: Exchange; blame: Blame[]; onMock: () => void; mockOff?: string }) {
  const { dispatch, post } = useApp();
  const { error, link } = blame[0];
  const likely = link.confidence === 'likely';
  const app = error.appFrame !== undefined ? error.frames[error.appFrame] : undefined;
  return (
    <div class={`msg ${likely ? 'error' : 'info'} app-error-line`} role="note" aria-label="App error">
      <span class="err-line-text" title={blameTitle(blame, ex.durationMs)}>
        <strong>{likely ? 'Likely caused an app error' : 'App error nearby, possibly related'}:</strong>{' '}
        <span dir="auto">{errorTitle(error.message).replace(/([^.])\.$/, '$1')}</span> — <ErrorReason link={link} durationMs={ex.durationMs} />
      </span>
      <span class="err-line-buttons">
        {app && <Button onClick={() => post({ type: 'openErrorSource', id: error.id })} title={`Open ${fullFrameLocation(app)} in the editor`}>Open line</Button>}
        <Button onClick={onMock} disabled={!!mockOff} title={mockOff ?? 'Create a mock rule from this answer, then change it to see how the app takes it'}>Mock this</Button>
        <Button onClick={() => dispatch({ type: 'openPanel', panel: { kind: 'errors', errorId: error.id } })} title="Show it in the list of app errors">
          {blame.length > 1 ? `All ${blame.length} errors` : 'Show error'}
        </Button>
      </span>
    </div>
  );
}
