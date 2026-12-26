// The resilience check's own rule (CONTRACTS §26.9): host-only, before all others, for the app's own requests. It is no part
// of the rules array, so nothing that lists, saves or counts rules sees it.

import { answerStatusProblem, prepareAnswerHeaders } from './answer-headers';
import { deleteHeader, setHeader, type HeaderBag } from './body';
import type { Applied, MatchOptions, MatchResult } from './flow-types';
import { graphqlOperationNames } from './graphql';
import { bodyLimitReason, hasRequestBody } from './proxy-util';
import { baseMatches, compileRules, isInvalidMatcher, ruleProblem, type CompiledRule } from './rules';
import { APP_ID_RE } from './trace';
import type { Rule } from './types';

/** Why this can't be the check's rule, or undefined. Only what the check needs: its answers must all leave uncacheable. */
function checkRuleProblem(rule: Rule): string | undefined {
  const a = rule?.action;
  if (!rule?.match || !a || typeof rule.id !== 'string' || !rule.id) return 'it needs an id, a match and an action.';
  if ((a.kind !== 'mock' && a.kind !== 'mutate' && a.kind !== 'fault') || (a.kind === 'fault' && a.fault === 'truncate')) {
    return 'only mock, mutate and fault (not truncate) can be used.';
  }
  if (isInvalidMatcher(rule.match)) return 'its URL pattern is not valid.';
  if (a.kind === 'mock') {
    // Checked now: a 502 about them in the middle of the check would look like the answer under test.
    const status = answerStatusProblem(a.status);
    if (status) return `${status}.`;
    try {
      prepareAnswerHeaders({ ...(a.headers ?? {}) });
    } catch (e) {
      return `${(e as Error).message}.`;
    }
  }
  return ruleProblem(rule);
}

export class CheckRule {
  readonly rule: Rule;
  private readonly compiled: CompiledRule;
  /** Requests it was used for: counted here, never with the user's rules (no 'rule-hit' / 'rule-spent'). */
  private used = 0;

  /** Throws a readable error for a rule that can't be one. `app`: only for requests that may be this app's (§27.2). */
  constructor(rule: Rule, readonly app?: string) {
    const why = checkRuleProblem(rule) ?? (app === undefined || (typeof app === 'string' && APP_ID_RE.test(app)) ? undefined : 'its app is not of the form <os>:<pid>.');
    if (why) throw new Error(`Invalid check rule: ${why}`);
    this.rule = { ...rule, match: { ...rule.match }, action: { ...rule.action } } as Rule;
    this.compiled = compileRules([this.rule])[0];
  }

  /**
   * The answer to this request, or undefined: the user's rules decide. `deferred`: its GraphQL operation is in the body,
   * which isn't there yet (CONTRACTS §11.2). A `mutate` rule asks the real server, so it gives way to a rule of the user
   * that may keep the request away from there; `userRule` says whether one matches ('body': the body has to tell).
   */
  match(method: string, url: string, o: MatchOptions, userRule: () => boolean | 'body'): MatchResult | undefined {
    const { rule } = this;
    if (!rule.enabled || (rule.times !== undefined && this.used >= rule.times)) return undefined;
    if (rule.expiresAt !== undefined && Date.now() >= rule.expiresAt) return undefined;
    if (!baseMatches(this.compiled, method.toUpperCase(), url)) return undefined;
    const op = this.compiled.graphqlOperation;
    if (op !== undefined) {
      if (!o.body && o.headers && hasRequestBody(o.headers)) return bodyLimitReason(o.headers) ? undefined : { deferred: true };
      if (!graphqlOperationNames(method, url, o.body?.()).includes(op)) return undefined;
    }
    if (rule.action.kind === 'mutate') {
      const theirs = userRule();
      if (theirs) return theirs === 'body' ? { deferred: true } : undefined;
    }
    if (o.count) this.used++;
    return { rule, action: rule.action as Applied, check: true };
  }
}

/** What lets an HTTP cache keep an answer, or ask later whether it is still good. */
const CACHE_HEADERS = ['etag', 'last-modified', 'expires', 'age'];

/** CONTRACTS §26.9: no cache in the app may keep an answer of the check. Changes `headers` in place. */
export function neverCached(headers: HeaderBag): void {
  for (const h of CACHE_HEADERS) deleteHeader(headers, h);
  setHeader(headers, 'cache-control', 'no-store');
}
