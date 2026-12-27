// CONTRACTS §26.9, §28.4: the resilience check. A button next to Issues opens it: first what to test, then the results. While it runs
// a bar in every tab says so and can stop it.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp } from '../context';
import { FAULT_CASES, type FaultCase, type FaultEndpoint, type FaultRun } from '../protocol';
import { APP_STOPPED, CASE_TITLE, caseLabel, cellView, faultCurrent, faultProgress, faultReport, testCount } from '../faults';
import { clipName } from '../collections';
import { appLabel, endpointsOf, likelyApp, runningApps } from '../apps';
import { checkedApp, exchangeById } from '../state';
import { useApps } from './Apps';
import { Button } from './bits';
import { Flyout, focusFilter } from './Flyout';
import { Icon } from './Icon';
import { copyText } from './Viewers';

/** On every tab while the check runs: the app misbehaves on purpose, and one click ends it. */
export function FaultBar() {
  const { state } = useApp();
  const run = state.insight.faultRun;
  return run?.state === 'running' ? <RunningBar run={run} /> : null;
}

function RunningBar({ run }: { run: FaultRun }) {
  const { state, dispatch, post } = useApp();
  const app = checkedApp(state, run);
  const agent = run.by === 'agent';
  const ref = useRef<HTMLDivElement>(null);
  // The bar goes away by itself: the keyboard must not be left nowhere.
  useLayoutEffect(() => () => {
    if (ref.current?.contains(document.activeElement)) setTimeout(() => (document.querySelector<HTMLElement>('.check-toggle') ?? document.querySelector<HTMLElement>('.view-tab'))?.focus(), 0);
  }, []);
  const { done, total } = faultProgress(run);
  const now = faultCurrent(run);
  return (
    <div ref={ref} class="replay-bar fault-bar" role="group" aria-label="Resilience check">
      <Icon name="shield" />
      <span class="replay-text">
        <strong role="status">Resilience check{agent && <> started by an agent</>}: {app ? <bdi>{appLabel(app)}</bdi> : 'the app'} is getting bad answers on purpose</strong>
        <span class="fault-progress"> · {done} of {total} done{now && <> · now <span dir="auto" title={now}>{clipName(now, 90)}</span></>}</span>
        <span class="fault-stopped-now" role="status">{run.appStopped && <strong> · {APP_STOPPED}</strong>}</span>
      </span>
      <Button onClick={() => dispatch({ type: 'openPanel', panel: { kind: 'check' } })} title="Show the results so far">Show results</Button>
      <Button kind="primary" onClick={() => post({ type: 'stopFaultRun' })} title="Stop the check: the app gets the real answers again">
        <Icon name="stop" /> Stop check
      </Button>
    </div>
  );
}

export function CheckControl() {
  const { state, dispatch } = useApp();
  const btn = useRef<HTMLButtonElement>(null);
  const { faultRun: run, panel } = state.insight;
  const open = panel?.kind === 'check';
  const errors = run ? faultProgress(run).errors : 0;
  const close = (restoreFocus: boolean) => { dispatch({ type: 'openPanel' }); if (restoreFocus) (btn.current ? btn.current.focus() : focusFilter()); };
  return (
    <>
      <button ref={btn} type="button" class="toggle panel-toggle check-toggle" aria-haspopup="dialog" aria-expanded={open}
        title="Resilience check: give the app bad answers on purpose (500, 401, no answer, offline, empty, null, wrong types, broken JSON) and see which ones end in an app error"
        onClick={() => dispatch({ type: 'openPanel', panel: open ? undefined : { kind: 'check' } })}>
        <Icon name="shield" /> <span class="tb-word">Resilience check</span>
        {errors > 0 && <span class="count err-count" aria-label={`${errors} app error${errors === 1 ? '' : 's'}`}>{errors}</span>}
      </button>
      {open && <CheckPanel run={run} toggle={btn} onClose={close} />}
    </>
  );
}

function CheckPanel({ run, toggle, onClose }: { run?: FaultRun; toggle: { current: HTMLButtonElement | null }; onClose: (restoreFocus: boolean) => void }) {
  const [again, setAgain] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const setup = !run || (again && run.state !== 'running');
  // A check that starts shows its results; the button that had the focus is gone then.
  const shows = useRef(setup);
  useEffect(() => {
    if (shows.current === setup) return;
    shows.current = setup;
    title.current?.focus();
  }, [setup]);
  useEffect(() => { if (run?.state === 'running') setAgain(false); }, [run?.state]);
  return (
    <Flyout id="check-title" title="Resilience check" titleRef={title} toggle={toggle} class="check-panel" onClose={onClose}>
      {setup ? <CheckSetup onBack={run ? () => setAgain(false) : undefined} /> : <CheckResults run={run} onAgain={() => setAgain(true)} />}
    </Flyout>
  );
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function CheckSetup({ onBack }: { onBack?: () => void }) {
  const { state, post } = useApp();
  const known = state.insight.faultEndpoints;
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [cases, setCases] = useState<ReadonlySet<FaultCase>>(new Set(FAULT_CASES));
  const [restart, setRestart] = useState(false);
  const ask = () => post({ type: 'getFaultEndpoints' });
  useEffect(ask, []);
  // CONTRACTS §27.2: with two apps running the check is for one of them, and so is the list of endpoints.
  const apps = useApps();
  const running = runningApps(apps);
  const [choice, setChoice] = useState<string>();
  const app = running.length < 2 ? undefined
    : running.find((g) => g.key === choice) ?? likelyApp(running, apps, state.exchanges, state.filters.apps);
  // The choice made for the user stays when the other app is heard meanwhile.
  useEffect(() => { if (app && choice === undefined) setChoice(app.key); }, [app, choice]);
  const all = known?.endpoints ?? [];
  const endpoints = useMemo(() => (app ? endpointsOf(app, all, apps, state.exchanges) : all), [app, all, apps, state.exchanges]);
  // An endpoint that is gone (traffic cleared) doesn't count.
  const chosen = endpoints.filter((e) => picked.has(e.key));
  const toggle = <T,>(set: ReadonlySet<T>, x: T): ReadonlySet<T> => { const s = new Set(set); if (!s.delete(x)) s.add(x); return s; };
  const why = !chosen.length ? 'Choose at least one endpoint' : !cases.size ? 'Choose at least one bad answer' : undefined;
  const start = () => {
    if (why) return;
    post({ type: 'startFaultRun', endpoints: chosen.map((e) => e.key), cases: FAULT_CASES.filter((c) => cases.has(c)), restart: restart && !!known?.canRestart, ...(app ? { app: app.app } : {}) });
  };
  return (
    <form class="check-setup" aria-label="What to test" onSubmit={(e) => { e.preventDefault(); start(); }}>
      <p class="hint">
        The app gets bad answers on purpose, one at a time, and you see which ones end in an app error. Only GET requests;
        nothing is changed on a server.
      </p>
      {app && (
        <fieldset class="check-apps">
          <legend>App</legend>
          {running.map((g) => (
            <label key={g.key} class="radio">
              <input type="radio" name="check-app" checked={g === app} onChange={() => setChoice(g.key)} /> <bdi>{appLabel(g)}</bdi>
            </label>
          ))}
        </fieldset>
      )}
      <fieldset class="check-endpoints">
        <legend>Endpoints</legend>
        {endpoints.length > 0 ? (
          <>
            {endpoints.length > 1 && (
              <label class="check check-all">
                <input type="checkbox" checked={chosen.length === endpoints.length} ref={(el) => { if (el) el.indeterminate = chosen.length > 0 && chosen.length < endpoints.length; }}
                  onChange={() => setPicked(chosen.length === endpoints.length ? new Set() : new Set(endpoints.map((e) => e.key)))} />
                All {endpoints.length}
              </label>
            )}
            <ul class="check-list">
              {endpoints.map((e) => (
                <li key={e.key}>
                  <label class="check">
                    <input type="checkbox" checked={picked.has(e.key)} onChange={() => setPicked(toggle(picked, e.key))} />
                    <span class="check-route" title={`${e.method} ${e.host} ${e.route}`}><span class="method">{e.method}</span> <code dir="auto">{e.route}</code> <span class="muted" dir="auto">{e.host}</span></span>
                    <span class="muted check-count">{plural(e.count, 'request')}</span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p class="muted">
            {known ? <>None yet: GET requests with a JSON answer show up here once {app ? <bdi>{appLabel(app)}</bdi> : 'the app'} has made them. Use the app, then </> : 'Looking at this session\'s traffic… '}
            {known && <button type="button" class="link" onClick={ask}>look again</button>}
          </p>
        )}
      </fieldset>
      <fieldset class="check-cases">
        <legend>Bad answers</legend>
        {FAULT_CASES.map((c) => (
          <label key={c} class="check" title={CASE_TITLE[c]}>
            <input type="checkbox" checked={cases.has(c)} onChange={() => setCases(toggle(cases, c))} /> {caseLabel(c)}
          </label>
        ))}
      </fieldset>
      {known?.canRestart && (
        <label class="check check-restart">
          <input type="checkbox" checked={restart} onChange={() => setRestart(!restart)} />
          Restart the app between tests (hot restart), for what it loads at the start
        </label>
      )}
      <div class="hint">
        {restart && known?.canRestart
          ? 'Every test starts with a hot restart: what you typed in the app is lost.'
          : 'Use the app meanwhile: a test runs the next time the app asks for that endpoint.'}
      </div>
      <div class="re-actions check-actions">
        {/* before the button, for who hears the page; next to it for who sees it */}
        <span class="check-total" role="status">{why ? `${why}.` : testCount(chosen.length, cases.size)}</span>
        <Button kind="primary" type="submit" disabled={!!why} title={why}>Start</Button>
        {onBack && <Button onClick={onBack}>Back to the results</Button>}
      </div>
    </form>
  );
}

function CheckResults({ run, onAgain }: { run: FaultRun; onAgain: () => void }) {
  const { state, dispatch, post } = useApp();
  const app = checkedApp(state, run);
  const { done, total, errors } = faultProgress(run);
  const running = run.state === 'running';
  const columns = FAULT_CASES.filter((c) => run.endpoints.some((e) => e.cases[c]));
  const copy = () => {
    void copyText(faultReport(run, app?.name));
    dispatch({ type: 'notice', text: 'Copied the report', short: true });
  };
  return (
    <>
      <p class="check-sum">
        {running ? `Running: ${done} of ${total} done` : run.state === 'stopped' ? `Stopped: ${done} of ${total} done` : `Done: ${plural(total, 'test')}`}
        {' · '}{errors ? <strong class="check-errors">{plural(errors, 'app error')}</strong> : 'no app error'}
        {app && <> · <bdi>{appLabel(app)}</bdi></>}
        {run.restart && <span class="muted"> · with a hot restart before each</span>}
        {run.by === 'agent' && <> · started by an agent</>}
      </p>
      {run.appStopped && <div class="msg warn" role="note">{APP_STOPPED}</div>}
      {run.problem && <div class="msg warn" role="note" dir="auto">{run.problem}</div>}
      <div class="check-scroll" tabIndex={0} role="group" aria-label="Results">
        <table class="check-table">
          <caption class="sr-only">How the app took each bad answer</caption>
          <thead>
            <tr><th scope="col">Endpoint</th>{columns.map((c) => <th key={c} scope="col" title={CASE_TITLE[c]}>{caseLabel(c)}</th>)}</tr>
          </thead>
          <tbody>
            {run.endpoints.map((e) => (
              <tr key={e.key}>
                <th scope="row" title={`${e.method} ${e.host} ${e.route}`}><span class="check-name"><span class="method">{e.method}</span> <code dir="auto">{e.route}</code></span><span class="muted check-host" dir="auto">{e.host}</span></th>
                {columns.map((c) => <td key={c}><Cell endpoint={e} kase={c} running={running} /></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p class="hint">
        OK means: no app error in the 3 seconds after the bad answer. Whether the screen says something useful is yours to judge.
        {running && !run.restart && ' Use the app meanwhile: a test runs the next time the app asks for that endpoint.'}
      </p>
      <div class="re-actions">
        {running && <Button kind="primary" onClick={() => post({ type: 'stopFaultRun' })}><Icon name="stop" /> Stop</Button>}
        <Button onClick={copy} title="Copy this table as Markdown: hosts and routes, no values"><Icon name="copy" /> Copy report</Button>
        {!running && <Button onClick={onAgain}>New check…</Button>}
      </div>
    </>
  );
}

const ERROR_GONE = 'This app error is no longer in the list.';

/** Icon and word; a click shows the app error, or the request that got the bad answer. */
function Cell({ endpoint: e, kase, running }: { endpoint: FaultEndpoint; kase: FaultCase; running: boolean }) {
  const { state, dispatch } = useApp();
  const r = e.cases[kase];
  if (!r) return null;
  const v = cellView(r.state, running);
  const content = <><Icon name={v.icon} />{v.word}</>;
  const error = r.errorId ? state.insight.appErrors.find((x) => x.id === r.errorId) : undefined;
  const cls = `check-cell cc-${r.state}`;
  // The error it stands for is no longer kept: another one, or only the request, would answer a question nobody asked.
  if (r.errorId && !error) return <span class={cls} title={`${v.title}. ${ERROR_GONE}`}>{content}<span class="sr-only"> — {ERROR_GONE}</span></span>;
  if (!error && !exchangeById(state, r.exchangeId)) return <span class={cls} title={v.title}>{content}</span>;
  return (
    <button type="button" class={cls} title={`${v.title}. ${error ? 'Show the app error' : 'Show the request'}`}
      onClick={() => dispatch(error ? { type: 'openPanel', panel: { kind: 'errors', errorId: error.id } } : { type: 'showExchange', id: r.exchangeId! })}>
      {content}<span class="sr-only"> — {e.method} {e.route}, {caseLabel(kase)}: {error ? 'show the app error' : 'show the request'}</span>
    </button>
  );
}
