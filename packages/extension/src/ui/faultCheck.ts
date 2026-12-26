/**
 * CONTRACTS §26.9: the resilience check as both hosts run it: the runner of src/faults/** on the proxy's check rule, and
 * everything that has to end it: a session's end, a stopped proxy, "Clear traffic", interception or app errors turned off,
 * the end of the host. No vscode.
 *
 * Agents run the same check (§27.3, `forAgents`): one at a time, whoever started it; an agent can only stop an agent's, the user
 * stops any. What an agent started ends with its right to write.
 */
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import type { AgentCheck } from '../agent/shared';
import { createFaultRunner, type FaultCandidate, type FaultRun, type FaultRunner, type FaultStart } from '../faults';
import type { AppErrors } from './appErrors';
import { AMBIGUOUS_APP, type AppList } from './apps';

export interface FaultCheckDeps {
  host: {
    readonly running: boolean;
    getExchanges(): Exchange[];
    abort(id: string): void;
    /** CONTRACTS §26.9 (InterceptProxyHost.setCheckRule). */
    setCheckRule?(rule: Rule | undefined, opts?: { app?: string }): void;
  };
  appErrors: AppErrors;
  /** CONTRACTS §27.2: which apps run. Absent: a check is never for one of them alone. */
  apps?: AppList;
  /** A hot restart (of `app`, else of every app in debug mode), resolved when it has started again. */
  restartApp?(app?: string): Promise<void>;
  /** Whether `app`, else any running app, can be restarted now (a debug session). */
  canRestartApp?(app?: string): boolean;
  sessions(): number;
  interceptOn(): boolean;
  /** Agents may change things (`flutterIntercept.agent.access`: "readWrite"). Absent = yes. */
  agentsMayWrite?(): boolean;
  changed(run: FaultRun | undefined): void;
  log?(m: string): void;
}

export class FaultCheck {
  private readonly runner: FaultRunner;
  private readonly appsSub?: { dispose(): void };

  constructor(private readonly deps: FaultCheckDeps) {
    const { host, appErrors, apps, restartApp } = deps;
    this.runner = createFaultRunner({
      exchanges: () => host.getExchanges(),
      setCheckRule: (rule, app) => (app === undefined ? host.setCheckRule!(rule) : host.setCheckRule!(rule, { app })),
      errors: () => appErrors.errors(),
      appStopped: (app) => (app === undefined ? appErrors.appStopped : appErrors.isStopped(app)),
      ...(apps ? { processesOf: (app: string) => apps.processesOf(app) } : {}),
      release: (id) => host.abort(id),
      ...(restartApp ? { restartApp } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
    this.runner.onDidChange(() => deps.changed(this.runner.run()));
    // Its process is gone, whatever the session does.
    this.appsSub = apps?.onDidChange(() => {
      const app = this.running()?.app;
      if (app === undefined) return;
      if (!this.isRunning(app)) this.runner.sessionEnded();
      else if (this.isTwin(app)) this.runner.twinStarted();
    });
  }

  endpoints(): { endpoints: FaultCandidate[]; canRestart: boolean } {
    return { endpoints: this.runner.candidates(), canRestart: this.canRestart() };
  }

  run(): FaultRun | undefined {
    return this.runner.run();
  }

  /** Refused where every answer would look like "ok", or nothing could come. */
  start(o: FaultStart): void {
    if (!this.deps.host.setCheckRule) throw new Error('This proxy build cannot run the check.');
    if (!this.deps.interceptOn()) throw new Error('Interception is off. Turn it on and start the app again, then run the check.');
    if (!this.deps.host.running || !this.deps.sessions()) throw new Error('The check answers the requests of a running app: start the app with Flutter Intercept first.');
    if (!this.deps.appErrors.enabled) throw new Error('The check looks for errors of the app: turn on the setting "flutterIntercept.appErrors" first.');
    if (o.app !== undefined && !this.isRunning(o.app)) throw new Error('This app is not running any more. Start it again, or choose another one.');
    if (o.app !== undefined && this.isTwin(o.app)) throw new Error(AMBIGUOUS_APP);
    if (o.restart && !this.canRestart(o.app)) throw new Error("The app can't be restarted from here. Run the check without it: each test waits until the app calls the endpoint.");
    this.runner.start(o);
  }

  stop(): void {
    this.runner.stop();
  }

  /** §27.3: the same check for agents, with sentences for them. */
  forAgents(): AgentCheck {
    return {
      endpoints: () => this.endpoints(),
      run: () => this.run(),
      start: (o) => {
        const run = this.running();
        if (run) {
          throw new Error(run.by === 'agent' ? 'A resilience check that an agent started is still running. Wait until it is done, or stop it.' : 'The user is running a resilience check. Wait until it is done; only the user can stop it.');
        }
        this.start({ endpoints: o.endpoints, cases: o.cases, restart: o.restart, ...(o.app !== undefined ? { app: o.app } : {}), by: 'agent' });
      },
      stop: () => {
        const run = this.running();
        if (run && run.by !== 'agent') throw new Error('The user started this resilience check, so only the user can stop it.');
        this.stop();
      },
      onDidChange: (l) => this.runner.onDidChange(l),
    };
  }

  /** A session ended. Of a check on one app only its own counts. */
  sessionEnded(): void {
    const app = this.running()?.app;
    if (app === undefined || !this.isRunning(app)) this.runner.sessionEnded();
  }

  /** The status changed: interception, app errors or the agents' access may be off now. */
  settingsChanged(): void {
    const run = this.running();
    if (!run) return;
    if (!this.deps.interceptOn() || !this.deps.appErrors.enabled || (run.by === 'agent' && this.deps.agentsMayWrite?.() === false)) this.stop();
  }

  onExchange(e: Exchange): void {
    this.runner.onExchange(e);
  }

  onAppErrors(): void {
    this.runner.onAppErrors();
  }

  onAppStopped(): void {
    this.runner.onAppStopped();
  }

  dispose(): void {
    this.appsSub?.dispose();
    this.runner.dispose();
  }

  /** Two running apps, on two devices, have this id. */
  private isTwin(app: string): boolean {
    return this.deps.apps!.list().filter((a) => a.running && a.app === app).length > 1;
  }

  private running(): FaultRun | undefined {
    const run = this.runner.run();
    return run?.state === 'running' ? run : undefined;
  }

  private isRunning(app: string): boolean {
    return !!this.deps.apps?.list().some((a) => a.app === app && a.running);
  }

  private canRestart(app?: string): boolean {
    return !!this.deps.restartApp && (this.deps.canRestartApp?.(app) ?? true);
  }
}
