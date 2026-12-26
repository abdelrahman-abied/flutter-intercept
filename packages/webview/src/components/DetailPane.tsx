import type { Ref } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { useApp } from '../context';
import type { Exchange } from '../protocol';
import { clipName, collectionIdFromRuleId, isNoExampleExchange, limitedRemoved, noExampleCollectionName } from '../collections';
import { authNoteOfExchange, STATEFUL_SIMULATED, storeOpOfExchange } from '../store';
import { clientGaveUp, describeAction, exchangeById, initiatorLabel, isAgentRule, isOpenedId, ruleDisplayName } from '../state';
import { formatBytes, formatDuration, formatTime, fullFrameLocation, isPaused, shortFrameLocation } from '../util';
import { normalizePath } from '../jsonpath';
import { MOCK_WS_TITLE, useExchangeActions, type ExchangeActions } from './actions';
import { ContractSection } from './ContractSection';
import { AgentBadge, Button, CoverageBadges, MenuButton, PauseTimer, StateBadge, StatusText } from './bits';
import { CORS_DEV_NOTE, isNative, NATIVE_READ_ONLY, requestOrigin, routeGlob, sentCookies } from '../coverage';
import { frameTotal, hasMessagesTab } from '../frames';
import { saysMocked } from '../wsMock';
import { appLabel } from '../apps';
import { useAppOf } from './Apps';
import { GRPC_TUNNEL_HINT, isGrpc, isGrpcTunnel, isGrpcWeb } from '../grpc';
import { GrpcPauseEditor, GrpcStatusSection, GrpcTunnelExplanation, TrailersSection, useGrpcDecode } from './GrpcViews';
import { FramesView } from './FramesView';
import { ErrorLine, useBlame } from './AppErrors';
import { StackFrames } from './StackFrames';
import { WsPauseEditor } from './WsMessages';
import { isCheckRuleId } from '../faults';
import { LearnedBanner } from './Certificates';
import { expireTokenError, expireTokenLabel } from '../scenarios';
import { PauseEditor } from './Editors';
import { Icon } from './Icon';
import type { BodyFile } from './BodyPreview';
import { BodyView, HeadersTable, type TreeFieldActions } from './Viewers';
import { ADDED_PHASES, hasTimings, PHASE_LABEL, PHASE_TITLE, phaseClass, phaseRows } from '../timing';
import { scriptErrorLine } from '../scripts';
import {
  clientCertTitle, isTunnel, matchingPassthrough, TLS_PASSTHROUGH_SETTING, TUNNEL_LABEL, tunnelBytesText, tunnelTarget,
} from '../connection';

const PAUSE_TEXT = {
  'paused-request': 'Paused before the request reaches the server. Edit it and resume, or abort.',
  'paused-response': 'Paused before the app receives the response. Edit it and resume, or abort.',
} as const;
const WS_PAUSE_TEXT = {
  'paused-request': 'Paused at a message of the app. Edit it, let it go or drop it.',
  'paused-response': 'Paused at a message of the server. Edit it, let it go or drop it.',
} as const;

/** A label that a narrow pane shortens to `short`; `rest` stays in the accessible name (CONTRACTS §25.1). */
function Label({ short, rest }: { short: string; rest: string }) {
  return <span class="label">{short}<span class="opt">{rest}</span></span>;
}

/** The URL with its origin muted: what differs between requests is the path. */
function UrlText({ url }: { url: string }) {
  const at = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(url)?.[0].length ?? 0;
  return (
    <span class="url" title={url}>
      <span class="u-origin">{url.slice(0, at)}</span><span class="u-path">{url.slice(at)}</span>
    </span>
  );
}

export function DetailPane({ ex, paneRef }: { ex: Exchange; paneRef?: Ref<HTMLElement> }) {
  const { state, dispatch, post } = useApp();
  const framed = hasMessagesTab(ex);
  const tunnel = isTunnel(ex);
  const grpc = isGrpc(ex);
  useGrpcDecode(ex);
  // CONTRACTS §14.2: a tunnel has no request / response to show — one "Tunnel" tab (on the `request` slot) + Timing.
  const tab = tunnel ? (state.detailTab === 'timing' ? 'timing' : 'request')
    : state.detailTab === 'messages' && !framed ? 'response' : state.detailTab;
  const tabs = tunnel ? (['request', 'timing'] as const)
    : framed ? (['request', 'response', 'messages', 'timing'] as const) : (['request', 'response', 'timing'] as const);
  const gaveUp = clientGaveUp(state, ex);
  // CONTRACTS §26.7: from a file, not live traffic. What needs the connection, the app or this session isn't offered.
  const opened = isOpenedId(ex.id);
  const blame = useBlame().get(ex.id);
  const rule = ex.matchedRuleId && !opened ? state.rules.find((r) => r.id === ex.matchedRuleId) : undefined;
  const ruleIndex = rule ? state.rules.indexOf(rule) : -1;
  const colId = !rule && !opened ? collectionIdFromRuleId(ex.matchedRuleId) : undefined;
  const matchedCol = colId ? state.status.collections?.find((c) => c.id === colId) : undefined;
  // CONTRACTS §22.11: what the collection's data did ("created users 7"), on the collection's own line.
  const storeOp = matchedCol ? storeOpOfExchange(ex, state.status.collections) : undefined;
  // CONTRACTS §24.1: what sign-in did ("needs sign-in (no token)"), on the same line — never a second banner.
  const signIn = matchedCol ? authNoteOfExchange(ex) : undefined;
  const notes = storeOp?.note !== undefined || signIn
    ? ex.notes?.filter((n) => n !== storeOp?.note && n !== signIn?.note)
    : ex.notes;
  const stateful = !!storeOp && ex.simulated === STATEFUL_SIMULATED;
  const sender = useAppOf()(ex.app);
  const actions = useExchangeActions(ex);
  const create = actions.createRule;
  const sentBy = initiatorLabel(ex);
  const original = exchangeById(state, ex.resentFrom);
  const [expiring, setExpiring] = useState(false);
  // CONTRACTS §17.3: "mutate this field" on decoded gRPC response messages, like an HTTP JSON body.
  const grpcFields = useMemo<TreeFieldActions | undefined>(() => (grpc && !opened
    ? { mutate: actions.mutateField, disabled: ex.state === 'mocked' ? MOCKED_NOTE : undefined }
    : undefined), [grpc, ex.id, ex.state]);

  return (
    <section class="detail" ref={paneRef} tabIndex={-1} aria-label="Exchange details"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !(e.target as HTMLElement).closest('input,textarea,select')) {
          dispatch({ type: 'select', id: undefined });
        }
      }}>
      <header class="detail-head">
        <div class="detail-title">
          <span class="method">{ex.method}</span>
          <StatusText ex={ex} />
          <UrlText url={ex.url} />
          <StateBadge ex={ex} gaveUp={gaveUp} />
          <CoverageBadges ex={ex} />
          {ex.clientCertificate && (
            <span class="badge cert-badge" title={clientCertTitle(ex.clientCertificate)}>client certificate: {ex.clientCertificate}</span>
          )}
          <span class="spacer" />
          <Button kind="icon" title="Close details (Esc)" onClick={() => dispatch({ type: 'select', id: undefined })}>
            <Icon name="close" />
          </Button>
        </div>
        <div class="detail-meta">
          <span class="detail-facts">
            {formatTime(ex.startedAt)}
            {ex.durationMs !== undefined && ` · ${formatDuration(ex.durationMs)}`}
            {sender && <span class="fact-app" title="The app that sent it"> · app <bdi>{appLabel(sender)}</bdi></span>}
            {ex.screen && (
              <span class="fact-screen" title="The screen the app showed when it sent this"> · screen <bdi>{ex.screen}</bdi></span>
            )}
            {rule && (
              <>
                {' · '}
                {isAgentRule(rule) && <AgentBadge title="This exchange matched a rule created by an AI agent" />}
                <button type="button" class="link" onClick={() => dispatch({ type: 'editRule', id: rule.id })}>
                  rule #{ruleIndex + 1} “{ruleDisplayName(rule)}”
                </button>
                {` (${describeAction(rule.action)})`}
              </>
            )}
            {!rule && matchedCol && (
              <>
                {' · '}
                {(storeOp || signIn) && 'Answered by '}
                <button type="button" class="link" onClick={() => dispatch({ type: 'setView', view: 'collections' })}>
                  collection “{clipName(matchedCol.name)}”
                </button>
                {signIn && <span class="store-op sign-in-op">{' · '}{signIn.text}</span>}
                {storeOp && <span class="store-op">{' · '}{storeOp.text}</span>}
              </>
            )}
            {!rule && !matchedCol && ex.matchedRuleId && (
              isCheckRuleId(ex.matchedRuleId) ? ' · bad answer from the resilience check'
                : opened ? ' · matched a rule when it was recorded' : ' · matched a rule that no longer exists'
            )}
            {sentBy && (
              <>
                {' · '}
                <span class="badge sent-badge">{ex.initiator === 'agent' ? 'agent' : 'editor'}</span>{' '}
                {sentBy}
                {ex.resentFrom && (original
                  ? <> from <button type="button" class="link" onClick={() => dispatch({ type: 'select', id: original.id })}
                      title={`${original.method} ${original.url}`}>the original</button></>
                  : ' from an exchange no longer listed')}
              </>
            )}
            {ex.simulated && !stateful && !saysMocked(ex) && (
              <>
                {' · '}
                <span class="badge sim-badge" title="A throttle / fault rule or the network profile affected this exchange">simulated</span>{' '}
                {ex.simulated}
              </>
            )}
          </span>
          {actions.compareWithOriginal && (
            <button type="button" class="link" onClick={actions.compareWithOriginal}
              title="Open this request and the one it was resent from side by side in the editor (secrets are redacted)">
              Compare with original
            </button>
          )}
          {ex.source && !opened && <SourceSection ex={ex} onOpen={actions.openSource} />}
        </div>
        <div class="detail-actions">
          <span class="act-group">
            <Button onClick={() => create('mock')} disabled={!!actions.off.mock}
              title={actions.off.mock ?? (grpc
                ? 'Create a gRPC mock from this call (its response messages and status become the mock)'
                : ex.kind === 'websocket' ? MOCK_WS_TITLE
                : 'Create a mock rule from this exchange (the response becomes the mock)')}><Label short="Mock" rest=" this" /></Button>
            {!opened && <>
            <Button onClick={() => create('block')} disabled={!!actions.off.block}
              title={actions.off.block ?? 'Create a rule that blocks requests like this one'}><Label short="Block" rest=" this" /></Button>
            <Button onClick={() => create('breakpoint')} disabled={!!actions.off.breakpoint}
              title={actions.off.breakpoint ?? (grpc
                ? 'Create a breakpoint rule for this method: each message pauses, and the end of the call (status and trailers)'
                : ex.kind === 'websocket' ? 'Create a breakpoint rule for this URL: each message of its next connections pauses, both ways'
                : 'Create a breakpoint rule that pauses requests like this one')}><Label short="Break" rest=" on this" /></Button>
            <MenuButton label="More rules" title={actions.off.rules ?? 'Rewrite, script or map remote rule for this route (opens in the rule editor)'}
              items={actions.ruleItems} disabled={!!actions.off.rules}>
              <Label short="More" rest=" rules…" /> <Icon name="chevronDown" />
            </MenuButton>
            </>}
          </span>
          <span class="act-group">
            {!opened && (
              <Button onClick={actions.resend} disabled={!!actions.resendDisabled}
                title={actions.resendDisabled ?? 'Send this request again through the proxy, unchanged'}>
                Resend
              </Button>
            )}
            <Button onClick={actions.editAndResend} disabled={!!actions.off.edit}
              title={actions.off.edit ?? 'Edit method, URL, headers or body, then send it through the proxy'}>
              <Icon name="edit" /> <Label short="Edit" rest={opened ? ' and send' : ' and resend'} />
            </Button>
          </span>
          {!opened && (
            <Button onClick={() => setExpiring(!expiring)} pressed={expiring} disabled={!!actions.off.expire}
              title={actions.off.expire ?? 'Make the next request(s) like this one get 401 token_expired — test how the app refreshes its token'}>
              <Label short="Expire" rest=" token…" />
            </Button>
          )}
          <MenuButton label="Copy request as" title={actions.off.copy ?? (grpc ? 'Copy this call as a grpcurl command' : 'Copy this request as code (cURL, Dart http, Dio)')} items={actions.copyItems}
            disabled={!!actions.off.copy}>
            <Icon name="copy" /> <Label short="Copy" rest=" as…" /> <Icon name="chevronDown" />
          </MenuButton>
          <MenuButton label="Generate" title={tunnel || grpc ? actions.off.generate : 'Generate a Dart model or a test fixture from this exchange'}
            items={actions.generateItems} disabled={tunnel || grpc}>
            <Label short="Generate" rest="…" /> <Icon name="chevronDown" />
          </MenuButton>
        </div>
        {blame && <ErrorLine ex={ex} blame={blame} onMock={() => create('mock')} mockOff={actions.off.mock} />}
        {expiring && !opened && !actions.off.expire && (
          <ExpireTokenForm key={ex.id} url={ex.url} onCancel={() => setExpiring(false)}
            onSubmit={(url, count) => { setExpiring(false); actions.expireToken(url, count); }} />
        )}
        {grpc && <GrpcStatusSection ex={ex} />}
        {isNative(ex) && (
          <div class="msg info native-note" role="note">
            <span class="badge mini native-badge">native</span> {NATIVE_READ_ONLY}
          </div>
        )}
        {tunnel && (ex.grpcTunnel ? (
          <div class="msg info tunnel-note grpc-tunnel-note" role="note">
            <Icon name="lock" /> {GRPC_TUNNEL_HINT}.
          </div>
        ) : (
          <div class="msg info tunnel-note" role="note">
            <Icon name="lock" /> {TUNNEL_LABEL}: the app's TLS went straight to the server, so there are no headers or bodies
            to show, and no rule applies except Block.
          </div>
        ))}
        {ex.cors && (ex.cors.problem || ex.cors.preflight || ex.cors.patched) && (
          <CorsSection ex={ex} onAddRule={isNative(ex) || opened ? undefined : actions.addCorsRule} />
        )}
        {isPaused(ex) && (
          <div class="pause-banner" role="status">
            <Icon name="pause" />
            <span>{(ex.kind === 'websocket' ? WS_PAUSE_TEXT : PAUSE_TEXT)[ex.state as keyof typeof PAUSE_TEXT]}</span>
            <span class="spacer" />
            <PauseTimer ex={ex} verbose />
          </div>
        )}
        {gaveUp ? (
          <div class="msg error gave-up" role="alert">
            <strong>The app gave up while this exchange was paused.</strong> It closed the connection — usually its own
            timeout (e.g. Dio <code>receiveTimeout</code> / <code>connectTimeout</code>) firing during the breakpoint.
            This exchange can no longer be resumed or edited; a late resume is ignored by the proxy.
            Raise the client timeout in debug builds, or resume sooner.
            {ex.error && <div class="detail-error-raw">{ex.error}</div>}
          </div>
        ) : (
          ex.error && <div class="msg error">{ex.error}</div>
        )}
        {!opened && (ex.learnedPassthrough || ex.needsClientCertificate) && <LearnedBanner ex={ex} />}
        {isNoExampleExchange(ex) && (
          <NoExampleBanner
            collectionName={noExampleCollectionName(ex, state.status.collections)}
            disabled={!!actions.off.mock}
            onMock={() => create('mock')}
          />
        )}
        {(() => {
          // CONTRACTS §21.16 / §21.17: one line when a collection answered in its limited form.
          const removed = limitedRemoved(ex);
          if (!removed) return null;
          const colId = collectionIdFromRuleId(ex.matchedRuleId);
          const col = colId ? state.status.collections?.find((c) => c.id === colId) : undefined;
          return (
            <div class="msg info collection-limited-note">
              Limited answer from {noExampleCollectionName(ex, state.status.collections)}
              {removed.length ? <>: {removed.join(', ')} left out</> : null} until the collection is approved.{' '}
              {col?.limited && (
                <button type="button" class="link" onClick={() => post({ type: 'approveCollection', id: col.id })}>
                  Review &amp; approve
                </button>
              )}
            </div>
          );
        })()}
        {notes && notes.length > 0 && (
          // CONTRACTS §19.4: informational notes (never errors) — e.g. "mutate: no schema for /pkg.Svc/Method".
          <ul class="msg info exchange-notes" aria-label="Notes">
            {notes.map((n, i) => <li key={i}>{n}</li>)}
          </ul>
        )}
        {ex.scriptLog && ex.scriptLog.length > 0 && <ScriptLog key={ex.id} ex={ex} />}
      </header>

      <div class="tabs" role="tablist" aria-label="Message">
        {tabs.map((t) => (
          <button key={t} type="button" role="tab" class="tab" aria-selected={tab === t}
            onClick={() => dispatch({ type: 'setDetailTab', tab: t })}>
            {t === 'request' ? (tunnel ? 'Tunnel' : 'Request') : t === 'response' ? 'Response' : t === 'timing' ? 'Timing'
              : `${ex.kind === 'sse' ? 'Events' : 'Messages'} (${grpc && ex.grpc ? ex.grpc.messagesSent + ex.grpc.messagesReceived : frameTotal(ex)})`}
            {t === 'messages' && ex.state === 'pending' && <span class="tab-dot live" title="Open — live" />}
            {((t === 'request' && ex.state === 'paused-request') || (t === 'response' && ex.state === 'paused-response')) && (
              <span class="tab-dot" title="Paused here" />
            )}
          </button>
        ))}
      </div>

      <div class="tab-body" role="tabpanel">
        {tab === 'request' ? (tunnel ? <TunnelTab ex={ex} /> : <RequestTab ex={ex} />)
          : tab === 'messages' ? <FramesView key={ex.id} ex={ex} fields={grpcFields} />
          : tab === 'timing' ? <TimingSection ex={ex} />
          : <ResponseTab ex={ex} actions={actions} />}
      </div>
    </section>
  );
}

/**
 * CONTRACTS §13.2 "Timing": one row per known phase (bar on the exchange's own time axis + ms), reused connection,
 * breakpoint / added delay marked as added by the tool, and the total. Without timings: the total only.
 */
export function TimingSection({ ex }: { ex: Exchange }) {
  const rows = phaseRows(ex.timings);
  const total = ex.durationMs;
  const running = total === undefined && (ex.state === 'pending' || isPaused(ex));
  const sum = rows.reduce((n, r) => n + r.ms, 0);
  const scale = Math.max(total ?? 0, sum, 1);
  const other = total !== undefined && rows.length ? total - sum : 0;
  const pct = (n: number) => `${Math.round((n / scale) * 10000) / 100}%`;
  return (
    <div class="timing" aria-label="Timing">
      <div class="timing-facts muted">
        Started {formatTime(ex.startedAt)}
        {ex.timings?.reused && <> · <span class="badge mini reused-badge" title={PHASE_TITLE.connect}>reused connection</span></>}
      </div>
      {hasTimings(ex) ? (
        <table class="timing-table">
          <tbody>
            {rows.map((r) => (
              <tr key={r.phase} class={`timing-row${ADDED_PHASES.has(r.phase) ? ' added' : ''}`} title={PHASE_TITLE[r.phase]}>
                <th scope="row">
                  <span class={`swatch ${phaseClass(r.phase)}`} aria-hidden="true" />
                  {PHASE_LABEL[r.phase]}
                  {ADDED_PHASES.has(r.phase) && <span class="added-note"> — {r.phase === 'paused' ? 'by you' : 'simulated'}</span>}
                </th>
                <td class="timing-track">
                  <span class={`timing-bar ${phaseClass(r.phase)}`} style={{ left: pct(r.offset), width: r.ms > 0 ? pct(r.ms) : '1px' }} />
                </td>
                <td class="timing-ms">{formatDuration(r.ms)}</td>
              </tr>
            ))}
            {other > 0 && (
              <tr class="timing-row other" title="Time the phases above don't cover (proxy work between phases)">
                <th scope="row"><span class="swatch ph-other" aria-hidden="true" />Other</th>
                <td class="timing-track"><span class="timing-bar ph-other" style={{ left: pct(sum), width: pct(other) }} /></td>
                <td class="timing-ms">{formatDuration(other)}</td>
              </tr>
            )}
            {ex.timings?.reused && !rows.some((r) => r.phase === 'dns' || r.phase === 'connect' || r.phase === 'tls') && (
              <tr class="timing-row reused">
                <th scope="row"><span class="swatch" aria-hidden="true" />Connection</th>
                <td class="timing-track muted" colSpan={2}>reused from the pool — no DNS, connect or TLS</td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr class="timing-total">
              <th scope="row">Total</th>
              <td />
              <td class="timing-ms">{total !== undefined ? formatDuration(total) : running ? 'in progress…' : '—'}</td>
            </tr>
          </tfoot>
        </table>
      ) : (
        <div class="timing-none">
          <div><strong>Total</strong> {total !== undefined ? formatDuration(total) : running ? 'in progress…' : '—'}</div>
          <div class="hint">No phase timings for this exchange{running ? ' yet' : ''}.</div>
        </div>
      )}
    </div>
  );
}

/**
 * CONTRACTS §14.2: a TLS passthrough tunnel — what it is, why it isn't decrypted, and how to undo it
 * (`flutterIntercept.tlsPassthrough`).
 */
export function TunnelTab({ ex }: { ex: Exchange }) {
  const { state } = useApp();
  const { host, port } = tunnelTarget(ex);
  const pattern = matchingPassthrough(ex, state.status.tlsPassthrough);
  const b = ex.tunnelBytes;
  const grpcTun = isGrpcTunnel(ex);
  return (
    <div class="tunnel pad" aria-label={grpcTun ? 'gRPC over TLS' : 'TLS passthrough'}>
      <table class="kv tunnel-facts">
        <tbody>
          <tr><th scope="row">Server</th><td class="mono">{host}:{port}</td></tr>
          <tr><th scope="row">Sent by the app</th><td>{b ? formatBytes(b.sent) : '—'}</td></tr>
          <tr><th scope="row">Received</th><td>{b ? formatBytes(b.received) : '—'}</td></tr>
          <tr><th scope="row">State</th><td>{ex.state === 'pending' ? 'open' : ex.state === 'error' ? `failed${ex.error ? `: ${ex.error}` : ''}` : ex.state === 'blocked' ? 'blocked by a rule' : 'closed'}</td></tr>
        </tbody>
      </table>
      <p class="hint">{tunnelBytesText(ex)}.</p>
      {grpcTun ? <GrpcTunnelExplanation host={host} /> : ex.learnedPassthrough ? <LearnedTunnelExplanation lp={ex.learnedPassthrough} /> : <>
      <h4 class="section-title">Why it isn't decrypted</h4>
      <p>
        {pattern ? <><code>{host}</code> matches <code>{pattern}</code> in </> : <><code>{host}</code> is listed in </>}
        the <code>{TLS_PASSTHROUGH_SETTING}</code> setting, so the proxy tunnelled the connection to the server without
        decrypting it — for hosts whose certificate the app pins itself (Dio <code>validateCertificate</code>, native
        pinning), which would otherwise refuse the proxy's certificate.
      </p>
      <p class="muted">
        Only the timing up to the tunnel opening and the encrypted byte counts are known. Mock, breakpoint, rewrite and
        script rules never apply; a Block rule (or a fault) on this host still does.
      </p>
      <h4 class="section-title">To see this traffic</h4>
      <p>
        Remove {pattern ? <code>{pattern}</code> : 'the host'} from <code>{TLS_PASSTHROUGH_SETTING}</code> (Settings →
        Flutter Intercept). New connections are then decrypted and listed as normal requests — restart the app if it keeps
        an open connection. The app's own certificate pinning must allow the proxy's CA for that to work.
      </p>
      </>}
    </div>
  );
}

/** CONTRACTS §20.1: a tunnel the proxy passed through on its own (not configured in a setting). */
function LearnedTunnelExplanation({ lp }: { lp: NonNullable<Exchange['learnedPassthrough']> }) {
  return (
    <>
      <h4 class="section-title">Why it isn't decrypted</h4>
      {lp.reason === 'client-certificate' ? (
        <p>
          <code>{lp.host}</code> asks the app to prove who it is with a certificate (mutual TLS), and Flutter Intercept
          doesn't have that certificate. So it passes the connection straight through: the app does the TLS with the
          server itself, with its own certificate, and keeps working.
        </p>
      ) : (
        <p>
          The app refused the proxy's certificate for <code>{lp.host}</code> (it checks the server's certificate itself),
          so for a few minutes the connection is passed straight through and the app keeps working.
        </p>
      )}
      <p class="muted">
        Only the timing up to the tunnel opening and the encrypted byte counts are known. Mock, breakpoint, rewrite and
        script rules never apply; a Block rule (or a fault) on this host still does.
      </p>
      <h4 class="section-title">To see this traffic</h4>
      <p>
        {lp.reason === 'client-certificate'
          ? <>Add the app's certificate (<strong>Add client certificate…</strong> above). New connections are then decrypted and listed as normal requests — restart the app if it keeps an open connection.</>
          : <>Let the app trust the Flutter Intercept certificate in debug builds, then <strong>Try decrypting again</strong> above.</>}
      </p>
    </>
  );
}

/** CONTRACTS §13.4: what the script rule logged (`context.log`), its error line highlighted. */
export function ScriptLog({ ex }: { ex: Exchange }) {
  const log = ex.scriptLog!;
  const errLine = scriptErrorLine(ex);
  return (
    <details class="script-log" open={errLine >= 0 || undefined} aria-label="Script log">
      <summary>Script log <span class="muted">({log.length} line{log.length === 1 ? '' : 's'})</span></summary>
      <ol class="script-lines code">
        {log.map((line, i) => (
          <li key={i} class={i === errLine ? 'script-error' : undefined} title={i === errLine ? 'The script failed: the app got 502' : undefined}>{line}</li>
        ))}
      </ol>
    </details>
  );
}

const bodyFile = (ex: Exchange, side: BodyFile['side']): BodyFile => ({ id: ex.id, side, url: ex.url, at: ex.startedAt });

/** CONTRACTS §26.6: a WebSocket pauses at one message; its request and response stay as they were. */
function WsPaused({ ex }: { ex: Exchange }) {
  return ex.wsPause ? <WsPauseEditor ex={ex} p={ex.wsPause} /> : <div class="muted pad">Paused at a breakpoint — waiting for the held message…</div>;
}

function RequestTab({ ex }: { ex: Exchange }) {
  if (ex.state === 'paused-request' && ex.kind === 'websocket') return <WsPaused ex={ex} />;
  if (ex.state === 'paused-request') return grpcPaused(ex) ? <GrpcPauseEditor ex={ex} /> : <PauseEditor key={ex.id + ex.state} ex={ex} />;
  if (isGrpc(ex)) {
    return (
      <>
        <h4 class="section-title">Headers <span class="muted">(metadata)</span></h4>
        <HeadersTable headers={ex.requestHeaders} at={ex.startedAt} />
        <GrpcMessagesHint ex={ex} dir="send" />
        {isGrpcWeb(ex) && <GrpcWebBody ex={ex} dir="send" />}
      </>
    );
  }
  return (
    <>
      <h4 class="section-title">Headers</h4>
      <HeadersTable headers={ex.requestHeaders} at={ex.startedAt} />
      <h4 class="section-title">Body</h4>
      <BodyView body={ex.requestBody} headers={ex.requestHeaders} file={bodyFile(ex, 'request')} />
    </>
  );
}

const MOCKED_NOTE = 'This response came from a mock rule, not the server — edit the mock instead.';

function ResponseTab({ ex, actions }: { ex: Exchange; actions: ExchangeActions }) {
  const { state } = useApp();
  const result = state.contracts[ex.id];
  const fields = useMemo<TreeFieldActions>(() => {
    const marks = new Map<string, { severity: 'error' | 'warning'; message: string }>();
    for (const v of result?.violations ?? []) {
      const k = normalizePath(v.path);
      if (!marks.has(k) || v.severity === 'error') marks.set(k, { severity: v.severity, message: v.message });
    }
    const disabled = isNative(ex) ? NATIVE_READ_ONLY : ex.state === 'mocked' ? MOCKED_NOTE : undefined;
    return { mutate: actions.mutateField, marks, disabled };
  }, [result, ex.id, ex.state, ex.captured]);
  if (ex.state === 'paused-response' && ex.kind === 'websocket') return <WsPaused ex={ex} />;
  if (ex.state === 'paused-response') return grpcPaused(ex) ? <GrpcPauseEditor ex={ex} /> : <PauseEditor key={ex.id + ex.state} ex={ex} />;
  if (isGrpc(ex)) return <GrpcResponseTab ex={ex} />;
  if (ex.status === undefined) {
    const why: Record<string, string> = {
      'pending': 'Waiting for the server…',
      'paused-request': 'The request is paused — resume it to get a response.',
      'aborted': 'Aborted — the app received a connection reset.',
      'blocked': 'Blocked by a rule — the app received a connection reset.',
      'error': `No response: ${ex.error ?? 'network error'}`,
    };
    return <div class="muted pad">{why[ex.state] ?? 'No response.'}</div>;
  }
  return (
    <>
      {!isOpenedId(ex.id) && <ContractSection ex={ex} result={result} onPick={actions.pickModel} onOpen={actions.openViolation} />}
      <h4 class="section-title">Headers</h4>
      <HeadersTable headers={ex.responseHeaders} />
      <h4 class="section-title">Body</h4>
      <BodyView body={ex.responseBody} headers={ex.responseHeaders} fields={isOpenedId(ex.id) ? undefined : fields} file={bodyFile(ex, 'response')} />
      <TrailersSection trailers={ex.responseTrailers} />
    </>
  );
}

/** A gRPC call's response: headers, trailers (grpc-status / grpc-message / metadata); the messages have their own tab. */
function GrpcResponseTab({ ex }: { ex: Exchange }) {
  const noHeaders = !ex.responseHeaders || !Object.keys(ex.responseHeaders).length;
  return (
    <>
      <h4 class="section-title">Headers <span class="muted">(metadata)</span></h4>
      {noHeaders && ex.state === 'pending'
        ? <div class="muted pad">Waiting for the server…</div>
        : <HeadersTable headers={ex.responseHeaders} />}
      {ex.responseTrailers && Object.keys(ex.responseTrailers).length
        ? <TrailersSection trailers={ex.responseTrailers} />
        : (
          <>
            <h4 class="section-title">Trailers</h4>
            <div class="muted pad">
              {ex.grpc?.trailersOnly ? 'Trailers-only response: the status came in the headers above.'
                : ex.state === 'pending' ? 'Not yet — they end the call.' : 'No trailers.'}
            </div>
          </>
        )}
      <GrpcMessagesHint ex={ex} dir="receive" />
      {isGrpcWeb(ex) && <GrpcWebBody ex={ex} dir="receive" />}
    </>
  );
}

/** A gRPC call whose message or end is held (CONTRACTS §17, §27.5); a gRPC-Web request held as a whole is an HTTP one. */
function grpcPaused(ex: Exchange): boolean {
  return isGrpc(ex) && (!!ex.grpcPause || !isGrpcWeb(ex));
}

/**
 * gRPC-Web: the HTTP body. The proxy keeps the messages as frames and drops the raw body (REVIEW-13 #4), so this
 * describes the body from the frames — length-prefixed messages (+ the trailer frame), base64 for -text — and shows
 * the raw body only when one is held (an HTTP-level breakpoint).
 */
function GrpcWebBody({ ex, dir }: { ex: Exchange; dir: 'send' | 'receive' }) {
  const body = dir === 'send' ? ex.requestBody : ex.responseBody;
  const headers = dir === 'send' ? ex.requestHeaders : ex.responseHeaders;
  const frames = (ex.frames ?? []).filter((f) => f.kind === 'message' && f.dir === dir);
  const counted = dir === 'send' ? ex.grpc?.messagesSent ?? frames.length : ex.grpc?.messagesReceived ?? frames.length;
  const bytes = frames.reduce((n, f) => n + 5 + f.size, 0);
  const trailer = dir === 'receive' && !!ex.responseTrailers && !ex.grpc?.trailersOnly;
  return (
    <details class="grpc-web-body">
      <summary>HTTP body <span class="muted">(gRPC-Web frames)</span></summary>
      <div class="pad grpc-web-body-facts">
        {counted} length-prefixed message frame{counted === 1 ? '' : 's'}
        {frames.length ? ` (${formatBytes(bytes)}${frames.length < counted ? ` for the ${frames.length} kept` : ''})` : ''}
        {trailer ? ' + the trailer frame (status and trailers, shown above)' : ''}
        {ex.grpc?.web === 'text' ? ' — sent as base64 text (grpc-web-text)' : ''}. Each message is in the Messages tab.
      </div>
      {body && <BodyView body={body} headers={headers} file={bodyFile(ex, dir === 'send' ? 'request' : 'response')} />}
    </details>
  );
}

function GrpcMessagesHint({ ex, dir }: { ex: Exchange; dir: 'send' | 'receive' }) {
  const { dispatch } = useApp();
  const n = dir === 'send' ? ex.grpc?.messagesSent ?? 0 : ex.grpc?.messagesReceived ?? 0;
  return (
    <>
      <h4 class="section-title">Messages</h4>
      <div class="pad">
        {n} message{n === 1 ? '' : 's'} {dir === 'send' ? 'sent by the app' : 'received from the server'} —{' '}
        <button type="button" class="link" onClick={() => dispatch({ type: 'setDetailTab', tab: 'messages' })}>see Messages</button>.
      </div>
    </>
  );
}

/**
 * CONTRACTS §11.3: why a browser would block this (Flutter Web), with the dev-only CORS rule. The rule is added
 * after a confirmation that names the origin and the route; credentials are off unless ticked (REVIEW-5 #3).
 */
export function CorsSection({ ex, onAddRule }: { ex: Exchange; onAddRule?: (credentials: boolean) => void }) {
  const c = ex.cors!;
  const origin = requestOrigin(ex);
  const [confirming, setConfirming] = useState(false);
  const [credentials, setCredentials] = useState(false);
  return (
    <div class={`msg ${c.problem ? 'error' : 'info'} cors`} aria-label="CORS">
      <div class="cors-line">
        <strong>CORS</strong>
        {c.preflight && <span class="badge mini cors-pre" title="The browser sends an OPTIONS preflight before the real request">preflight</span>}
        {c.problem ? <span class="cors-problem">{c.problem}</span> : <span>Looks fine for {origin ?? 'this origin'}.</span>}
      </div>
      {c.preflight && <div class="hint">This is the browser's preflight (OPTIONS) for {origin ?? 'a cross-origin request'}.</div>}
      {c.patched && <div class="hint">Patched by Flutter Intercept: the proxy answered or added the CORS headers itself (a mock / CORS rule).</div>}
      {c.problem && onAddRule && !confirming && (
        <div class="cors-actions">
          <Button onClick={() => setConfirming(true)} disabled={!origin}
            title={origin ? `Insert a rule first that lets ${origin} read this route's responses. ${CORS_DEV_NOTE}` : 'The request has no Origin header to allow'}>
            Add CORS rule (dev only)
          </Button>
          <span class="hint">{CORS_DEV_NOTE}</span>
        </div>
      )}
      {c.problem && onAddRule && confirming && origin && (
        <div class="cors-confirm" role="group" aria-label="Add CORS rule">
          <div>
            Allow <code>{origin}</code> to read responses from <code>{routeGlob(ex.url)}</code> (any method, preflights
            answered by the proxy). Only this origin — no other website.
          </div>
          <label class="check">
            <input type="checkbox" checked={credentials} onChange={() => setCredentials(!credentials)} />
            Allow credentials (cookies){sentCookies(ex) ? ' — this request sent cookies' : ''}
          </label>
          <div class="hint">{CORS_DEV_NOTE}</div>
          <div class="cors-actions">
            <Button kind="primary" onClick={() => { setConfirming(false); onAddRule(credentials); }}>
              Add rule{credentials ? ' with credentials' : ''}
            </Button>
            <Button onClick={() => { setConfirming(false); setCredentials(false); }}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * CONTRACTS §12.3 "Expire token" preset: the host adds a rule (first) that answers the next `count` requests to
 * `url` with 401 {"error":"token_expired"}, then lets them through — the app's refresh shows up under Auth.
 */
export function ExpireTokenForm({ url: initialUrl, onSubmit, onCancel }: {
  url: string; onSubmit: (url: string, count: number) => void; onCancel: () => void;
}) {
  const [url, setUrl] = useState(() => routeGlob(initialUrl));
  const [count, setCount] = useState('1');
  const error = expireTokenError(url, count);
  const n = Number(count.trim());
  return (
    <form class="expire-token" aria-label="Expire token"
      onSubmit={(e) => { e.preventDefault(); if (!error) onSubmit(url.trim(), n); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); onCancel(); } }}>
      <div class="field-row">
        <label class="field grow">
          <span>Requests to</span>
          <input class="mono" value={url} spellcheck={false} aria-invalid={!url.trim()}
            onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field small-field">
          <span>How many</span>
          <input value={count} inputMode="numeric" aria-label="Number of requests that get 401" aria-invalid={!!error && !!url.trim()}
            onInput={(e) => setCount((e.target as HTMLInputElement).value)} />
        </label>
      </div>
      {error
        ? <div class="msg error">{error}</div>
        : <div class="hint">Glob on the full URL. Then: {expireTokenLabel(url.trim(), n)} Widen it (e.g. <code>https://api.example.com/*</code>) to expire every call.</div>}
      <div class="re-actions">
        <Button kind="primary" type="submit" disabled={!!error}>Expire token</Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

/** CONTRACTS §21.5 / §21.9: an exchange answered 501 because the collection had no saved example. */
function NoExampleBanner({ collectionName, disabled, onMock }: {
  collectionName: string; disabled: boolean; onMock: () => void;
}) {
  return (
    <div class="msg warn no-example-banner" role="note" aria-label="No example saved">
      <span class="no-example-text">
        No example is saved for this request in {collectionName}
      </span>
      <Button kind="primary" disabled={disabled} onClick={onMock}
        title="Create a personal mock rule for this request (runs before collections)">
        Mock it with a rule
      </Button>
    </div>
  );
}

/** The app call site (CONTRACTS §9.2 Exchange.source) with "Open source" and the full frame list. */
export function SourceSection({ ex, onOpen }: { ex: Exchange; onOpen: (frame?: number) => void }) {
  const [expanded, setExpanded] = useState(false);
  const src = ex.source!;
  const app = src.appFrame !== undefined ? src.frames[src.appFrame] : undefined;
  return (
    <div class={`source${expanded ? ' expanded' : ''}`} aria-label="Request source">
      <div class="source-line">
        <span class="muted">Called from</span>
        {app ? (
          <>
            <code class="source-fn" title={fullFrameLocation(app)}>{app.fn || '<anonymous>'}</code>
            <button type="button" class="link source-loc" title={`Open ${fullFrameLocation(app)} in the editor`} onClick={() => onOpen(src.appFrame)}>
              {shortFrameLocation(app)}
            </button>
            <Button onClick={() => onOpen(src.appFrame)} title={`Open ${fullFrameLocation(app)} in the editor`}>Open source</Button>
          </>
        ) : (
          <span class="muted">no app frame found (only SDK / library frames)</span>
        )}
        {src.frames.length > 0 && (
          <button type="button" class="link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Hide' : 'All'} frames ({src.frames.length})
          </button>
        )}
      </div>
      {expanded && (
        <StackFrames frames={src.frames} appFrame={src.appFrame} onOpen={onOpen} />
      )}
    </div>
  );
}
