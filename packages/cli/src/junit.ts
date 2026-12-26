/**
 * `--junit <file>`: JUnit XML. One testsuite for the assertions (a testcase per expectation), and one for the app's errors
 * (CONTRACTS §27.6): failures with `--app-errors fail`, else passed testcases that say in `system-out` what happened.
 */
import { appErrorDetails, errorTitle } from './appErrors';
import type { AssertionResult } from './assertions';
import type { CliAppError } from './types';

/** XML 1.0 text: escaped, characters XML can't carry dropped. */
export function xmlEscape(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x09\x0A\x0D\x20-퟿-�\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface JunitOptions {
  suiteName?: string;
  /** Seconds spent checking (reported as the suite time). */
  timeSeconds?: number;
  timestamp?: Date;
  /** Absent = flutter's output wasn't read, and there is no such suite. */
  appErrors?: { errors: readonly CliAppError[]; fail: boolean };
}

export const APP_ERRORS_SUITE = 'App errors';

export function toJunitXml(results: AssertionResult[], opts: JunitOptions = {}): string {
  const suite = opts.suiteName ?? 'flutter-intercept assertions';
  const failures = results.filter((r) => !r.pass && !r.error).length;
  const errors = results.filter((r) => r.error).length;
  const time = (opts.timeSeconds ?? 0).toFixed(3);
  const ts = (opts.timestamp ?? new Date()).toISOString().replace(/\.\d{3}Z$/, '');
  const app = opts.appErrors?.errors ?? [];
  const appFailures = opts.appErrors?.fail ? app.length : 0;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${xmlEscape(suite)}" tests="${results.length + app.length}" failures="${failures + appFailures}" errors="${errors}" time="${time}">`,
    `  <testsuite name="${xmlEscape(suite)}" tests="${results.length}" failures="${failures}" errors="${errors}" skipped="0" time="${time}" timestamp="${ts}">`,
  ];
  for (const r of results) {
    const open = `    <testcase classname="flutter-intercept.assert" name="${xmlEscape(r.name)}" time="0">`;
    if (r.pass) {
      lines.push(`${open}`, `      <system-out>${xmlEscape(`matched ${r.matched} request(s)`)}</system-out>`, '    </testcase>');
      continue;
    }
    const tag = r.error ? 'error' : 'failure';
    const message = r.error ?? r.failures[0] ?? 'assertion failed';
    const body = r.failures.length ? r.failures.join('\n') : message;
    lines.push(open, `      <${tag} message="${xmlEscape(message)}" type="${tag === 'error' ? 'InvalidExpectation' : 'AssertionFailed'}">${xmlEscape(body)}</${tag}>`, '    </testcase>');
  }
  lines.push('  </testsuite>');
  if (opts.appErrors) {
    lines.push(`  <testsuite name="${APP_ERRORS_SUITE}" tests="${app.length}" failures="${appFailures}" errors="0" skipped="0" time="0.000" timestamp="${ts}">`);
    for (const e of app) {
      const title = xmlEscape(errorTitle(e));
      const details = xmlEscape(appErrorDetails(e));
      lines.push(
        `    <testcase classname="flutter-intercept.app-errors" name="${title}" time="0">`,
        appFailures ? `      <failure message="${title}" type="AppError">${details}</failure>` : `      <system-out>${details}</system-out>`,
        '    </testcase>',
      );
    }
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>', '');
  return lines.join('\n');
}
