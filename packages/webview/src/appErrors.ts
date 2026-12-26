/**
 * App errors in the panel (CONTRACTS §26.4): the words for an error and for why a request is linked to it. Pure.
 * Everything here says what the evidence says and no more: only a `likely` link "caused" something. Message, names and
 * paths come from the app or a server: they are only ever shown as text.
 */
import type { AppError, ErrorEvidence, ErrorLink } from './protocol';
import { formatDuration } from './util';

/** Ids start again when the host does; with the time an error keeps its name. */
export const errorKey = (e: Pick<AppError, 'id' | 'at'>): string => `${e.id}@${e.at}`;

/** Text with names in code font. */
export type Words = (string | { code: string })[];

export const wordsText = (w: Words): string => w.map((x) => (typeof x === 'string' ? x : x.code)).join('');

export const BADGE: Record<ErrorLink['confidence'], string> = { likely: 'caused an error', possible: 'error nearby' };
/** What stands before the reason. */
export const LEAD: Record<ErrorLink['confidence'], string> = { likely: 'Likely cause', possible: 'Possibly related' };
export const GONE = 'the request is no longer kept';

const MAX_LINE = 300;

/** The first line of the message that says something. */
export function errorTitle(message: string): string {
  const line = message.slice(0, 4000).split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line || 'Error without a message';
}

/** "widgets library · FutureBuilder<User>", "uncaught" */
export function errorOrigin(e: Pick<AppError, 'source' | 'library' | 'widget'>): string {
  const from = e.library || (e.source === 'flutter' ? 'Flutter' : 'uncaught');
  return e.widget ? `${from} · ${e.widget}` : from;
}

const RANK: Record<ErrorEvidence['kind'], number> = { value: 0, quote: 1, http: 2, call: 3, class: 4 };
/** Dart's word for a JSON value → how it reads after "is". */
const IS: Record<string, string> = { Null: 'null', missing: 'missing', 'empty List': 'an empty list' };

function valueWords(e: Extract<ErrorEvidence, { kind: 'value' }>): Words {
  const is = IS[e.actual] ?? `of type ${e.actual}`;
  const expects = e.expected ? `, the app expects ${e.expected}` : '';
  // `$` is the answer itself
  return e.path === '$' ? [`this response is ${is}${expects}`] : [{ code: e.path }, ` is ${is} in this response${expects}`];
}

function evidenceWords(e: ErrorEvidence, durationMs: number | undefined): Words {
  switch (e.kind) {
    case 'value': return valueWords(e);
    case 'quote': return ['the error quotes this response'];
    case 'http':
      if (e.detail === 'timeout') return [durationMs === undefined ? 'the app gave up waiting for the answer' : `the app gave up after ${formatDuration(durationMs)}`];
      return [e.detail === 'url' ? 'the error names this URL' : `the error names this status${e.status === undefined ? '' : `, ${e.status}`}`];
    case 'call': return ['same function ', { code: e.fn }];
    case 'class': return ['same class ', { code: e.name }];
  }
}

/** Why this request is linked to the error: the strongest evidence first, at most two pieces of it. */
export function reasonWords(link: Pick<ErrorLink, 'evidence'>, durationMs?: number): Words {
  const out: Words = [];
  for (const e of [...link.evidence].sort((a, b) => RANK[a.kind] - RANK[b.kind]).slice(0, 2)) {
    if (out.length) out.push('; ');
    out.push(...evidenceWords(e, durationMs));
  }
  return out;
}

export interface Blame { error: AppError; link: ErrorLink }

/** The errors each request is linked to: a `likely` link first, then the newest error. */
export function errorsByExchange(errors: readonly AppError[]): ReadonlyMap<string, Blame[]> {
  const out = new Map<string, Blame[]>();
  for (const error of errors) {
    for (const link of error.links) {
      const list = out.get(link.exchangeId);
      if (list) list.push({ error, link });
      else out.set(link.exchangeId, [{ error, link }]);
    }
  }
  for (const list of out.values()) {
    if (list.length > 1) list.sort((a, b) => Number(b.link.confidence === 'likely') - Number(a.link.confidence === 'likely') || b.error.lastAt - a.error.lastAt);
  }
  return out;
}

/** Tooltip of the badge in the list: "Likely cause of: …\nname is null in this response, the app expects String". */
export function blameTitle(list: readonly Blame[], durationMs?: number): string {
  const { error, link } = list[0];
  const more = list.length > 1 ? `\n+${list.length - 1} more` : '';
  return `${link.confidence === 'likely' ? 'Likely cause of an app error' : 'Possibly related to an app error'}: ${errorTitle(error.message)}\n${wordsText(reasonWords(link, durationMs))}${more}`;
}
