/**
 * CONTRACTS §26.12: the app's errors as agents see them. Their text is the app's own: it may quote a response, and an agent may
 * have had a say in it. No vscode.
 *
 * With redaction on, an agent must not be able to confirm a guess (REVIEW-17 #1, REVIEW-18-3 #1). It could put thousands of guesses
 * into a mock, let the app fail on them and read whether the error is "about" the request that has the secret, or was counted
 * together with the app's own one. So from the first request that a rule handled on (`matchedRuleId`; the resilience check's own rule
 * doesn't count: nobody chooses what it answers), nothing that is shown of any error may depend on whether its text agrees with a recorded value or with another error's:
 * - errors are counted together by what is shown of them, in a list of their own that is kept from the start (`Group`): the panel's
 *   counts, ids, times and what fell out of its list all say which raw texts were equal;
 * - links are made again from an error text without anything free in it, with redacted addresses, and without the bodies of the
 *   requests a rule handled;
 * - a sentence that isn't the Dart SDK's own is hidden, whatever is in it.
 * That stays so when such a request is no longer recorded: the app may keep its answer and fail on it later.
 * Before that the errors and links are the panel's, and a message is hidden when it is known to quote a response, or when that isn't
 * known yet.
 */
import type { Exchange } from '@flutter-intercept/proxy';
import { hidePathKeys, hideQuotedText, type AppError, type AppErrorOccurrence, type ErrorEvidence, type ErrorLink } from '../errors';
import { linkError } from '../errors/link';
import { isCheckRuleId } from '../faults/plan';
import { readMessage } from '../errors/message';
import { redactLogLine, redactUrl } from './redact';
import type { AgentViews } from './views';

/** As errors/link.ts: an answer older than this explains no error. */
const LINK_WINDOW_MS = 120_000;
/** Until then the last answer, its source or a second look of the error service may still be on the way. */
const SETTLED_MS = 3000;
const MAX_LINKS = 3;
/** As the panel's list; here the one that has been quiet the longest leaves too. */
const MAX_GROUPS = 100;
/** When the errors came (`during`), the newest: a check of 30 endpoints has 180 cases. */
const MAX_TIMES = 1000;

const QUOTES_RESPONSE = '[message hidden: it quotes a response; the linked request has it, redacted]';
const MAY_QUOTE = "[message hidden: it isn't one of Dart's own, and rules have changed what the app received; see type, appLine and links]";

const NOT_LINKED = '[message hidden for now: the responses it may quote are still being looked at; ask again in 2 seconds]';

const isHandled = (e: Exchange): boolean => (e.matchedRuleId !== undefined && !isCheckRuleId(e.matchedRuleId)) || /^Replayed\b/.test(e.simulated ?? '');

/** `_TypeError`, `DioException`: what the text starts with, when that is a class name. */
const typeOf = (message: string): string | undefined => /^[A-Za-z_$][\w$]{0,60}(?:Exception|Error)(?=[\s:([<]|$)/.exec(message)?.[0];

const TYPE = String.raw`'[\w$<>, ?&(){}=.\[\]]{1,300}'`;
const NAME = String.raw`'[\w$.\[\]=+*/<>~%&|^-]{1,100}'`;
/** Texts of the Dart SDK that hold only names from the code, types and durations; the class may stand before them (errors/text.ts `withClass`). Each is shown up to the end of the match. */
const DART_OWN = [
  new RegExp(String.raw`^(?:[\w$]{1,60}: )?type ${TYPE} is not a subtype of type ${TYPE}(?: of '[\w$]{1,60}')?(?: in type cast)?`),
  /^(?:[\w$]{1,60}: )?(?:Null check operator used on a null value|Unexpected null value)/,
  new RegExp(String.raw`^NoSuchMethodError: The \w+(?: or \w+)? ${NAME} was called on null`),
  new RegExp(String.raw`^NoSuchMethodError: Class ${TYPE} has no instance [a-z ]{1,40} ${NAME}`),
  /^(?:StateError: )?Bad state: (?:No element|Too many elements|Stream has already been listened to|Cannot add event after closing|Future already completed)/,
  /^(?:IndexError: )?RangeError(?: \((?:index|length|start|end)\))?/,
  /^TimeoutException after \d{1,4}:\d\d:\d\d(?:\.\d{1,6})?/,
  new RegExp(String.raw`^(?:LateError: )?LateInitializationError: (?:Field|Local) ${NAME} has(?: not| already)? been initialized`),
];

/** The part of a message that is the SDK's own words; undefined = there is none. */
function dartOwn(message: string): string | undefined {
  const hidden = hideQuotedText(message);
  const format = hidden.indexOf('FormatException'); // from there on only the SDK's words and the place are left
  if (format >= 0) return hidden.slice(format);
  for (const re of DART_OWN) {
    const m = re.exec(message)?.[0];
    if (m) return m;
  }
  return undefined;
}

/** What may take part in linking: the SDK's words, a status code, a wait, and an address as agents see it. */
function neutralMessage(message: string): string {
  const facts = readMessage(message);
  return [
    (dartOwn(message) ?? '').split('\n')[0],
    ...(facts.status ? [`status code: ${facts.status.code}`] : []),
    ...(facts.uri ? [`uri = ${redactUrl(facts.uri)}`] : []),
  ].join('\n');
}

const endOf = (e: Exchange): number => (e.durationMs === undefined ? Infinity : e.startedAt + e.durationMs);

/** Errors that look the same to an agent. What is known of one never depends on another's text: no two raw texts are compared. */
interface Group {
  id: string;
  at: number;
  lastAt: number;
  count: number;
  type?: string;
  message: string;
  first: AppErrorOccurrence;
  last: AppErrorOccurrence;
}

/** One error of the list, with the group behind it in the strict form. */
export interface ListedError extends AppError {
  type?: string;
  group?: Group;
}

export interface AppErrorView {
  error: ListedError;
  links: ErrorLink[];
  message: string;
}

/** All errors for one tool call. Links are kept per error: an exchange may be evicted, a source line edited. */
export class AgentAppErrors {
  private readonly kept = new Map<string, { key: string; links: ErrorLink[] }>();
  private readonly groups = new Map<string, Group>();
  /** Every occurrence: when, whose group, which session's. Oldest first. */
  private readonly times: { at: number; id: string; sessionId: string }[] = [];
  /** CONTRACTS §27.2: a session's app, kept: what falls out of the panel's list depends on its counting. */
  private readonly sessionApps = new Map<string, string>();
  private nextGroup = 1;
  /** A rule has handled a request, or the agent has sent something of its own, now or earlier. */
  private handled = false;

  constructor(private readonly ag: AgentViews) {
    const { appErrors, host } = ag.deps;
    if (!appErrors) return;
    // As they come: an agent decides when old requests make room for new ones, or are cleared.
    host.on('exchange', (e) => this.note(e));
    // From the start, not from the first mock on: what is gone from the panel's list by then depends on its counting.
    appErrors.onOccurrence((e) => {
      if (e) return this.count(e);
      this.groups.clear();
      this.times.length = 0;
    });
  }

  /** The agent sends a request with something of its own in it, or one that writes: a server may store it and give it to the app. */
  agentSends(): void {
    this.handled = true;
  }

  /** Whether what is shown must not say which raw texts agree (see above). */
  get neutral(): boolean {
    return this.ag.redact && this.isHandled();
  }

  /** The first error that came in this time, by its id in `list()`. Only for `neutral`: it knows nothing but the clock. */
  during(from: number, to: number, app?: string): string | undefined {
    const whose = (id: string) => this.sessionApps.get(id) ?? app;
    if (app !== undefined) this.learnApps();
    return this.times.find((t) => t.at >= from && t.at <= to && whose(t.sessionId) === app)?.id;
  }

  /** Read anew as well: the proxy knows the rule before its event is here. */
  private isHandled(): boolean {
    return (this.handled ||= this.ag.deps.host.getExchanges().some(isHandled));
  }

  private learnApps(): void {
    for (const { sessionId, app } of this.ag.deps.appErrors?.errors() ?? []) if (app !== undefined) this.sessionApps.set(sessionId, app);
  }

  private note(e: Exchange): void {
    if (!this.handled && isHandled(e)) this.handled = true;
  }

  private count(e: AppErrorOccurrence): void {
    const own = dartOwn(e.message);
    const message = own === undefined ? MAY_QUOTE : redactLogLine(own);
    const type = typeOf(e.message);
    const top = e.appFrame === undefined ? undefined : e.frames[e.appFrame];
    // As in the panel, not by widget: the first one's is shown.
    // §27.2: errors of two apps are never one. With one app nothing changes, also when it was started again.
    const several = this.ag.severalApps();
    if (several) this.learnApps();
    const key = [e.source, type ?? '', message, top ? `${top.uri}:${top.line}:${top.column}` : '', several ? e.sessionId : ''].join('\n');
    const g = this.groups.get(key);
    this.times.push({ at: e.at, id: g?.id ?? `error-${this.nextGroup}`, sessionId: e.sessionId });
    if (this.times.length > MAX_TIMES) this.times.shift();
    if (g) {
      if (e.at < g.at) [g.at, g.first] = [e.at, e];
      if (e.at >= g.lastAt) [g.lastAt, g.last] = [e.at, e];
      g.count++;
      return;
    }
    this.groups.set(key, { id: `error-${this.nextGroup++}`, at: e.at, lastAt: e.at, count: 1, ...(type ? { type } : {}), message, first: e, last: e });
    if (this.groups.size > MAX_GROUPS) {
      const [quiet] = [...this.groups].reduce((a, b) => (b[1].lastAt < a[1].lastAt ? b : a));
      this.groups.delete(quiet);
    }
  }

  /** Oldest first. undefined = this build has none, or the setting is off. */
  list(): readonly ListedError[] | undefined {
    const s = this.ag.deps.appErrors;
    if (!s || s.enabled === false) return undefined;
    const errors = s.errors();
    // Not asked without errors: the list of requests is copied for it.
    if (!this.ag.redact || !(errors.length ? this.isHandled() : this.handled)) return errors.map((e) => ({ ...e, type: typeOf(e.message) }));
    if (this.ag.severalApps()) this.learnApps();
    const appOf = (id: string) => (this.sessionApps.has(id) ? { app: this.sessionApps.get(id) } : {});
    return [...this.groups.values()]
      .sort((a, b) => a.at - b.at)
      .map((g) => ({ ...g.first, ...appOf(g.last.sessionId), id: g.id, at: g.at, lastAt: g.lastAt, count: g.count, message: g.message, type: g.type, links: [], group: { ...g } }));
  }

  /** `errors` with their links and the text to show. Between two that were linked again others get their turn (≤ 40 ms each). */
  async view(errors: readonly ListedError[]): Promise<AppErrorView[]> {
    const { host, appErrors } = this.ag.deps;
    const all = host.getExchanges();
    const ids = new Set(all.map((e) => e.id));
    const neutral = new Map<string, Exchange>();
    const current = new Set([...this.groups.values()].map((g) => g.id));
    for (const id of this.kept.keys()) if (!current.has(id)) this.kept.delete(id);

    const out: AppErrorView[] = [];
    for (const error of errors) {
      if (error.group) {
        out.push({ error, links: await this.linkAgain(error.group, all, neutral), message: error.message });
      } else if (!this.ag.redact) {
        out.push({ error, links: error.links, message: this.ag.scrub(hideQuotedText(error.message)) });
      } else {
        const quotes = appErrors?.quoting(error.id);
        const own = quotes === undefined ? dartOwn(error.message) : undefined;
        const message = quotes ? QUOTES_RESPONSE : quotes === false ? this.ag.scrub(hideQuotedText(error.message)) : (own ?? NOT_LINKED);
        out.push({ error, links: error.links.filter((l) => ids.has(l.exchangeId)), message: redactLogLine(message) });
      }
    }
    return out;
  }

  /** Of the last occurrence, then of the first: those between them would need more than what is kept. */
  private async linkAgain(g: Group, all: readonly Exchange[], neutral: Map<string, Exchange>): Promise<ErrorLink[]> {
    const key = `${g.count} ${g.lastAt}`;
    const kept = this.kept.get(g.id);
    if (kept?.key === key) return kept.links;
    await new Promise<void>((r) => setImmediate(r));
    const near = all.filter((e) => e.startedAt <= g.lastAt && endOf(e) >= g.at - LINK_WINDOW_MS && !e.initiator).map((e) => {
      let n = neutral.get(e.id);
      if (!n) neutral.set(e.id, (n = { ...e, url: redactUrl(e.url), ...(isHandled(e) ? { responseBody: { text: '', encoding: 'utf8', omitted: true } } : {}) }));
      return n;
    });
    const deps = { sourceLine: (uri: string, line: number) => this.ag.deps.sourceLine?.(uri, line), appPackages: () => this.ag.deps.appPackages?.() ?? [] };
    const links: ErrorLink[] = [];
    for (const o of new Set([g.last, g.first])) {
      for (const l of linkError({ ...o, message: neutralMessage(o.message) }, near, deps)) {
        if (links.length < MAX_LINKS && !links.some((x) => x.exchangeId === l.exchangeId)) links.push(l);
      }
    }
    if (this.ag.now() - g.lastAt > SETTLED_MS) this.kept.set(g.id, { key, links });
    return links;
  }

  /** What every view of an error has: no id of ours is hidden, everything else is the app's text and cut or checked. */
  async describe(views: readonly AppErrorView[]): Promise<Record<string, unknown>[]> {
    const frames = views.map(({ error }) => (error.appFrame === undefined ? undefined : error.frames[error.appFrame]));
    const sites = await this.ag.frameViews(frames.filter((f) => f !== undefined));
    const several = this.ag.severalApps();
    return views.map(({ error, message }, i) => {
      const widget = error.widget && /^[\w$<>, ?]{1,200}/.exec(error.widget)?.[0].trim();
      return {
        id: error.id,
        at: error.at,
        ...(error.count > 1 ? { lastAt: error.lastAt } : {}),
        count: error.count,
        source: error.source,
        ...(error.app !== undefined && several ? { app: error.app } : {}),
        ...(error.type ? { type: error.type } : {}),
        message,
        ...(widget ? { widget } : {}),
        ...(frames[i] ? { appLine: this.ag.callSite(sites.shift()!) } : {}),
      };
    });
  }

  evidence(l: ErrorLink): ErrorEvidence[] {
    return l.evidence.map((x) => (x.kind === 'value' && this.ag.redact ? { ...x, path: hidePathKeys(x.path) } : { ...x }));
  }
}
