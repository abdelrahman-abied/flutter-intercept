/**
 * CONTRACTS §26.9: the resilience check as both hosts run it: the runner of src/faults/** on the proxy's check rule, and
 * everything that has to end it: a session's end, a stopped proxy, "Clear traffic", interception or app errors turned off,
 * the end of the host. No vscode.
 */
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { createFaultRunner, type FaultCandidate, type FaultCase, type FaultRun, type FaultRunner } from '../faults';
import type { AppErrors } from './appErrors';

export interface FaultCheckDeps {
  host: {
    readonly running: boolean;
    getExchanges(): Exchange[];
    abort(id: string): void;
    /** CONTRACTS §26.9 (InterceptProxyHost.setCheckRule). */
    setCheckRule?(rule: Rule | undefined): void;
  };
  appErrors: AppErrors;
  /** VS Code: a hot restart, resolved when the app has started again. */
  restartApp?(): Promise<void>;
  /** Whether the running app can be restarted now (a debug session). */
  canRestartApp?(): boolean;
  sessions(): number;
  interceptOn(): boolean;
  changed(run: FaultRun | undefined): void;
  log?(m: string): void;
}

export class FaultCheck {
  private readonly runner: FaultRunner;

  constructor(private readonly deps: FaultCheckDeps) {
    const { host, appErrors, restartApp } = deps;
    this.runner = createFaultRunner({
      exchanges: () => host.getExchanges(),
      setCheckRule: (rule) => host.setCheckRule!(rule),
      errors: () => appErrors.errors(),
      appStopped: () => appErrors.appStopped,
      release: (id) => host.abort(id),
      ...(restartApp ? { restartApp } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
    this.runner.onDidChange(() => deps.changed(this.runner.run()));
  }

  endpoints(): { endpoints: FaultCandidate[]; canRestart: boolean } {
    return { endpoints: this.runner.candidates(), canRestart: this.canRestart() };
  }

  run(): FaultRun | undefined {
    return this.runner.run();
  }

  /** Refused where every answer would look like "ok", or nothing could come. */
  start(o: { endpoints: string[]; cases: FaultCase[]; restart: boolean }): void {
    if (!this.deps.host.setCheckRule) throw new Error('This proxy build cannot run the check.');
    if (!this.deps.interceptOn()) throw new Error('Interception is off. Turn it on and start the app again, then run the check.');
    if (!this.deps.host.running || !this.deps.sessions()) throw new Error('The check answers the requests of a running app: start the app with Flutter Intercept first.');
    if (!this.deps.appErrors.enabled) throw new Error('The check looks for errors of the app: turn on the setting "flutterIntercept.appErrors" first.');
    if (o.restart && !this.canRestart()) throw new Error("The app can't be restarted from here. Run the check without it: each test waits until the app calls the endpoint.");
    this.runner.start(o);
  }

  stop(): void {
    this.runner.stop();
  }

  sessionEnded(): void {
    this.runner.sessionEnded();
  }

  /** The status changed: interception or app errors may be off now. */
  settingsChanged(): void {
    if (this.runner.run()?.state === 'running' && (!this.deps.interceptOn() || !this.deps.appErrors.enabled)) this.stop();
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
    this.runner.dispose();
  }

  private canRestart(): boolean {
    return !!this.deps.restartApp && (this.deps.canRestartApp?.() ?? true);
  }
}
