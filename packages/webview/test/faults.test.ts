// CONTRACTS §26.9: the words of the resilience check. Its report and names must read like the host's own
// (packages/extension/src/faults), which the panel can't import.
import { describe, expect, it } from 'vitest';
import { CASE_NAMES, CASE_TITLE, caseLabel, cellView, faultCurrent, faultProgress, faultReport, faultSummary, isCheckRuleId, testCount } from '../src/faults';
import { FAULT_CASES, type FaultCase, type FaultEndpoint, type FaultRun, type FaultState } from '../src/protocol';

// By path, not as an import: the extension's sources aren't part of this package's typecheck.
const hostModule = (name: string): Promise<Record<string, unknown>> => import(/* @vite-ignore */ new URL(`../../extension/src/faults/${name}.ts`, import.meta.url).pathname);

const STATES: FaultState[] = ['waiting', 'testing', 'ok', 'error', 'not-applicable', 'not-called'];
const endpoint = (route: string, states: FaultState[], over: Partial<FaultEndpoint> = {}): FaultEndpoint => ({
  key: route, method: 'GET', host: 'api.example.com', route,
  cases: Object.fromEntries(states.map((state, i) => [FAULT_CASES[i], { state }])), ...over,
});
const run = (over: Partial<FaultRun> = {}): FaultRun => ({ state: 'done', restart: false, startedAt: 1, endpoints: [endpoint('/me', ['ok', 'error', 'ok'])], ...over });

describe('the same as the host (packages/extension/src/faults)', () => {
  it('names, rule ids and the report, whatever a server or an app calls things', async () => {
    const { CASE_NAMES: names, CHECK_RULE_PREFIX: prefix } = await hostModule('plan');
    const report = (await hostModule('report')).report as (r: FaultRun) => string;
    expect(CASE_NAMES).toEqual(names);
    expect([isCheckRuleId(`${prefix as string}1`), isCheckRuleId('r1'), isCheckRuleId(undefined)]).toEqual([true, false, false]);
    const runs = [
      run(),
      run({ endpoints: [] }),
      run({ state: 'running', restart: true, endpoints: [endpoint('/a', STATES), endpoint('/b', ['waiting'])] }),
      run({ state: 'stopped', endpoints: [endpoint('/a|b`c\\d\n| x |', ['not-called']), endpoint('', ['not-applicable'], { host: 'h\u0000|' })] }),
      run({ state: 'stopped', problem: 'The app could\nnot be restarted.' }),
    ];
    for (const r of runs) expect(faultReport(r)).toBe(report(r));
    expect(faultReport(runs[2])).toContain('| `GET` | `api.example.com` | `/a` | 401 unauthorized | not finished |');
  });
});

describe('what the panel says', () => {
  it('every state has a word and an icon; after the end nothing is waiting', () => {
    for (const running of [true, false]) {
      const words = STATES.map((s) => cellView(s, running));
      expect(new Set(words.map((v) => v.word)).size).toBe(STATES.length);
      for (const v of words) expect([v.word, v.icon, v.title].every(Boolean)).toBe(true);
    }
    expect([cellView('waiting', true).word, cellView('waiting', false).word]).toEqual(['Waiting', 'Not tested']);
    expect([cellView('testing', true).word, cellView('testing', false).word]).toEqual(['Testing…', 'Not finished']);
  });

  it('progress counts the tests that apply', () => {
    const r = run({ endpoints: [endpoint('/a', STATES), endpoint('/b', ['ok', 'ok'])] });
    expect(faultProgress(r)).toEqual({ done: 5, total: 7, errors: 1 });
    expect(faultCurrent(r)).toBe('GET /a · 401 unauthorized');
    expect(faultCurrent(run())).toBeUndefined();
  });

  it('one sentence at the end', () => {
    expect(faultSummary(run())).toBe('Resilience check done: 1 of 3 bad answers led to an app error.');
    expect(faultSummary(run({ endpoints: [endpoint('/me', ['ok'])] }))).toBe('Resilience check done: no app error after 1 bad answer.');
    expect(faultSummary(run({ state: 'stopped', endpoints: [endpoint('/me', ['waiting'])] }))).toBe('Resilience check stopped: the app got no bad answer.');
    expect(faultSummary(run({ state: 'stopped', endpoints: [endpoint('/me', ['waiting'])], problem: 'It ended.' }))).toBe('Resilience check stopped: the app got no bad answer. It ended.');
  });

  it('how many tests a choice makes, at most (CONTRACTS §28.4)', () => {
    expect(testCount(1, 1)).toBe('At most 1 test: 1 endpoint × 1 bad answer.');
    expect(testCount(3, 8)).toBe('At most 24 tests: 3 endpoints × 8 bad answers.');
  });

  it('a label for every case', () => {
    expect(FAULT_CASES.every((c) => CASE_TITLE[c].length > 10)).toBe(true);
    expect(FAULT_CASES.map((c: FaultCase) => caseLabel(c))).toEqual(['500 error', '401 unauthorized', 'Timeout', 'Offline', 'Empty answer', 'Null fields', 'Wrong types', 'Broken JSON']);
  });
});
