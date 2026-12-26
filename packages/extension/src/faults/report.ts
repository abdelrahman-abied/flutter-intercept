/** "Copy report" (CONTRACTS §26.9): a check as Markdown. Hosts and routes, never a value; pure. */
import { CASE_NAMES } from './plan';
import { FAULT_CASES, type FaultRun, type FaultState } from './types';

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
  const t = text.replace(/[\0-\x1f\x7f]+/g, ' ').replace(/`/g, "'").trim();
  // in a table GitHub ends the cell at a bare `|`, also inside code
  return t ? `\`${t.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')}\`` : '';
}

/** `problem` in the sentence line. */
const why = (run: FaultRun): string => (run.problem ? ` ${run.problem.replace(/[\0-\x1f\x7f]+/g, ' ').trim()}` : '');

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function report(run: FaultRun): string {
  const states: FaultState[] = [];
  const rows: string[] = [];
  for (const e of run.endpoints) {
    for (const c of FAULT_CASES) {
      const r = e.cases[c];
      if (!r) continue;
      states.push(r.state);
      rows.push(`| ${cell(e.method)} | ${cell(e.host)} | ${cell(e.route)} | ${CASE_NAMES[c]} | ${STATE_TEXT[r.state] ?? ''} |`);
    }
  }
  const n = (s: FaultState) => states.filter((x) => x === s).length;
  const sum = [count(n('error'), 'app error'), `${n('ok')} ok`, ...(n('not-called') ? [`${n('not-called')} not called`] : []), ...(n('not-applicable') ? [`${n('not-applicable')} not applicable`] : [])];
  const open = n('waiting') + n('testing');
  if (open) sum.push(`${open} not tested`);
  const how = run.restart ? 'the app was restarted before each test' : 'without restarting the app';
  return [
    '## Resilience check',
    '',
    `${count(run.endpoints.length, 'endpoint')}, ${count(states.length, 'test')}, ${how}: ${sum.join(', ')}.${run.state === 'done' ? '' : run.state === 'stopped' ? ` Stopped before the end.${why(run)}` : ' Still running.'}`,
    '',
    '| Method | Host | Route | Bad answer | Result |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}
