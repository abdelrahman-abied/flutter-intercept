import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { AppContext, useApp, useShown } from '../context';
import type { ConnectionState, Host } from '../host';
import type { HostMsg, SessionWarning, Status } from '../protocol';
import { CertDialog, CertsPanel, CertsStatusItem, LearnedStatusItem } from './Certificates';
import { agentLine } from '../util';
import { FALLBACK_LABEL, pendingApprovalText, INSECURE_TITLE, SHARED_FILE } from '../scenarios';
import { clientCertSummary, fromVsCodeProxy, passthroughSummary, upstreamLabel, upstreamTitle } from '../connection';
import {
  exchangeById, filterExchanges, hasActiveFilters, hiddenBrowserCount, initialState, isProfileActive, pausedCount, profileDetails, profileLabel, reducer,
  shownExchanges, shownFile, toPersisted, visibleWarnings, type Persisted, type State,
} from '../state';
import { Button, useNow } from './bits';
import { BodyRequests, BodySearchNote } from './BodyPreview';
import { DetailPane } from './DetailPane';
import { Composer } from './Editors';
import { Icon } from './Icon';
import { AuthFlowsView } from './AuthFlowsView';
import { CollectionsView } from './CollectionsView';
import { FileBar } from './OpenedFile';
import { RecordingsView } from './RecordingsView';
import { FaultBar } from './Resilience';
import { RulesView } from './RulesView';
import { inIde, Toolbar } from './Toolbar';
import { TrafficList } from './TrafficList';
import { GrpcProblemBanner, SimTrustBanner } from './GrpcViews';
import { bodySearching } from '../state/bodies';
import { grpcStatusSummary, simTrustSummary } from '../grpc';

const NOTICE_MS = 8000;
const SHORT_NOTICE_MS = 2500;
const PERSIST_MS = 300;
const LAN_TITLE =
  'A physical iPhone can\'t reach this Mac\'s loopback, so the proxy also listens on this LAN address while an ' +
  'iPhone debug session runs. It only accepts the app that holds this session\'s secret token (anything else gets ' +
  '407), and it closes when the last iPhone session ends. Everything else stays on 127.0.0.1.';

function init(host: Host): State {
  const s = initialState();
  let persisted: Persisted | undefined;
  try { persisted = host.getState<Persisted>(); } catch { /* ignore */ }
  return persisted ? reducer(s, { type: 'restore', persisted }) : s;
}

export function App({ host }: { host: Host }) {
  const [state, dispatch] = useReducer(reducer, host, init);

  // Host messages are batched per task tick so a burst of 'exchange' updates renders once.
  useEffect(() => {
    let queue: HostMsg[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const msgs = queue;
      queue = [];
      if (msgs.length) dispatch({ type: 'host', msgs });
    };
    const off = host.onMessage((m) => {
      queue.push(m);
      if (timer === undefined) timer = setTimeout(flush, 0);
    });
    host.post({ type: 'ready' });
    return () => { off(); if (timer !== undefined) clearTimeout(timer); };
  }, [host]);

  const { filters, view, detailTab, selectedId, splitPct, drafts, editingRuleId, composer, dismissedWarnings, showWaterfall, hiddenIssues } = state;
  // Debounced: drafts can hold multi-MB bodies and change on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      try { host.setState(toPersisted(state)); } catch { /* state too large etc. — non-critical */ }
    }, PERSIST_MS);
    return () => clearTimeout(t);
  }, [filters, view, detailTab, selectedId, splitPct, drafts, editingRuleId, composer, dismissedWarnings, showWaterfall, hiddenIssues]);

  const all = shownExchanges(state); // live traffic, or an opened file's (CONTRACTS §26.7)
  const shown = useMemo(() => filterExchanges(all, state.filters, state.contracts, state.bodies.found, state.insight.apps), [all, state.filters, state.contracts, state.bodies.found, state.insight.apps]);
  const ctx = useMemo(() => ({ state, dispatch, post: host.post, shown }), [state, host, shown]);
  // CONTRACTS §20.3: the client certificates / learned hosts list, opened from the status line.
  const [certsOpen, setCertsOpen] = useState(false);

  return (
    <AppContext.Provider value={ctx}>
      <div class="app">
        <BodyRequests />
        <Toolbar />
        {host.onConnection && <ConnectionBar host={host} />}
        <HostErrorBar />
        <NoticeBar />
        <ReplayBar />
        <FaultBar />
        <GrpcProblemBanner />
        <SimTrustBanner />
        <AttentionBar />
        <main class="content">
          {state.view === 'traffic' ? <TrafficView />
            : state.view === 'rules' ? <RulesView />
            : state.view === 'collections' ? <CollectionsView />
            : state.view === 'recordings' ? <RecordingsView />
            : <AuthFlowsView />}
        </main>
        {certsOpen && <CertsPanel onClose={(restore) => {
          setCertsOpen(false);
          if (restore) document.querySelector<HTMLElement>('.statusline .certs-toggle')?.focus();
        }} />}
        <StatusLine certsOpen={certsOpen} onToggleCerts={() => setCertsOpen(!certsOpen)} />
        <CertDialog />
      </div>
    </AppContext.Provider>
  );
}

function TrafficView() {
  const { state, dispatch } = useApp();
  const list = useShown();
  const selected = exchangeById(state, state.selectedId);
  const composing = !!state.composer?.open;
  const detailRef = useRef<HTMLElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  if (!state.exchanges.length && !composing && !shownFile(state)) return <EmptyState />;

  const startDrag = (e: PointerEvent) => {
    const root = rootRef.current;
    if (!root) return;
    e.preventDefault();
    const rect = root.getBoundingClientRect();
    const vertical = getComputedStyle(root).flexDirection === 'column';
    const onMove = (ev: PointerEvent) => {
      const pct = vertical
        ? ((ev.clientY - rect.top) / rect.height) * 100
        : ((ev.clientX - rect.left) / rect.width) * 100;
      dispatch({ type: 'setSplit', pct });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    // --split is set through CSSOM (Preact assigns style objects via element.style),
    // which a strict style-src CSP allows; no style="" attributes are ever parsed.
    <div ref={rootRef} class={`traffic${selected || composing ? ' has-detail' : ''}`} style={{ '--split': `${state.splitPct}%` }}>
      <div class="list-pane">
        <FileBar />
        {list.length > 0 && <BodySearchNote />}
        {list.length ? (
          <TrafficList list={list} onOpen={() => detailRef.current?.focus()} />
        ) : (
          <EmptyList />
        )}
      </div>
      {(selected || composing) && (
        <>
          <div class="splitter" role="separator" aria-orientation="vertical" aria-valuenow={Math.round(state.splitPct)}
            aria-valuemin={20} aria-valuemax={80} aria-label="Resize list and details" tabIndex={0}
            title="Drag (or focus and use arrow keys) to resize" onPointerDown={startDrag}
            onKeyDown={(e) => {
              const d = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -5 : e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 5 : 0;
              if (d) { e.preventDefault(); dispatch({ type: 'setSplit', pct: state.splitPct + d }); }
            }} />
          {composing ? <Composer /> : <DetailPane ex={selected!} paneRef={detailRef} />}
        </>
      )}
    </div>
  );
}

function EmptyList() {
  const { state, dispatch } = useApp();
  const all = shownExchanges(state);
  const hidden = hiddenBrowserCount(all, state.filters);
  const filtered = hasActiveFilters(state.filters);
  if (bodySearching(state)) return <BodySearchNote />;
  if (!all.length) return <div class="empty small"><p>{shownFile(state) ? 'This file holds no request that can be shown.' : 'No traffic yet.'}</p></div>;
  return (
    <div class="empty small">
      <p>
        {filtered ? 'No exchanges match the filters.' : 'Only browser traffic so far.'}
        {hidden > 0 && ` ${hidden} browser-internal exchange${hidden === 1 ? ' is' : 's are'} hidden.`}
      </p>
      {filtered && <Button onClick={() => dispatch({ type: 'clearFilters' })}>Clear filters</Button>}
      {hidden > 0 && <Button onClick={() => dispatch({ type: 'setFilters', patch: { showBrowser: true } })}>Show browser traffic</Button>}
    </div>
  );
}

function EmptyState() {
  const { state, post } = useApp();
  const { status, connected } = state;
  return (
    <div class="empty">
      <h2>No traffic yet</h2>
      {inIde()
        ? <p class="lead">Run or debug your Flutter app from the IDE — traffic appears here.</p>
        : <p class="lead">Press <kbd>F5</kbd> to run your Flutter app — traffic appears here.</p>}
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
      {connected && !status.interceptEnabled && (
        <p class="msg warn">Interception is off — turn it on in the toolbar, then restart the app (F5).</p>
      )}
    </div>
  );
}

function StatusLine({ certsOpen, onToggleCerts }: { certsOpen: boolean; onToggleCerts: () => void }) {
  const { state } = useApp();
  const { status, filters, connected } = state;
  const exchanges = shownExchanges(state);
  const file = shownFile(state);
  const shown = useShown().length;
  const paused = pausedCount(state.exchanges);
  const passthrough = passthroughSummary(status.tlsPassthrough);
  const certs = clientCertSummary(status.clientCertificates);
  const grpc = grpcStatusSummary(status.grpc);
  const simTrust = simTrustSummary(status.grpc?.simulatorTrust);
  return (
    <footer class="statusline" role="status" aria-live="polite">
      <span class={`dot ${status.proxyRunning ? 'running' : 'stopped'}`} aria-hidden="true" />
      <span>{!connected ? 'Connecting…' : status.proxyRunning ? `Proxy :${status.port ?? '?'}` : 'Proxy stopped'}</span>
      {/* First what opens this computer to others: in a narrow panel the end of the line can be out of view. */}
      {status.lan && (
        <span class="lan-open" title={LAN_TITLE}>
          LAN open for iPhone · {status.lan.host}:{status.lan.port}
        </span>
      )}
      {status.upstreamProxy && (
        <span class={`upstream-status${fromVsCodeProxy(status) ? ' vscode-proxy' : ''}`} title={upstreamTitle(status)}>
          {upstreamLabel(status)}
          {status.upstreamProxyInsecure && <span class="insecure" title={INSECURE_TITLE}> · certificate checks OFF</span>}
        </span>
      )}
      {status.agent && <AgentStatusItem agent={status.agent} />}
      <span>{status.sessions} session{status.sessions === 1 ? '' : 's'}</span>
      <span>Intercept {status.interceptEnabled ? 'on' : 'off'}</span>
      <span>
        {exchanges.length} exchange{exchanges.length === 1 ? '' : 's'}
        {file && ' in the opened file'}
        {hasActiveFilters(filters) || shown !== exchanges.length ? ` (${shown} shown)` : ''}
      </span>
      {paused > 0 && <span class="warn-text">{paused} paused</span>}
      {isProfileActive(status.networkProfile) && (
        <span class="net-status" title={`Network profile applied to everything this app sends through the proxy: ${profileDetails(status.networkProfile)}. Change it in the toolbar.`}>
          Network: {profileLabel(status.networkProfile)}
        </span>
      )}
      {passthrough && <span class="passthrough-status" title={passthrough.title}>{passthrough.text}</span>}
      {grpc && <span class={`grpc-status-item${grpc.problems ? ' has-problem' : ''}`} title={grpc.title}>{grpc.text}</span>}
      {simTrust && <span class="sim-trust-status" title={simTrust.title}>{simTrust.text}</span>}
      {connected && <LearnedStatusItem learned={status.learnedPassthrough} open={certsOpen} onToggle={onToggleCerts} />}
      {connected && <CertsStatusItem certs={status.clientCertificates} summary={certs} open={certsOpen} onToggle={onToggleCerts} />}
      {status.replay && (
        <span class="replay-status" title={`Answering requests from the recording “${status.replay.recording}”; unmatched requests ${FALLBACK_LABEL[status.replay.fallback]}.`}>
          Replaying {status.replay.recording}
        </span>
      )}
    </footer>
  );
}

function AgentStatusItem({ agent }: { agent: NonNullable<Status['agent']> }) {
  const now = useNow(!!agent.lastCall);
  const line = agentLine(agent, now);
  return <span class={`agent-status agent-${line.kind}`} title={line.title}>{line.text}</span>;
}

function NoticeBar() {
  const { state, dispatch, post } = useApp();
  const n = state.notice;
  useEffect(() => {
    if (!n) return;
    const t = setTimeout(() => dispatch({ type: 'notice' }), n.short ? SHORT_NOTICE_MS : NOTICE_MS);
    return () => clearTimeout(t);
  }, [n?.id]);
  if (!n) return null;
  return (
    <div class="notice" role="status">
      <span class="notice-text" title={n.title ?? n.text}>{n.text}</span>
      {n.undoRules && (
        <button type="button" class="link" onClick={() => {
          dispatch({ type: 'setRules', rules: n.undoRules! });
          post({ type: 'setRules', rules: n.undoRules! });
          dispatch({ type: 'notice' });
        }}>Undo</button>
      )}
      <span class="spacer" />
      <Button kind="icon" title="Dismiss" onClick={() => dispatch({ type: 'notice' })}><Icon name="close" /></Button>
    </div>
  );
}

const WARNING_TITLE: Record<string, string> = {
  'background-isolate': 'HttpOverrides is set per isolate: requests made from a background isolate (compute(), Isolate.run, a worker) bypass the proxy.',
  'native-client': 'Native HTTP clients (cupertino_http, cronet_http, ok_http) don\'t use dart:io, so they bypass the proxy. Their requests are shown from the app\'s HTTP profile, read-only.',
  'web': 'Flutter Web: the browser talks to the proxy directly.',
  'bypass': 'These requests showed up in the app\'s HTTP profile but never reached the proxy — usually an HttpOverrides zone ' +
    'or a custom connectionFactory in the app. They can\'t be mocked, paused or recorded until they go through the proxy.',
};

/**
 * CONTRACTS §25.1: what needs the user's attention, on one line. The approval gate (§12.1 / §13.4) comes first and can't
 * be dismissed; then the session warnings (§11), dismissable per id. "Show all" lists everything in full.
 */
function AttentionBar() {
  const { state } = useApp();
  const [open, setOpen] = useState(false);
  const sr = state.status.sharedRules;
  const approval = !!sr && sr.pendingApproval > 0;
  const warnings = visibleWarnings(state);
  const total = warnings.length + (approval ? 1 : 0);
  if (!total) return null;
  // One warning needs no expander; an approval always has its explanation behind it.
  const more = approval || total > 1;
  const expanded = open && more;
  const behind = approval && !expanded ? warnings.length : 0;
  const toggle = more && (
    <button type="button" class="link attention-toggle" aria-expanded={expanded} onClick={() => setOpen(!open)}>
      {expanded ? 'Show less' : total > 1 ? `Show all (${total})` : 'Details'} <Icon name="chevronDown" />
    </button>
  );
  return (
    <div class={`attention${expanded ? ' open' : ''}${total === 1 ? ' single' : ''}`}>
      {approval && (
        <ApprovalItem sr={sr} full={expanded}>
          {behind > 0 && (
            <span class="attention-behind" role="status" title={warnings.map((w) => w.text).join('\n')}>
              +{behind} warning{behind === 1 ? '' : 's'}
            </span>
          )}
          {toggle}
        </ApprovalItem>
      )}
      {warnings.length > 0 && (expanded || !approval) && (
        <div class="warnings" role="status" aria-label="Session warnings">
          {(expanded ? warnings : warnings.slice(0, 1)).map((w, i) => (
            <WarningItem key={w.id} w={w}>{!approval && i === 0 && toggle}</WarningItem>
          ))}
        </div>
      )}
    </div>
  );
}

function WarningItem({ w, children }: { w: SessionWarning; children?: ComponentChildren }) {
  const { dispatch } = useApp();
  return (
    <div class={`warning-banner wk-${w.kind}`} title={[w.text, WARNING_TITLE[w.kind]].filter(Boolean).join('\n\n')}>
      <span class="warning-icon" aria-hidden="true"><Icon name="warning" /></span>
      <span class="warning-text">{w.text}</span>
      <span class="spacer" />
      {children}
      <Button kind="icon" title="Dismiss this warning" onClick={() => dispatch({ type: 'dismissWarning', id: w.id })}><Icon name="close" /></Button>
    </div>
  );
}

/**
 * CONTRACTS §12.1 / §13.4 approval gate: shared rules that map traffic to another host, set request headers or run
 * scripts — and (REVIEW-7 #1) personal script rules whose file content wasn't approved — are held back until the user
 * approves that content. Approving asks once more in VS Code, naming the rules. What waits is named without opening
 * anything (§25.1); the explanation and the whole list are under "Show all" / "Details".
 */
function ApprovalItem({ sr, full, children }: { sr: NonNullable<Status['sharedRules']>; full: boolean; children?: ComponentChildren }) {
  const { post } = useApp();
  const file = sr.file ?? SHARED_FILE;
  const n = sr.pendingApproval;
  const first = sr.pending?.[0];
  return (
    <div class="approval-banner" role="alert" aria-label="Rules awaiting approval">
      <div class="approval-line">
        <span class="warning-icon" aria-hidden="true"><Icon name="warning" /></span>
        <span class="approval-text" title={full ? undefined : `${first ? `${first.name} — ${first.reason}\n\n` : ''}${pendingApprovalText(sr)}`}>
          {full ? pendingApprovalText(sr) : (
            <>
              <strong>{n} rule{n === 1 ? ' waits' : 's wait'} for your approval</strong>
              {/* The file chooses the name, so only the name may be cut short: never why the rule waits. */}
              {first && <>: <span class="approval-name">{first.name}</span> — {first.reason}{n > 1 && ` (+${n - 1} more)`}</>}
            </>
          )}
        </span>
        <Button onClick={() => post({ type: 'openSharedRules' })} title={`Open ${file} in the editor`}>Review file</Button>
        <Button kind="primary" onClick={() => post({ type: 'approveSharedRules' })}
          title="Run the held-back rules with their current content (VS Code asks to confirm, naming each rule; a later change asks again)">
          Approve…
        </Button>
        {children}
      </div>
      {full && sr.pending && sr.pending.length > 0 && (
        <ul class="approval-list" aria-label="Held-back rules">
          {sr.pending.map((p, i) => <li key={i}><strong>{p.name}</strong> — {p.reason}</li>)}
        </ul>
      )}
    </div>
  );
}

/** CONTRACTS §12.4: replay mode is easy to forget — a clear bar with Stop while it is on. */
export function ReplayBar() {
  const { state, post } = useApp();
  const r = state.status.replay;
  if (!r) return null;
  return (
    <div class="replay-bar" role="status" aria-label="Replay">
      <Icon name="play" />
      <span class="replay-text">
        <strong>Replaying “{r.recording}”</strong> — matching requests are answered from the recording (rules still win);
        unmatched requests {FALLBACK_LABEL[r.fallback]}.
      </span>
      <span class="spacer" />
      <Button kind="primary" title="Stop replaying: requests go to the real server again" onClick={() => post({ type: 'replayRecording' })}>
        <Icon name="stop" /> Stop replay
      </Button>
    </div>
  );
}

/**
 * CONTRACTS §15.1: the WebSocket host (Android Studio / IntelliJ) can lose the sidecar — e.g. while the IDE restarts
 * it. Messages posted meanwhile are queued, and the reconnect resyncs everything with a fresh snapshot.
 */
function ConnectionBar({ host }: { host: Host }) {
  const [conn, setConn] = useState<ConnectionState>('open');
  useEffect(() => host.onConnection?.(setConn), [host]);
  if (conn !== 'reconnecting') return null;
  return (
    <div class="connection-bar" role="alert" aria-label="Connection">
      <span class="connection-spinner" aria-hidden="true" />
      <span class="connection-text">Reconnecting to Flutter Intercept…</span>
      <span class="muted">Your actions are kept and sent once it's back.</span>
      <span class="spacer" />
      {host.reconnectNow && <Button onClick={() => host.reconnectNow!()} title="Try to reconnect now instead of waiting">Retry now</Button>}
    </div>
  );
}

/** Host-reported errors (e.g. a rejected edit): shown, never blocking. */
function HostErrorBar() {
  const { state, dispatch } = useApp();
  const errs = state.hostErrors;
  if (!errs.length) return null;
  const last = errs[errs.length - 1];
  return (
    <div class="host-error" role="alert">
      <span class="host-error-text">{last.message}</span>
      {errs.length > 1 && <span class="muted">(+{errs.length - 1} earlier)</span>}
      <span class="spacer" />
      <Button kind="icon" title="Dismiss errors" onClick={() => dispatch({ type: 'dismissErrors' })}><Icon name="close" /></Button>
    </div>
  );
}
