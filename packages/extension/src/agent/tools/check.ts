/**
 * Agent tools: the resilience check (CONTRACTS §27.3), the same one the panel shows. One at a time; an agent can only stop an agent's.
 */
import { FAULT_CASES, type FaultCandidate, type FaultRun } from '../../faults/types';
import type { ToolInput } from '../schema';
import type { AgentCheck } from '../shared';
import { AgentToolError, ToolResult } from '../types';
import type { AgentViews } from '../views';
import type { ToolHandlers } from './types';

/** CONTRACTS §27.3: without `endpoints`, the ones the app called last. */
export const DEFAULT_CHECK_ENDPOINTS = 10;

function checkOrThrow(ag: AgentViews): AgentCheck {
  if (!ag.deps.check) throw new AgentToolError('the resilience check is not available in this build of Flutter Intercept', 'state');
  return ag.deps.check;
}

/** The host's sentences (another check runs, the app is gone) are written for whoever asks. */
function asked(ag: AgentViews, what: () => void): void {
  try {
    what();
  } catch (e) {
    throw new AgentToolError(ag.scrub((e as Error).message), 'state');
  }
}

const isRunning = (run: FaultRun | undefined): boolean => run?.state === 'running';

/** Until the check is over, or `ms` have passed. No polling: the host tells. */
function finished(check: AgentCheck, ms: number, signal: AbortSignal | undefined): Promise<void> {
  const cancelled = () => new AgentToolError('waiting was cancelled; the resilience check goes on (run_resilience_check stop: true ends one an agent started)', 'state');
  if (signal?.aborted) return Promise.reject(cancelled());
  if (ms <= 0 || !isRunning(check.run())) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const end = (then: () => void) => {
      clearTimeout(timer);
      sub.dispose();
      signal?.removeEventListener('abort', onAbort);
      then();
    };
    const onAbort = () => end(() => reject(cancelled()));
    const timer = setTimeout(() => end(resolve), ms);
    const sub = check.onDidChange(() => {
      if (!isRunning(check.run())) end(resolve);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The ones `app` called, or what ran before it in its place (a restart is a new process). */
function endpointsOf(ag: AgentViews, all: readonly FaultCandidate[], app: string | undefined): readonly FaultCandidate[] {
  if (app === undefined) return all;
  const apps = ag.knownApps();
  const place = apps.find((a) => a.app === app)?.place;
  const own = new Set([app, ...apps.filter((a) => a.place === place).map((a) => a.app)]);
  return all.filter((c) => c.app === undefined || own.has(c.app));
}

export async function getResilienceCheck(ag: AgentViews, i: ToolInput<'get_resilience_check'>, signal?: AbortSignal): Promise<ToolResult> {
  const check = checkOrThrow(ag);
  await finished(check, i.waitMs, signal);
  const { endpoints, canRestart } = check.endpoints();
  const several = ag.severalApps();
  const run = ag.checkView.view(check.run());
  return {
    endpoints: endpoints.map((c) => ({ key: c.key, method: c.method, host: c.host, route: c.route, count: c.count, ...(several && c.app !== undefined ? { app: c.app } : {}) })),
    canRestart,
    ...ag.appsView(),
    ...(run ? { check: run } : { note: endpoints.length ? 'no resilience check has run yet; start one with run_resilience_check' : NOTHING }),
  };
}

const NOTHING = 'the check needs GET requests with a JSON answer in the recorded traffic: use the app for a moment (or hot_restart it) first';

export async function runResilienceCheck(ag: AgentViews, i: ToolInput<'run_resilience_check'>, signal?: AbortSignal): Promise<ToolResult> {
  const check = checkOrThrow(ag);
  if (i.stop) {
    if (i.endpoints || i.cases || i.app !== undefined || i.restart) throw new AgentToolError('stop: true ends the running check; pass nothing else with it', 'invalid');
    const was = isRunning(check.run());
    asked(ag, () => check.stop());
    return { ...ag.checkView.view(check.run()), ...(was ? {} : { note: 'no resilience check was running' }) };
  }
  // nobody waits for the answer any more: the app is left alone
  if (signal?.aborted) throw new AgentToolError('run_resilience_check was cancelled before it started', 'state');
  const all = check.endpoints().endpoints;
  const usable = endpointsOf(ag, all, i.app);
  const keys = i.endpoints ? [...new Set(i.endpoints)] : usable.slice(0, DEFAULT_CHECK_ENDPOINTS).map((c) => c.key);
  if (!keys.length) throw new AgentToolError(NOTHING, 'state');
  const unknown = keys.filter((k) => !usable.some((c) => c.key === k));
  if (unknown.length) {
    throw new AgentToolError(`no endpoint ${unknown.slice(0, 3).map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}${i.app !== undefined ? ' of this app' : ''} (get_resilience_check lists the keys)`, 'not_found');
  }
  asked(ag, () => check.start({ endpoints: keys, cases: i.cases ? FAULT_CASES.filter((c) => i.cases!.includes(c)) : [...FAULT_CASES], restart: i.restart, ...(i.app !== undefined ? { app: i.app } : {}) }));
  await finished(check, i.waitMs, signal);
  const run = check.run();
  return {
    ...ag.checkView.view(run),
    ...(isRunning(run) ? { more: `the check goes on; read it with get_resilience_check waitMs${i.restart ? '' : ' (the app has to call the endpoints again meanwhile)'}` } : {}),
  };
}

export const checkTools: ToolHandlers = {
  get_resilience_check: (ag, i, signal) => getResilienceCheck(ag, i, signal),
  run_resilience_check: (ag, i, signal) => runResilienceCheck(ag, i, signal),
};
