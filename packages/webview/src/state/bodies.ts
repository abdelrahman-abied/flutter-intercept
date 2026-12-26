/**
 * CONTRACTS §26.10: bodies on demand. The host leaves a body over 2 KB out of what it sends (`omitted`); the panel asks for
 * the ones it shows and keeps the last 3 answers. An omitted body has an empty `text`, so whoever reads that one directly
 * takes it for an empty body: `bodyText()` is the only way to the text of a body that came from the host.
 *
 * `body:` in the filter: the host searches the bodies the panel doesn't have. createBodySearch() decides when to ask.
 */
import { type BodyMatches, hasOmitted, parseFilter } from '../filter';
import type { Body, Exchange, HostMsg, ViewMsg } from '../protocol';
import { bodyByteLength, isPaused } from '../util';
import type { State } from './core';
import { shownExchanges } from './insight';

export type BodySide = 'request' | 'response';

export const BODIES_KEPT = 3;

/** One `bodies` answer. `null`: the host has no such body. A side that changed since is taken out: ask again. */
export interface BodyAnswer { id: string; request?: Body | null; response?: Body | null; gone?: true }

export interface BodiesState {
  /** Oldest first, ≤ BODIES_KEPT. */
  answers: readonly BodyAnswer[];
  /** Bumped when an answer (or a question on its way) no longer counts: whoever still waits for a body asks again. */
  asks: number;
  /** Bumped when the searches no longer count (a new list, or another host after a reconnect). */
  lists: number;
  /** What the host found for the filter's `body:` texts. */
  found: BodyMatches;
}

export const NO_BODIES: BodiesState = { answers: [], asks: 0, lists: 0, found: new Map() };

// ---------------------------------------------------------------- reading

export type BodyText =
  /** The whole body, or none at all. */
  | { kind: 'whole'; body: Body | undefined }
  /** The host has it: ask with `getBodies`. `body`: its size, type and first characters. */
  | { kind: 'omitted'; body: Body }
  /** Not even the host has it any more. */
  | { kind: 'gone'; body: Body };

type HasBodies = Pick<State, 'bodies'>;
type Bodies = Pick<Exchange, 'requestBody' | 'responseBody'>;

const sideOf = (ex: Bodies, side: BodySide): Body | undefined => (side === 'request' ? ex.requestBody : ex.responseBody);

/** `bodyText` for a caller that has the body and not its exchange. */
export function readBody(id: string, side: BodySide, body: Body | undefined, state: HasBodies): BodyText {
  if (!body?.omitted) return { kind: 'whole', body };
  const answer = state.bodies.answers.find((a) => a.id === id);
  if (!answer) return { kind: 'omitted', body };
  const got = answer[side];
  if (got) return { kind: 'whole', body: got };
  return { kind: answer.gone || got === null ? 'gone' : 'omitted', body };
}

/** The only reader of a body: whole, omitted (ask for it) or gone. */
export function bodyText(ex: Pick<Exchange, 'id'> & Bodies, side: BodySide, state: HasBodies): BodyText {
  return readBody(ex.id, side, sideOf(ex, side), state);
}

/** The exchange with the bodies the panel has; one it doesn't have stays `omitted`. */
export function withBodies(ex: Exchange, state: HasBodies): Exchange {
  if (!hasOmitted(ex)) return ex;
  const request = bodyText(ex, 'request', state);
  const response = bodyText(ex, 'response', state);
  return {
    ...ex,
    ...(request.kind === 'whole' && request.body ? { requestBody: request.body } : {}),
    ...(response.kind === 'whole' && response.body ? { responseBody: response.body } : {}),
  };
}

// ---------------------------------------------------------------- host messages

const kept = (b: Body | undefined): Body | null => (b && !b.omitted ? b : null);

export function applyBodiesMsg(state: State, msg: Extract<HostMsg, { type: 'bodies' | 'bodyMatches' }>): State {
  const { bodies } = state;
  if (msg.type === 'bodies') {
    const answer: BodyAnswer = msg.gone ? { id: msg.id, gone: true } : { id: msg.id, request: kept(msg.request), response: kept(msg.response) };
    return { ...state, bodies: { ...bodies, answers: [...bodies.answers.filter((a) => a.id !== msg.id), answer].slice(-BODIES_KEPT) } };
  }
  const text = searches.get(msg.seq);
  const prev = text === undefined ? undefined : bodies.found.get(text);
  if (text === undefined || (prev && prev.seq > msg.seq)) return state;
  const ids = new Set(msg.ids);
  // A search that was started again (several `body:` in one filter take turns) begins with nothing: what it found before stays.
  if (prev && prev.seq !== msg.seq) for (const id of prev.ids) ids.add(id);
  const wanted = parseFilter(state.filters.text).bodies;
  const found = new Map([...bodies.found].filter(([t]) => wanted.includes(t)));
  found.set(text, { seq: msg.seq, ids });
  return { ...state, bodies: { ...bodies, found } };
}

/** `snapshot` / `cleared`: another list, maybe from another host. Nothing asked or answered before counts. */
export const forgetBodies = (b: BodiesState): BodiesState => ({ answers: [], asks: b.asks + 1, lists: b.lists + 1, found: new Map() });

/** Exchanges left the list, or an opened file was closed. */
export function dropBodies(b: BodiesState, gone: (id: string) => boolean): BodiesState {
  const answers = b.answers.filter((a) => !gone(a.id));
  return answers.length === b.answers.length ? b : { ...b, answers };
}

/** An exchange was updated: an answer stays only while it is the body the exchange has now. */
export function updateBodies(b: BodiesState, prev: Exchange | undefined, next: Exchange): BodiesState {
  const answer = b.answers.find((a) => a.id === next.id);
  if (!answer) return b;
  const stale = answer.gone ? hasOmitted(next) : undefined;
  const drop = (side: BodySide) => {
    const now = sideOf(next, side);
    return !!now?.omitted && !sameBody(prev && sideOf(prev, side), now) && (!prev || isPaused(prev) || !fits(answer[side], now));
  };
  const request = stale ?? drop('request');
  const response = stale ?? drop('response');
  if (!request && !response) return b;
  const left: BodyAnswer = { id: answer.id, ...(request ? {} : { request: answer.request }), ...(response ? {} : { response: answer.response }) };
  return { ...b, asks: b.asks + 1, answers: b.answers.map((a) => (a === answer ? left : a)) };
}

const sameBody = (a: Body | undefined, b: Body): boolean =>
  !!a?.omitted && a.bytes === b.bytes && a.head === b.head && a.encoding === b.encoding && !!a.truncated === !!b.truncated;

/** The host sends updates in batches: an answer can already hold the body that an update tells about later. */
const fits = (whole: Body | null | undefined, now: Body): boolean =>
  !!whole && whole.encoding === now.encoding && !!whole.truncated === !!now.truncated
  && whole.text.startsWith(now.head ?? '') && bodyByteLength(whole) === now.bytes;

// ---------------------------------------------------------------- `body:` searches

/** After the last key stroke. */
export const SEARCH_DELAY_MS = 250;
/** Several `body:` in one filter: the host keeps one search up to date, the others are started again this often. */
export const SEARCH_AGAIN_MS = 1000;

/** What a number asked for: `bodyMatches` names its search by number only. Never changes once set. */
const searches = new Map<number, string>();
/** Above the numbers of a page that was here before a reload. */
let lastSeq = Date.now();
function newSearch(text: string): number {
  searches.set(++lastSeq, text);
  if (searches.size > 50) searches.delete(searches.keys().next().value!);
  return lastSeq;
}

/** What the host has to look for now, and a mark that changes with the omitted bodies in the list. */
function wantedSearches(state: State): { texts: string[]; mark: string } {
  const texts = parseFilter(state.filters.text).bodies;
  if (!texts.length) return { texts, mark: '' };
  let n = 0;
  let last = '';
  for (const e of shownExchanges(state)) if (hasOmitted(e)) { n++; last = e.id; }
  return n ? { texts, mark: `${n} ${last}` } : { texts: [], mark: '' };
}

/** The host hasn't answered yet for a `body:` of the filter: the list isn't complete. */
export function bodySearching(state: State): boolean {
  return wantedSearches(state).texts.some((t) => !state.bodies.found.has(t));
}

export interface BodySearch {
  /** After every change of the state. */
  update(state: State): void;
  stop(): void;
}

/** Posts `searchBodies` for the filter's `body:` texts: debounced, one at a time (a new search ends the host's last one). */
export function createBodySearch(post: (m: ViewMsg) => void): BodySearch {
  let running: { text: string; seq: number } | undefined;
  /** Text → `mark` when it was asked. */
  const asked = new Map<string, string>();
  let lists = -1;
  let found: BodyMatches | undefined;
  let mark = '';
  let next: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const plan = (text: string | undefined, ms = 0) => {
    if (timer !== undefined) clearTimeout(timer);
    next = text;
    timer = text === undefined ? undefined : setTimeout(() => {
      timer = next = undefined;
      running = { text, seq: newSearch(text) };
      asked.set(text, mark);
      post({ type: 'searchBodies', seq: running.seq, text });
    }, ms);
  };
  const end = () => {
    plan(undefined);
    asked.clear();
    if (running) post({ type: 'searchBodies', seq: newSearch(''), text: '' });
    running = undefined;
  };

  return {
    update(state) {
      const want = wantedSearches(state);
      const answered = found !== state.bodies.found;
      found = state.bodies.found;
      mark = want.mark;
      if (lists !== state.bodies.lists) asked.clear();
      lists = state.bodies.lists;
      if (!want.texts.length) { end(); return; }
      for (const t of asked.keys()) if (!want.texts.includes(t)) asked.delete(t);

      const fresh = want.texts.find((t) => !asked.has(t));
      const again = fresh === undefined && want.texts.length > 1
        ? want.texts.find((t) => t !== running?.text && asked.get(t) !== mark) : undefined;
      const text = fresh ?? again;
      // Another search would end the one that is still wanted: wait until it has answered.
      const busy = running && asked.has(running.text) && found.get(running.text)?.seq !== running.seq;
      if (text === undefined || busy) { plan(undefined); return; }
      // Started already; an answer that came in parts puts it off.
      if (next === text && !answered) return;
      plan(text, fresh !== undefined ? SEARCH_DELAY_MS : SEARCH_AGAIN_MS);
    },
    stop: end,
  };
}
