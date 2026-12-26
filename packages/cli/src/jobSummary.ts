/** CONTRACTS §27.6: the run in the GitHub Action's job summary. */
import { appErrorsText } from './appErrors';
import type { CliResult } from './types';

/** GitHub takes 1 MB per step; nobody reads this much. */
const MAX_TEXT = 60_000;

/** Markdown for `$GITHUB_STEP_SUMMARY`. The app's texts are only in a `<pre>`, where Markdown isn't read and HTML is escaped. */
export function jobSummary(r: CliResult): string {
  const checked = r.assertions.passed + r.assertions.failed;
  const facts = [
    `${r.exchanges} request${r.exchanges === 1 ? '' : 's'}`,
    ...(checked ? [`${r.assertions.passed} of ${checked} expectation${checked === 1 ? '' : 's'} passed`] : []),
    ...(r.appErrors ? [r.appErrors.length ? `${r.appErrors.length} app error${r.appErrors.length === 1 ? '' : 's'}` : 'no app errors'] : []),
    `exit code ${r.exitCode}`,
  ];
  const out = ['### Flutter Intercept', '', facts.join(', '), ''];
  if (r.appErrors?.length) {
    const text = appErrorsText(r.appErrors);
    out.push('<pre>', escapeHtml(text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text), '</pre>', '');
  }
  return out.join('\n');
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
