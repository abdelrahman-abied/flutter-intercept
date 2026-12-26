/**
 * The resilience check (CONTRACTS §26.9): gives the app the bad answers of the chosen endpoints one at a time and notes how
 * it took them. No vscode; the host brings the rule to the proxy and forwards requests and app errors.
 *
 * **One rule, one bad answer.** For each test one rule is set (`times: 1`) and taken away again the moment a request has it,
 * before the answer is even judged. Only `offline` stays for 0.5 s more, for one request: a browser that sends the GET again by
 * itself must not get the real answer, or the app never saw the bad one. Every way out (done, stop, session end, dispose, a restart that fails, anything a dep
 * throws) goes through `finish`, which first removes the rule. When the check ends by itself, `FaultRun.problem` says why. A test
 * is then made of:
 *
 * 1. `testing`, no `exchangeId`: the rule is in place, the app hasn't called yet. With restart: the rule first, then the hot
 *    restart, so the first request of the new start gets it; 20 s after the restart without a call: `not-called`, and so are the
 *    endpoint's other tests if none was called before (the app doesn't load it at start; no restart would change that).
 *    Without: it waits. After 20 s the turn goes to a chosen endpoint the app does call, and comes back later.
 * 2. `testing`, with `exchangeId`: the app's request has the bad answer (or waits for it). When the answer wasn't the promised one (a 304, a server error, the
 *    app left first), the test is tried again, 3 times in all, then `not-applicable`.
 * 3. 3 s from the answer: an app error linked to this request → `error`; else `ok`. An error without a link counts when it
 *    happened in these 3 s, once linking is over (§26.3: 300 ms, and a second look after 2 s). One that belongs to another
 *    request never counts; only when it is the very error an earlier answer of this check caused, seen again now, it does.
 *
 * **While the debugger has the app stopped, no time runs.** With an IDE's defaults it stops at every uncaught error, and the app tells
 * of the error only after Continue: a test that went on would say `ok` of a screen that has just failed. After Continue there is
 * at least 1 s more for it.
 *
 * `unauthorized` comes last for all endpoints: an app that signs the user out would not call the others any more.
 *
 * **Started by an agent** (§27.3) the clock alone moves the check on: each test has the same 3 s + 2.5 s, whatever the links of an error say.
 * They depend on the error's full text, which an agent can have a hand in: the time of the next test would confirm its guess of a secret.
 *
 * **With `app`** (§27.2) only that app is tested: its requests, its errors, its restarts and its stops. The proxy leaves the requests
 * it knows to be another app's alone. A new app or isolate is only known once its first trace is in: when that names another
 * app, the test is done again and none of its tries is used up. A request that never names an app counts as this one's.
 */
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import type { AppError } from '../errors/types';
import { caseApplies, changedFromRecorded, checkRule, endpointKeyOf, faultCandidates, gotAnswer, isCheckRuleId, MAX_FAULT_ENDPOINTS, planEndpoints, TIMEOUT_ANSWER_MS, type PlannedEndpoint } from './plan';
import { FAULT_CASES, type FaultCandidate, type FaultCase, type FaultResult, type FaultRun } from './types';

/** An app error counts this long after the answer. */
export const WATCH_MS = 3_000;
/** The app has this long to call the endpoint: after a restart, or before another endpoint gets the turn. */
export const CALL_WAIT_MS = 20_000;
/** After Continue: an error the debugger stopped at has this long to get here. */
export const AFTER_STOP_MS = 1_000;
/** A shorter stop wasn't ended by a person: a logpoint or a conditional breakpoint stops the app for a moment each time. */
export const BY_HAND_MS = 250;
/** The panel says that the app is stopped only after this, or it would flicker with every logpoint. */
export const SAY_STOPPED_MS = 300;
/** An error without a link isn't judged before its links are settled (CONTRACTS §26.3). */
export const LINK_WAIT_MS = 2_500;
/** A restart that takes longer has failed. */
export const RESTART_LIMIT_MS = 90_000;
/** A request that has the rule but no answer after this (a server that hangs) wasn't a test. */
export const ANSWER_LIMIT_MS = TIMEOUT_ANSWER_MS + 25_000;
export const MAX_ATTEMPTS = 3;
/** Requests of another app that took a test's rule: more than this is somebody playing, and they count as tries. */
export const MAX_FOREIGN = 10;
/** `offline`: a browser resends within milliseconds of the closed connection. */
export const RESEND_MS = 500;
/** `durationMs` is taken a moment after the answer went out. */
const ANSWER_LAG_MS = 5;

export interface FaultRunnerDeps {
  /** This session's live traffic. */
  exchanges(): readonly Exchange[];
  /**
   * `InterceptProxy.setCheckRule`: before all other rules, for the app's own requests only (no `send()`, no preflight), and its
   * answers are never cached. So every request with this rule's id is the app's. `app`: not for requests known to be another one's.
   */
  setCheckRule(rule: Rule | undefined, app?: string): void;
  /** A hot restart of `app`, else of all in debug mode; resolved when it has started again. Absent = not offered. */
  restartApp?(app?: string): Promise<void>;
  errors(): readonly AppError[];
  /** The debugger has stopped the app (`app`, else any). Absent = not known here. */
  appStopped?(app?: string): boolean;
  /** `app` and the processes it had before on the same device: their answers show what an endpoint sends. Absent = only itself. */
  processesOf?(app: string): ReadonlySet<string>;
  /** `InterceptProxy.abort`: ends a request that still waits for its made-up answer (`timeout`) when the check ends before it. */
  release?(exchangeId: string): void;
  log?(m: string): void;
  now?(): number;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(t: unknown): void;
}

export interface FaultStart {
  endpoints: string[];
  cases: FaultCase[];
  restart: boolean;
  /** `Exchange.app`: only this one is tested. */
  app?: string;
  by?: 'agent';
}

export interface FaultRunner {
  /** What the user can choose from. */
  candidates(): FaultCandidate[];
  /** Throws a readable error when it can't start; no rule is set then. */
  start(o: FaultStart): void;
  /** By the user, or because interception, the proxy or the traffic is gone. */
  stop(): void;
  /** A copy of the running or last check. */
  run(): FaultRun | undefined;
  /** Every new or changed exchange while a check runs. */
  onExchange(e: Exchange): void;
  /** The list of app errors changed. */
  onAppErrors(): void;
  /** `appStopped()` changed. */
  onAppStopped(): void;
  sessionEnded(): void;
  /** CONTRACTS §27.2: a second running app has the id of the one that is checked: it would get the bad answers too. */
  twinStarted(): void;
  dispose(): void;
  onDidChange(l: () => void): { dispose(): void };
}

interface Test {
  endpoint: PlannedEndpoint;
  case: FaultCase;
  attempts: number;
  /** Requests of another app that took its rule. */
  foreign: number;
}

interface Active {
  test: Test;
  rule: Rule;
  startedAt: number;
  phase: 'restarting' | 'waiting' | 'answering' | 'watching';
  /** The app's request that has the rule; of `offline` the resent one, if there is one. */
  exchangeId?: string;
  /** All that had it. */
  ids: string[];
  answeredAt?: number;
  /** An error without a link counts until then: 3 s after the answer, later when the debugger stopped the app meanwhile. */
  until?: number;
  /** The error that decided it; the 3 s still run out, so what else it causes doesn't fall on the next test. */
  errorId?: string;
  /** `Exchange.run` of the app before the restart. */
  oldRun?: string;
  /** 20 s without a call: another endpoint may have the turn. */
  idle?: boolean;
  /** Nobody had called this endpoint in the check before. */
  firstCall?: boolean;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `FaultRun.problem`. Our own words only: what a dep throws may name paths, and goes to the log. */
export const PROBLEMS = {
  restart: 'The app could not be restarted.',
  restartTime: `The app did not start again within ${RESTART_LIMIT_MS / 1000} seconds.`,
  set: 'The proxy did not accept a bad answer.',
  remove: 'A bad answer could not be removed from the proxy at once.',
  left: 'A bad answer could not be removed from the proxy, so the app may still get it.',
  traffic: 'The recorded traffic could not be read.',
  errors: "The app's errors could not be read.",
  session: 'The app was closed before the check was done.',
  twins: 'Another app with the same process number started, so the check could not tell the two apart.',
  other: 'Something went wrong in the check itself; the log says what.',
} as const;
type ProblemText = (typeof PROBLEMS)[keyof typeof PROBLEMS];

class Problem extends Error {
  constructor(
    readonly text: ProblemText,
    readonly reason?: unknown,
  ) {
    super(reason === undefined ? text : `${text} ${message(reason)}`);
  }
}
const problemOf = (e: unknown): ProblemText => (e instanceof Problem ? e.text : PROBLEMS.other);

/** A call of a dep whose failure ends the check. */
function need<T>(text: ProblemText, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new Problem(text, e);
  }
}

export function createFaultRunner(deps: FaultRunnerDeps): FaultRunner {
  let run: FaultRun | undefined;
  let queue: Test[] = [];
  let active: Active | undefined;
  let timer: unknown;
  let ruleSet = false;
  let disposed = false;
  let ruleCount = 0;
  /** Endpoints of which the app took at least one bad answer / requests that had one. */
  let calledKeys = new Set<string>();
  let answered = new Set<string>();
  /** When the app last called each endpoint, while a test waits. */
  let lastCall = new Map<string, number>();
  /** The tests that have a result, by their requests: the trace that says whose a request was can still come. */
  let tested = new Map<string, Test>();
  /** Requests of the `timeout` test the app still waits on. */
  const held = new Set<string>();
  /** A hot restart on its way, also one of a check that was stopped: never two at once. */
  let restart: Promise<unknown> | undefined;
  const listeners = new Set<() => void>();

  // ---- deps that may throw

  const log = (m: string): void => {
    try {
      deps.log?.(m);
    } catch {
      /* a log that fails must not end up in the app */
    }
  };
  const now = (): number => (deps.now ? deps.now() : Date.now());

  function stopTimer(): void {
    const t = timer;
    timer = undefined;
    if (t === undefined) return;
    if (deps.clearTimeout) deps.clearTimeout(t);
    else clearTimeout(t as NodeJS.Timeout);
  }

  /** The timer that may fire; an older one does nothing, whether it was cleared or not. */
  let current: object | undefined;
  /** What the check waits for: `ms` more. While the debugger has the app stopped (since `stoppedAt`) that time stands still. */
  let wait: { ms: number; due: number; then: () => void; atLeast: number } | undefined;
  let stoppedAt: number | undefined;

  function disarm(): void {
    current = undefined;
    stopTimer();
  }

  function dropTimer(): void {
    wait = undefined;
    if (stoppedAt === undefined) disarm();
  }

  /** One wait at a time; what it does ends the check if it throws. `atLeast`: after a stop of the app it still takes this long. */
  function startTimer(ms: number, then: () => void, atLeast = 0): void {
    dropTimer();
    wait = { ms, due: now() + ms, then, atLeast };
    if (stoppedAt !== undefined) return;
    arm(ms, () => {
      wait = undefined;
      then();
    });
  }

  function arm(ms: number, then: () => void): void {
    disarm();
    const mine = {};
    const fire = () => {
      if (current !== mine) return; // cleared, or a clearTimeout that did nothing
      timer = undefined;
      current = undefined;
      guard(then);
    };
    current = mine;
    if (deps.setTimeout) timer = deps.setTimeout(fire, ms);
    else {
      const t = setTimeout(fire, ms);
      t.unref?.();
      timer = t;
    }
  }

  function setRule(rule: Rule): void {
    ruleSet = true; // before the call: one that throws may have set it all the same
    need(PROBLEMS.set, () => deps.setCheckRule(rule, run!.app));
    // over already: the host stopped the check, or passed the request on, from inside that call
    if (active?.rule !== rule || active.exchangeId !== undefined) {
      ruleSet = true;
      clearRule();
    }
  }

  /** While a check runs: one that can't be removed ends it (no test after it would mean anything). */
  function clearRule(): void {
    if (!removeRule() && run?.state === 'running') throw new Problem(PROBLEMS.remove);
  }

  /** Never throws. False: still there. A host that fails is asked again, now and at every later call. */
  function removeRule(): boolean {
    for (let i = 0; ruleSet && i < 3; i++) {
      try {
        deps.setCheckRule(undefined);
        ruleSet = false;
      } catch (e) {
        log(`Resilience check: the rule could not be removed: ${message(e)}`);
      }
    }
    return !ruleSet;
  }

  function guard<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch (e) {
      log(`Resilience check stopped: ${message(e)}`);
      finish('stopped', problemOf(e));
      return undefined;
    }
  }

  /** The debugger has stopped the app, or it runs again. */
  function appStopped(): void {
    const on = run?.state === 'running' && deps.appStopped?.(run.app) === true;
    if (on === (stoppedAt !== undefined)) return;
    const t = now();
    if (on) {
      if (wait) wait.ms = Math.min(wait.ms, Math.max(0, wait.due - t)); // a clock that was set back adds nothing
      stoppedAt = t;
      arm(SAY_STOPPED_MS, () => {
        run!.appStopped = true;
        changed();
      });
      return;
    }
    const from = stoppedAt!;
    const said = run!.appStopped;
    const byHand = t - from >= BY_HAND_MS;
    stoppedAt = undefined;
    delete run!.appStopped;
    disarm();
    const a = active;
    // Not once its time was over, and only links were waited for.
    if (a?.until !== undefined && a.until >= from) a.until = Math.max(a.until + Math.max(0, t - Math.max(from, a.answeredAt!)), byHand ? t + AFTER_STOP_MS : 0);
    if (wait) startTimer(byHand ? Math.max(wait.ms, wait.atLeast) : wait.ms, wait.then, wait.atLeast);
    if (said) changed();
  }

  function changed(): void {
    for (const l of [...listeners]) {
      try {
        l();
      } catch (e) {
        log(`Resilience check: a listener failed: ${message(e)}`);
      }
    }
  }

  // ---- the run

  /** The only way a check ends. The rule goes first, whatever else fails. `problem`: it wasn't the user who stopped it. */
  function finish(state: 'done' | 'stopped', problem?: ProblemText): void {
    if (run?.state !== 'running') {
      if (removeRule() && run?.problem === PROBLEMS.left) {
        run.problem = PROBLEMS.remove; // gone after all
        changed();
      }
      return;
    }
    ruleSet = true; // asked in any case
    removeRule();
    wait = undefined;
    stoppedAt = undefined;
    try {
      disarm();
    } catch {
      /* without `current` it does nothing any more */
    }
    delete run.appStopped;
    if (active) {
      const r = resultOf(active.test);
      if (r.state === 'testing') setResult(active.test, { state: 'waiting' }); // cut short: nothing is known
    }
    active = undefined;
    queue = [];
    run.state = state;
    if (problem) run.problem = ruleSet ? PROBLEMS.left : problem;
    for (const id of held) release(id);
    held.clear();
    changed();
  }

  const endpointOf = (t: Test) => run!.endpoints.find((e) => e.key === t.endpoint.key)!;
  const resultOf = (t: Test): FaultResult => endpointOf(t).cases[t.case]!;
  function setResult(t: Test, r: FaultResult): void {
    endpointOf(t).cases[t.case] = r;
  }

  function next(): void {
    clearRule();
    active = undefined;
    dropTimer();
    const test = queue.shift();
    if (test) begin(test);
    else finish('done');
  }

  function newRule(t: Test): Rule {
    // a new id each time: a request that still has the last one is not this test's
    const rule = checkRule(t.endpoint, t.case, `${run!.startedAt.toString(36)}-${++ruleCount}`);
    if (!rule) throw new Error('a test without a rule');
    return rule;
  }

  function begin(test: Test): void {
    const a: Active = { test, rule: newRule(test), startedAt: now(), phase: run!.restart ? 'restarting' : 'waiting', ids: [] };
    active = a;
    setResult(test, { state: 'testing' });
    if (run!.restart) {
      restartLimit();
      if (restart) {
        // the app called while it was still starting, and that test is over already
        const go = () => void (active === a && guard(() => beginRestart(a)));
        void restart.then(go, go);
      } else beginRestart(a);
    } else {
      setRule(a.rule);
      if (active === a && a.exchangeId === undefined) waitForCall(a);
    }
    changed();
  }

  /** The rule first: what the new app asks for at start must find it. */
  function beginRestart(a: Active): void {
    const mine = run;
    a.oldRun = newestRun();
    setRule(a.rule);
    if (active !== a) return; // the host stopped the check from inside
    const p = need(PROBLEMS.restart, () => deps.restartApp!(run!.app));
    const over = () => {
      if (restart === p) restart = undefined;
    };
    restart = p;
    p.then(
      () => {
        over();
        if (active === a && a.phase === 'restarting') {
          guard(() => {
            a.phase = 'waiting';
            waitForCall(a);
          });
        }
      },
      (e: unknown) => {
        over();
        if (run !== mine || run?.state !== 'running') return;
        log(`Resilience check stopped: the app could not be restarted: ${message(e)}`);
        finish('stopped', PROBLEMS.restart);
      },
    );
  }

  function restartLimit(): void {
    startTimer(RESTART_LIMIT_MS, () => {
      restart = undefined; // given up: the next check may ask again
      throw new Problem(PROBLEMS.restartTime);
    });
  }

  /** §27.3: nothing an error says may change when the next test begins. */
  const steady = (): boolean => run?.by === 'agent';
  /** From the end of the 3 s on, for the links. The user's own check only waits when there is an error without one. */
  const settling = (): number => (steady() ? LINK_WAIT_MS : 0);

  /** Known to be from another app than the one that is tested. */
  const isForeign = (e: Exchange): boolean => run?.app !== undefined && e.app !== undefined && e.app !== run.app;

  /** What may show how the endpoints of `app` answer. */
  function trafficOf(app: string | undefined): readonly Exchange[] {
    const all = deps.exchanges();
    if (app === undefined) return all;
    const own = deps.processesOf?.(app) ?? new Set([app]);
    return all.filter((e) => e.app === undefined || own.has(e.app));
  }

  /** `Exchange.run` of the app's newest request that has one. */
  function newestRun(): string | undefined {
    let best: Exchange | undefined;
    for (const e of need(PROBLEMS.traffic, () => deps.exchanges())) if (e.run && !isForeign(e) && (!best || e.startedAt >= best.startedAt)) best = e;
    return best?.run;
  }

  function waitForCall(a: Active): void {
    startTimer(CALL_WAIT_MS, () => {
      if (run!.restart) notCalled(a);
      else {
        a.idle = true;
        yieldTurn(a);
      }
    });
  }

  function notCalled(a: Active): void {
    clearRule();
    const { key } = a.test.endpoint;
    setResult(a.test, { state: 'not-called' });
    if (!calledKeys.has(key)) {
      for (const t of queue) if (t.endpoint.key === key) setResult(t, { state: 'not-called' });
      queue = queue.filter((t) => t.endpoint.key !== key);
    }
    changed();
    if (active === a) next();
  }

  /** Nobody called for 20 s: the turn goes to the waiting endpoint the app called last, if there is one. */
  function yieldTurn(a: Active): void {
    let best: Test | undefined;
    let at = a.startedAt - 1; // a call in the same millisecond counts
    for (const t of queue) {
      const called = lastCall.get(t.endpoint.key);
      if (t.endpoint.key === a.test.endpoint.key || called === undefined || called <= at) continue; // the first of its tests
      best = t;
      at = called;
    }
    if (!best) return;
    clearRule();
    setResult(a.test, { state: 'waiting' });
    // its other tests follow while the app is there; `unauthorized` keeps its place at the end
    const rest = queue.filter((t) => t !== best);
    const along = rest.filter((t) => t.endpoint.key === best.endpoint.key && t.case !== 'unauthorized');
    queue = [best, ...along, a.test, ...rest.filter((t) => !along.includes(t))];
    next();
  }

  // ---- what the app does

  function onExchange(e: Exchange): void {
    if (held.size && isFinal(e)) held.delete(e.id);
    const a = active;
    if (!a || run?.state !== 'running') return;
    if (isForeign(e) && !(a.exchangeId === undefined && e.matchedRuleId === a.rule.id)) {
      if (a.ids.includes(e.id)) foreign(a);
      else notAfterAll(e.id);
      return;
    }
    if (a.exchangeId !== undefined) {
      if (e.id === a.exchangeId) followed(a, e);
      else if (e.matchedRuleId === a.rule.id && !a.ids.includes(e.id)) resent(a, e);
      return;
    }
    if (e.matchedRuleId === a.rule.id) taken(a, e);
    else if (a.rule.action.kind === 'mutate' && e.matchedRuleId && !isCheckRuleId(e.matchedRuleId) && e.startedAt >= a.startedAt && endpointKeyOf(e) === a.test.endpoint.key) gaveWay(a);
    else if (!run.restart && !isCheckRuleId(e.matchedRuleId) && e.startedAt >= a.startedAt) {
      const key = endpointKeyOf(e);
      if (!key || !queue.some((t) => t.endpoint.key === key)) return;
      lastCall.set(key, Math.max(lastCall.get(key) ?? 0, e.startedAt));
      if (a.idle) yieldTurn(a);
    }
  }

  /**
   * A rule of the user answered instead: the proxy lets a rule that changes the real answer give way to it, and would each time.
   * The endpoint's changed answers come from the recorded one from here on; where there is none, the case doesn't apply.
   */
  function gaveWay(a: Active): void {
    const { endpoint } = a.test;
    endpoint.changed = need(PROBLEMS.traffic, () => changedFromRecorded(trafficOf(run!.app), endpoint.key));
    const tests = [a.test, ...queue];
    queue = tests.filter((t) => t.endpoint !== endpoint || caseApplies(endpoint, t.case));
    for (const t of tests) if (!queue.includes(t)) setResult(t, { state: 'not-applicable' });
    next();
    changed();
  }

  function taken(a: Active, e: Exchange): void {
    if (a.test.case !== 'offline') clearRule(); // else `watch` does
    if (active !== a) return;
    a.exchangeId = e.id;
    a.ids.push(e.id);
    answered.add(e.id);
    a.firstCall = !calledKeys.has(a.test.endpoint.key);
    calledKeys.add(a.test.endpoint.key);
    if (a.test.case === 'timeout' && !isFinal(e)) held.add(e.id);
    const restarting = a.phase === 'restarting';
    a.phase = 'answering';
    startTimer(ANSWER_LIMIT_MS, () => failedAttempt(a));
    if (restarting && ((a.oldRun !== undefined && e.run === a.oldRun) || isForeign(e))) return again(a);
    setResult(a.test, { state: 'testing', exchangeId: e.id });
    changed();
    if (active === a) followed(a, e);
  }

  /** `offline` again, right after the first: the browser's own second try, and what the app gets to see. */
  function resent(a: Active, e: Exchange): void {
    clearRule();
    if (active !== a) return;
    a.ids.push(e.id);
    answered.add(e.id);
    if (a.phase !== 'watching' || (a.errorId !== undefined && !steady())) return; // two calls at once, or the app has said it already
    a.errorId = undefined; // found again with the new answer
    a.exchangeId = e.id;
    a.phase = 'answering';
    startTimer(ANSWER_LIMIT_MS, () => failedAttempt(a));
    setResult(a.test, { state: 'testing', exchangeId: e.id });
    changed();
    if (active === a) followed(a, e);
  }

  /** The app from before the restart, or another one, took the rule: a new one, for the app that is on its way. */
  function again(a: Active): void {
    forgetCalls(a);
    a.ids = [];
    a.exchangeId = undefined;
    a.rule = newRule(a.test);
    setRule(a.rule);
    if (active !== a) return;
    a.phase = 'restarting';
    restartLimit();
  }

  /** Its requests were no test. One that still waits for the made-up answer needn't any longer. */
  function forgetCalls(a: Active): void {
    for (const id of a.ids) {
      answered.delete(id);
      if (held.delete(id)) release(id);
    }
  }

  function release(id: string): void {
    try {
      deps.release?.(id);
    } catch (e) {
      log(`Resilience check: a waiting request could not be ended: ${message(e)}`);
    }
  }

  /** §27.2: the request with the bad answer is another app's: that was no test of this one, whatever it looked like so far. */
  function foreign(a: Active): void {
    const { test } = a;
    if (test.foreign++ >= MAX_FOREIGN) return failedAttempt(a);
    forgetCalls(a);
    if (a.firstCall) calledKeys.delete(test.endpoint.key);
    queue.unshift(test);
    next();
  }

  /** The same, known only once the test had its result. */
  function notAfterAll(id: string): void {
    const test = tested.get(id);
    if (!test || test.foreign++ >= MAX_FOREIGN) return;
    tested.delete(id);
    answered.delete(id);
    setResult(test, { state: 'waiting' });
    queue.unshift(test); // before the ones of `unauthorized`
    changed();
  }

  const isFinal = (e: Exchange) => e.state !== 'pending' && e.state !== 'paused-request' && e.state !== 'paused-response';

  /** News of the request that has the bad answer. */
  function followed(a: Active, e: Exchange): void {
    if (isForeign(e)) return foreign(a);
    // its trace arrived and says that the app before the restart sent it
    if (a.oldRun !== undefined && e.run === a.oldRun) return failedAttempt(a);
    if (a.phase !== 'answering' || !isFinal(e)) return;
    if (!gotAnswer(e, a.rule, a.test.case)) return failedAttempt(a);
    const t = now();
    const end = typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) ? e.startedAt + e.durationMs : t;
    watch(a, Math.min(t, Math.max(e.startedAt, end)));
  }

  function failedAttempt(a: Active): void {
    const { test } = a;
    const { exchangeId } = a;
    for (const id of a.ids) answered.delete(id);
    test.attempts++;
    if (test.attempts < MAX_ATTEMPTS) queue.unshift(test);
    else {
      setResult(test, { state: 'not-applicable', ...(exchangeId ? { exchangeId } : {}) });
      changed();
      if (active !== a) return;
    }
    next();
  }

  function watch(a: Active, at: number): void {
    a.phase = 'watching';
    a.answeredAt = at;
    a.until = at + WATCH_MS;
    const rest = () => startTimer(Math.max(0, a.until! + settling() - now()), () => closeWindow(a), AFTER_STOP_MS + settling());
    if (ruleSet) {
      startTimer(Math.max(0, at + RESEND_MS - now()), () => {
        clearRule();
        if (active === a) rest();
      });
    } else rest();
    judge(a);
  }

  const appErrors = () => need(PROBLEMS.errors, () => deps.errors().filter((e) => run?.app === undefined || e.app === undefined || e.app === run.app));

  type Verdict = 'ours' | 'open' | 'no';

  /** Whose error is it? `open`: no link, in the 3 s after the answer. */
  function verdict(a: Active, err: AppError): Verdict {
    const best = err.links[0];
    const own = err.links.find((l) => a.ids.includes(l.exchangeId));
    if (own) return own.confidence === 'likely' || best.confidence === 'possible' ? 'ours' : 'no';
    if (a.answeredAt === undefined || a.until === undefined) return 'no';
    const from = a.answeredAt - ANSWER_LAG_MS;
    const to = stoppedAt === undefined ? a.until : Infinity;
    const during = (t: number) => t >= from && t <= to;
    if (!err.links.length) return during(err.at) || during(err.lastAt) ? 'open' : 'no';
    // Known from an earlier bad answer of this check (its links say so) and back after this one.
    return err.at < from && during(err.lastAt) && err.links.every((l) => answered.has(l.exchangeId)) ? 'open' : 'no';
  }

  function judge(a: Active): void {
    if (a.exchangeId === undefined || a.errorId !== undefined) return;
    const err = appErrors().find((e) => verdict(a, e) === 'ours');
    if (active === a && err) decided(a, err);
  }

  function decided(a: Active, err: AppError): void {
    a.errorId = err.id;
    setResult(a.test, { state: 'error', exchangeId: a.exchangeId, errorId: err.id });
    // The app gave up on its own (`Future.timeout` leaves the connection open): that is its answer.
    if (a.phase === 'answering' && !steady()) watch(a, now());
    changed();
  }

  function closeWindow(a: Active): void {
    judge(a);
    if (active !== a) return;
    if (a.errorId === undefined) {
      const t = now();
      const open = appErrors().filter((e) => verdict(a, e) === 'open');
      const settled = open.find((e) => steady() || t - e.lastAt >= LINK_WAIT_MS);
      if (settled) decided(a, settled);
      else if (open.length) {
        const first = Math.min(...open.map((e) => e.lastAt));
        startTimer(Math.max(1, first + LINK_WAIT_MS - t), () => closeWindow(a), AFTER_STOP_MS);
        return;
      } else {
        setResult(a.test, { state: 'ok', exchangeId: a.exchangeId });
        changed();
      }
    }
    for (const id of a.ids) tested.set(id, a.test);
    if (active === a) next();
  }

  // ---- from outside

  function start(o: FaultStart): void {
    if (disposed) throw new Error('The resilience check is not available any more.');
    if (run?.state === 'running') throw new Error('A resilience check is already running. Stop it first.');
    const cases = FAULT_CASES.filter((c) => Array.isArray(o?.cases) && o.cases.includes(c));
    const keys = [...new Set(Array.isArray(o?.endpoints) ? o.endpoints.filter((k) => typeof k === 'string') : [])];
    if (!keys.length) throw new Error('Choose at least one endpoint to check.');
    if (!cases.length) throw new Error('Choose at least one test.');
    if (keys.length > MAX_FAULT_ENDPOINTS) throw new Error(`Choose at most ${MAX_FAULT_ENDPOINTS} endpoints.`);
    const restart = o.restart === true;
    const { app } = o;
    if (restart && !deps.restartApp) throw new Error("The app can't be restarted from here. Run the check without restarts.");
    let planned: PlannedEndpoint[];
    let startedAt: number;
    try {
      planned = planEndpoints(need(PROBLEMS.traffic, () => trafficOf(app)), keys);
      startedAt = now();
    } catch (e) {
      throw notStarted(e);
    }
    if (planned.length < keys.length) {
      throw new Error(`A chosen endpoint is not in the recorded traffic${app === undefined ? ' any more' : ' of this app'}. Use the app for a moment and choose again.`);
    }

    const before = run;
    run = {
      state: 'running',
      restart,
      startedAt,
      ...(app !== undefined ? { app } : {}),
      ...(o.by === 'agent' ? { by: 'agent' as const } : {}),
      endpoints: planned.map((p) => ({
        key: p.key,
        method: p.method,
        host: p.host,
        route: p.route,
        cases: Object.fromEntries(cases.map((c) => [c, { state: caseApplies(p, c) ? 'waiting' : 'not-applicable' } satisfies FaultResult])),
      })),
    };
    const tests = planned.flatMap((endpoint) => cases.filter((c) => caseApplies(endpoint, c)).map((c): Test => ({ endpoint, case: c, attempts: 0, foreign: 0 })));
    queue = [...tests.filter((t) => t.case !== 'unauthorized'), ...tests.filter((t) => t.case === 'unauthorized')];
    calledKeys = new Set();
    answered = new Set();
    lastCall = new Map();
    tested = new Map();
    try {
      appStopped();
      next();
    } catch (e) {
      finish('stopped');
      run = before;
      throw notStarted(e);
    }
  }

  function notStarted(e: unknown): Error {
    log(`Resilience check: not started: ${message(e)}`);
    return new Error(`The resilience check could not start. ${ruleSet ? PROBLEMS.left : problemOf(e)}`);
  }

  return {
    candidates() {
      try {
        return faultCandidates(deps.exchanges());
      } catch (e) {
        log(`Resilience check: the traffic could not be read: ${message(e)}`);
        return [];
      }
    },
    start,
    stop: () => finish('stopped'),
    run: () => run && { ...run, endpoints: run.endpoints.map((e) => ({ ...e, cases: Object.fromEntries(Object.entries(e.cases).map(([c, r]) => [c, { ...r }])) })) },
    onExchange: (e) => void guard(() => onExchange(e)),
    onAppErrors: () => void (active && guard(() => judge(active!))),
    onAppStopped: () => void guard(appStopped),
    sessionEnded: () => finish('stopped', PROBLEMS.session),
    twinStarted: () => finish('stopped', PROBLEMS.twins),
    dispose() {
      finish('stopped');
      disposed = true;
      listeners.clear();
    },
    onDidChange(l) {
      listeners.add(l);
      return { dispose: () => void listeners.delete(l) };
    },
  };
}
