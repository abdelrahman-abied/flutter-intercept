/**
 * The resilience check in the panel (CONTRACTS §26.9, §28.4): the words for its tests and results, and the report. Pure. Names and
 * the report read like packages/extension/src/faults/{plan,report}.ts (test/faults.test.ts compares them).
 */
import { FAULT_CASES, type FaultCase, type FaultResult, type FaultRun, type FaultState } from './protocol';
import type { IconName } from './components/Icon';

export const CASE_NAMES: Readonly<Record<FaultCase, string>> = {
  'error-500': '500 error',
  unauthorized: '401 unauthorized',
  timeout: 'timeout',
  offline: 'offline',
  empty: 'empty answer',
  'null-fields': 'null fields',
  'wrong-types': 'wrong types',
  'broken-json': 'broken JSON',
};
export const CASE_TITLE: Readonly<Record<FaultCase, string>> = {
  'error-500': 'The answer is 500 Internal Server Error; the server is not asked',
  unauthorized: 'The answer is 401 Unauthorized, as when a session has ended; the server is not asked',
  timeout: 'No answer until the app gives up (at most 35 s)',
  offline: 'The connection closes without an answer, as without a network',
  empty: 'The server\'s real answer with its lists emptied, or without any field',
  'null-fields': 'The server\'s real answer with every top-level field (or every field of each item) null',
  'wrong-types': 'The server\'s real answer with every top-level field (or every field of each item) in another type: a number instead of a text, a text instead of a number',
  'broken-json': 'The answer is 200 with JSON that ends too early; the server is not asked',
};
export const caseLabel = (c: FaultCase): string => CASE_NAMES[c][0].toUpperCase() + CASE_NAMES[c].slice(1);

export interface CellView { word: string; icon: IconName; title: string }

/** What a cell says. After the end nothing is waiting any more. */
export function cellView(state: FaultState, running: boolean): CellView {
  switch (state) {
    case 'ok': return { word: 'OK', icon: 'check', title: 'No app error in the 3 seconds after the bad answer' };
    case 'error': return { word: 'App error', icon: 'warning', title: 'The app reported an error after the bad answer' };
    case 'testing': return running
      ? { word: 'Testing…', icon: 'timing', title: 'Waiting for the app to ask, or watching how it takes the answer' }
      : { word: 'Not finished', icon: 'dash', title: 'The check ended during this test' };
    case 'waiting': return running
      ? { word: 'Waiting', icon: 'clock', title: 'This test comes later' }
      : { word: 'Not tested', icon: 'dash', title: 'The check ended before this test' };
    case 'not-called': return { word: 'Not called', icon: 'dash', title: 'The app did not ask for this after it was restarted' };
    case 'not-applicable': return { word: 'Doesn\'t apply', icon: 'dash', title: 'This endpoint\'s answers can\'t be made bad in this way' };
  }
}

const results = (run: FaultRun): FaultResult[] => run.endpoints.flatMap((e) => FAULT_CASES.flatMap((c) => e.cases[c] ?? []));
const isOver = (r: FaultResult) => r.state !== 'waiting' && r.state !== 'testing';

/** Tests with an end, of those that apply. */
export function faultProgress(run: FaultRun): { done: number; total: number; errors: number } {
  const all = results(run).filter((r) => r.state !== 'not-applicable');
  return { done: all.filter(isOver).length, total: all.length, errors: all.filter((r) => r.state === 'error').length };
}

/** `FaultRun.appStopped`: the bar and the results say what to do. */
export const APP_STOPPED = 'The debugger has stopped the app, and the check waits. Press Continue (Resume) in the IDE.';

/** What is tested right now: "GET /v1/orders · timeout". */
export function faultCurrent(run: FaultRun): string | undefined {
  for (const e of run.endpoints) for (const c of FAULT_CASES) if (e.cases[c]?.state === 'testing') return `${e.method} ${e.route} · ${CASE_NAMES[c]}`;
  return undefined;
}

/** Before Start (CONTRACTS §28.4): `at most`, because not every bad answer fits every endpoint. */
export const testCount = (endpoints: number, cases: number): string =>
  `At most ${count(endpoints * cases, 'test')}: ${count(endpoints, 'endpoint')} × ${count(cases, 'bad answer')}.`;

const tests = (n: number) => `${n} bad answer${n === 1 ? '' : 's'}`;

/** One sentence when it is over. `app`: which one, when several ran (CONTRACTS §27.2). */
export function faultSummary(run: FaultRun, app?: string): string {
  const all = results(run);
  const errors = all.filter((r) => r.state === 'error').length;
  const taken = errors + all.filter((r) => r.state === 'ok').length;
  const what = `${run.by === 'agent' ? 'An agent\'s resilience check' : 'Resilience check'}${app ? ` of ${app}` : ''}`;
  const head = `${what} ${run.state === 'stopped' ? 'stopped' : 'done'}`;
  if (!taken) return `${head}: the app got no bad answer.${why(run)}`;
  return `${head}: ${errors ? `${errors} of ${tests(taken)} led to an app error.` : `no app error after ${tests(taken)}.`}${why(run)}`;
}

// ---------------------------------------------------------------- "Copy report"

const STATE_TEXT: Readonly<Record<FaultState, string>> = {
  waiting: 'not tested',
  testing: 'not finished',
  ok: 'ok',
  error: '**app error**',
  'not-applicable': 'not applicable',
  'not-called': 'not called',
};

/** A server or an app named it: one line of code, in one table cell. */
function cell(text: string): string {
  // eslint-disable-next-line no-control-regex
  const t = text.replace(/[\0-\x1f\x7f]+/g, ' ').replace(/`/g, "'").trim();
  // in a table GitHub ends the cell at a bare `|`, also inside code
  return t ? `\`${t.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')}\`` : '';
}

/** `FaultRun.problem` in the sentence line. */
// eslint-disable-next-line no-control-regex
const why = (run: FaultRun): string => (run.problem ? ` ${run.problem.replace(/[\0-\x1f\x7f]+/g, ' ').trim()}` : '');

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The check as Markdown: hosts and routes, never a value. `app`: its name, when several ran; a device can have a person's name. */
export function faultReport(run: FaultRun, app?: string): string {
  const n = (s: FaultState) => all.filter((r) => r.state === s).length;
  const all = results(run);
  const rows = run.endpoints.flatMap((e) => FAULT_CASES.flatMap((c) => {
    const r = e.cases[c];
    return r ? [`| ${cell(e.method)} | ${cell(e.host)} | ${cell(e.route)} | ${CASE_NAMES[c]} | ${STATE_TEXT[r.state] ?? ''} |`] : [];
  }));
  const sum = [count(n('error'), 'app error'), `${n('ok')} ok`];
  if (n('not-called')) sum.push(`${n('not-called')} not called`);
  if (n('not-applicable')) sum.push(`${n('not-applicable')} not applicable`);
  const open = n('waiting') + n('testing');
  if (open) sum.push(`${open} not tested`);
  const how = run.restart ? 'the app was restarted before each test' : 'without restarting the app';
  const end = run.state === 'stopped' ? ` Stopped before the end.${why(run)}` : run.state === 'running' ? ' Still running.' : '';
  return [
    '## Resilience check', '', ...(app ? [`App: ${cell(app)}`, ''] : []),
    `${count(run.endpoints.length, 'endpoint')}, ${count(all.length, 'test')}, ${how}: ${sum.join(', ')}.${end}`, '',
    '| Method | Host | Route | Bad answer | Result |', '| --- | --- | --- | --- | --- |', ...rows, '',
  ].join('\n');
}

/** `Exchange.matchedRuleId` of an answer the check made (extension/src/faults/plan.ts): no rule of the user has it. */
export const isCheckRuleId = (id: string | undefined): boolean => !!id && id.startsWith('fault-check-');
