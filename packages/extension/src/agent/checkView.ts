/**
 * CONTRACTS §27.3: the resilience check as agents see it: endpoint × case with a state, and the ids of the error and the request. No
 * vscode, no values.
 *
 * Whether a case is "ok" says whether the app's error was linked to the bad answer or to another request, and that depends on the full
 * text of the error. Once an agent may have had a say in it (`AgentAppErrors.neutral`), the state would confirm a guess, and so would
 * the moment it changes. Then the clock alone decides: an error from the request on to 3 s after its answer counts, whatever it says.
 */
import type { Exchange } from '@flutter-intercept/proxy';
import type { FaultResult, FaultRun, FaultState } from '../faults/types';
import type { AgentViews } from './views';

/** As faults/runner.ts: how long after the answer an error counts, and at least after the debugger let the app go on. */
const WATCH_MS = 3000;
const AFTER_STOP_MS = 1000;
const MAX_STOPS = 200;

type State = FaultState | 'unknown';

export class AgentCheckView {
  /** When the debugger had the app stopped: what it was about to report comes afterwards. */
  private stops: { from: number; to: number }[] = [];
  /** Request → its error, by the clock. Kept: an app that repeats an error pushes the older ones out of the list. */
  private found = new Map<string, string>();
  private startedAt?: number;

  constructor(private readonly ag: AgentViews) {
    ag.deps.check?.onDidChange(() => this.note());
  }

  private note(): void {
    const run = this.ag.deps.check?.run();
    const stopped = run?.state === 'running' && run.appStopped === true;
    const last = this.stops[this.stops.length - 1];
    const open = last?.to === Infinity;
    if (stopped && !open) this.stops.push({ from: this.ag.now(), to: Infinity });
    else if (!stopped && open) last.to = this.ag.now();
    if (this.stops.length > MAX_STOPS) this.stops.shift();
    if (run && this.ag.appErrors.neutral) this.view(run);
  }

  /** The end of the time in which an error belongs to an answer. */
  private until(answered: number): number {
    let end = answered + WATCH_MS;
    for (const s of this.stops) {
      if (s.from > end || s.to < answered) continue;
      end = Math.max(end + (s.to - Math.max(s.from, answered)), s.to + AFTER_STOP_MS);
    }
    return end;
  }

  private byClock(run: FaultRun, request: Exchange | undefined): { state: State; errorId?: string } {
    if (!request) return { state: 'unknown' }; // no longer recorded
    // Still open: the app may have given up on it.
    const until = request.durationMs === undefined ? Infinity : this.until(request.startedAt + request.durationMs);
    const errorId = this.found.get(request.id) ?? this.ag.appErrors.during(request.startedAt, until, run.app);
    if (errorId !== undefined) this.found.set(request.id, errorId);
    if (errorId !== undefined) return { state: 'error', errorId };
    return { state: run.state === 'running' && this.ag.now() <= until ? 'testing' : 'ok' };
  }

  /** undefined = no check has run yet. */
  view(run: FaultRun | undefined): Record<string, unknown> | undefined {
    if (!run) return undefined;
    if (run.startedAt !== this.startedAt) {
      this.startedAt = run.startedAt;
      this.found.clear();
    }
    const requests = new Map(this.ag.deps.host.getExchanges().map((e) => [e.id, e]));
    const { neutral } = this.ag.appErrors;
    const known = new Set((this.ag.appErrors.list() ?? []).map((e) => e.id));
    const counts: Partial<Record<State, number>> = {};
    const caseView = (r: FaultResult) => {
      const request = r.exchangeId === undefined ? undefined : requests.get(r.exchangeId);
      const judged = r.state === 'testing' || r.state === 'ok' || r.state === 'error';
      const { state, errorId } = neutral && judged ? this.byClock(run, request) : r;
      counts[state] = (counts[state] ?? 0) + 1;
      return { state, ...(errorId !== undefined && known.has(errorId) ? { errorId } : {}), ...(request ? { requestId: request.id } : {}) };
    };
    const results = run.endpoints.map(({ key, method, host, route, cases }) => ({
      key,
      method,
      host,
      route,
      cases: Object.fromEntries(Object.entries(cases).map(([name, r]) => [name, caseView(r)])),
    }));
    return {
      state: run.state,
      startedBy: run.by === 'agent' ? 'agent' : 'user',
      startedAt: run.startedAt,
      restart: run.restart,
      ...(run.app !== undefined ? { app: run.app } : {}),
      ...(run.appStopped ? { appStopped: true } : {}),
      ...(run.problem ? { problem: this.ag.scrub(run.problem) } : {}),
      counts,
      results,
      ...(neutral ? { note: 'a rule or an agent had a part in what the app received: any error within 3 s of a bad answer counts as its result' } : {}),
    };
  }
}
