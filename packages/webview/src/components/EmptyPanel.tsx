// The Traffic view without a row: before the first request (CONTRACTS §28.1, §28.2), or when the filters hide all of them.
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../context';
import { hasActiveFilters, hiddenBrowserCount, shownExchanges, shownFile } from '../state';
import { bodySearching } from '../state/bodies';
import { HELP_WAIT_MS, type NoTrafficView } from '../state/help';
import { actionLabel, answersTitle, LOOKS_ONLY } from '../noTraffic';
import type { NoTrafficAnswer } from '../protocol';
import { Button } from './bits';
import { BodySearchNote } from './BodyPreview';
import { focusFilter } from './Flyout';
import { inIde } from './Toolbar';

const SAMPLE_WAIT_MS = 5000;

export function EmptyState() {
  const { state, post } = useApp();
  const { status, connected } = state;
  return (
    <div class="empty-pane">
      <div class="empty">
        <h2>No traffic yet</h2>
        {inIde()
          ? <p class="lead">Run or debug your Flutter app from the IDE — traffic appears here.</p>
          : <p class="lead">Press <kbd>F5</kbd> to run your Flutter app — traffic appears here.</p>}
        {connected && !status.interceptEnabled && (
          <p class="msg warn">Interception is off — turn it on in the toolbar, then restart the app{inIde() ? '' : ' (F5)'}.</p>
        )}
        <NoTrafficHelp ask sample />
        <p class="muted">
          No code changes needed: Flutter Intercept routes the app's <code>dart:io</code> HTTP (Dio, http, HttpClient) through
          a local proxy while you debug.
        </p>
        <p class="muted">
          {!connected
            ? (inIde() ? 'Connecting to Flutter Intercept…' : 'Connecting to the extension…')
            : status.proxyRunning
              ? `Proxy listening on port ${status.port ?? '?'} · ${status.sessions} debug session${status.sessions === 1 ? '' : 's'}.`
              : 'The proxy starts with your first Flutter debug session.'}
        </p>
        <p class="muted">
          Or read a file: <button type="button" class="link" onClick={() => post({ type: 'openTrafficFile' })}>open a HAR file</button> from
          a colleague, a browser or an earlier export.
        </p>
      </div>
    </div>
  );
}

export function EmptyList() {
  const { state, dispatch } = useApp();
  const all = shownExchanges(state);
  const file = shownFile(state);
  const hidden = hiddenBrowserCount(all, state.filters);
  const filtered = hasActiveFilters(state.filters);
  const others = all.length - hidden;
  if (bodySearching(state)) return <BodySearchNote />;
  if (!all.length) return <div class="empty small"><p>{file ? 'This file holds no request that can be shown.' : 'No traffic yet.'}</p></div>;
  return (
    <div class="empty-pane">
      <div class="empty small">
        <p>
          {filtered
            ? <><strong>No exchanges match the filters.</strong>{others > 0 && ` They hide ${others === 1 ? 'the only request' : `all ${others.toLocaleString('en-US')} requests`} ${file ? 'here' : 'so far'}.`}</>
            : 'Only browser traffic so far.'}
          {hidden > 0 && ` ${hidden} browser-internal exchange${hidden === 1 ? ' is' : 's are'} hidden.`}
        </p>
        <NoTrafficHelp ask={!file}>
          {filtered && <Button kind="primary" onClick={() => { dispatch({ type: 'clearFilters' }); focusFilter(); }}>Clear filters</Button>}
          {hidden > 0 && <Button onClick={() => { dispatch({ type: 'setFilters', patch: { showBrowser: true } }); focusFilter(); }}>Show browser traffic</Button>}
        </NoTrafficHelp>
      </div>
    </div>
  );
}

/**
 * The question, its answers in the same place, and (before the first request) made-up traffic to look around in. `ask`: also while
 * filters hide everything, for who looks for one app among others; not for a file, which has no app.
 */
function NoTrafficHelp({ ask: asks, sample, children }: { ask: boolean; sample?: boolean; children?: ComponentChildren }) {
  const { state, dispatch, post } = useApp();
  const view = state.help.noTraffic;
  const ref = useRef<HTMLDivElement>(null);
  const waiting = view?.askedAt !== undefined;
  useEffect(() => {
    if (view?.askedAt === undefined) return;
    const t = setTimeout(() => dispatch({ type: 'noTrafficLate' }), Math.max(0, view.askedAt + HELP_WAIT_MS - Date.now()));
    return () => clearTimeout(t);
  }, [view?.askedAt]);
  // It goes away by itself when requests arrive: the keyboard must not be left nowhere, and the answers are over.
  useLayoutEffect(() => () => {
    if (ref.current?.contains(document.activeElement)) setTimeout(focusFilter, 0);
    dispatch({ type: 'noTrafficDone' });
  }, []);
  const ask = () => {
    if (waiting) return;
    dispatch({ type: 'noTrafficAsked', at: Date.now() });
    post({ type: 'explainNoTraffic' });
  };
  return (
    <div ref={ref} class="no-traffic">
      <div class="empty-actions">
        {children}
        {/* One button for all three, so that the focus stays on it. */}
        {asks && <button type="button" class={`btn ${sample && !view ? 'btn-primary' : 'btn-secondary'}`} aria-disabled={waiting} onClick={ask}
          title="Looks at the settings, the running apps and their connection to Flutter Intercept">
          {waiting ? 'Checking…' : view ? 'Check again' : 'Why is there no traffic?'}
        </button>}
        {sample && <SampleButton />}
      </div>
      <Answers view={view} />
    </div>
  );
}

function SampleButton() {
  const { state, dispatch, post } = useApp();
  const [step, setStep] = useState<'opening' | 'failed'>();
  useEffect(() => {
    if (step !== 'opening') return;
    const t = setTimeout(() => setStep('failed'), SAMPLE_WAIT_MS);
    return () => clearTimeout(t);
  }, [step]);
  const open = state.insight.files.find((f) => f.file.kind === 'sample');
  const start = () => {
    if (open) return dispatch({ type: 'showFile', id: open.file.id });
    if (step === 'opening') return;
    setStep('opening');
    post({ type: 'openSample' });
  };
  return (
    <>
      <button type="button" class="btn btn-secondary" aria-disabled={step === 'opening'} onClick={start}
        title="Made-up requests to read, filter and mock before your own app runs. Nothing is sent.">
        {step === 'opening' ? 'Opening…' : 'Try with sample traffic'}
      </button>
      <span class="sample-problem" role="status">{step === 'failed' && 'The sample traffic didn\'t open. Try again.'}</span>
    </>
  );
}

function Answers({ view }: { view?: NoTrafficView }) {
  const ref = useRef<HTMLDivElement>(null);
  const answers = view?.answers;
  // In a low panel they would come below the edge, unseen.
  useEffect(() => { if (view && !view.outdated) ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [view?.askedAt, answers, view?.failed]);
  // The button of the first answer is the thing to do.
  const first = answers?.findIndex((a) => actionLabel(a.action));
  return (
    <div ref={ref} class={`nt-result${view ? ' open' : ''}`}>
      <p class="nt-title" role="status">
        {view?.askedAt !== undefined && <><span class="connection-spinner" aria-hidden="true" /> Looking for the reason. This can take a few seconds.</>}
        {answers && answersTitle(answers)}
        {view?.failed && 'No reason could be found.'}
      </p>
      {view?.failed && (
        <p class="nt-fix">Check that the app was started here {inIde() ? 'with Run or Debug' : 'with F5'}, not in a terminal. Then use the app, or check again.</p>
      )}
      {answers && (
        <ul class="nt-list" aria-label="Why there is no traffic">
          {answers.map((a, i) => <AnswerItem key={i} a={a} primary={i === first && !view.outdated} />)}
        </ul>
      )}
      <p class="nt-changed" role="status">{view?.outdated && 'Something has changed since. Use the app; if no request shows up, check again.'}</p>
    </div>
  );
}

function AnswerItem({ a, primary }: { a: NoTrafficAnswer; primary: boolean }) {
  const { state, dispatch, post } = useApp();
  const label = actionLabel(a.action);
  const act = () => {
    const action = a.action!;
    if (action === 'show-tunnels') return dispatch({ type: 'showTunnels' });
    if (action === 'clear-filters') {
      dispatch({ type: 'clearFilters' });
      // The host has requests that this panel doesn't: its list is behind, a new snapshot sets it right.
      if (!state.exchanges.length) post({ type: 'ready' });
      return;
    }
    post({ type: 'noTrafficAction', action });
    if (!LOOKS_ONLY.has(action)) dispatch({ type: 'noTrafficActed' });
  };
  return (
    <li class={`nt-answer ${a.certain ? 'nt-certain' : 'nt-maybe'}`}>
      <span class="nt-mark">{a.certain ? 'Found' : 'Maybe'}</span>
      <div class="nt-words">
        <p class="nt-text">{a.app && <><strong><bdi>{a.app}</bdi></strong>: </>}{a.text}</p>
        {a.fix && <p class="nt-fix">{a.fix}</p>}
      </div>
      {label && <Button kind={primary ? 'primary' : 'secondary'} onClick={act}>{label}{a.app && <span class="sr-only"> — {a.app}</span>}</Button>}
    </li>
  );
}
