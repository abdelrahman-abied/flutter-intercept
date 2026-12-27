/**
 * CONTRACTS §26.4, §26.7, §26.9: app errors, opened files and the resilience check.
 *
 * **Opened files.** The list shows live traffic, or one opened file instead of it. `State.exchanges` is always the live
 * list; `shownExchanges(state)` is what is on screen. Selection, filters and detail tab belong to what is on screen:
 * those of the live list are put aside (`InsightState.live`) while a file is shown and given back with "Back to live",
 * and each file keeps its own. Live traffic goes on meanwhile (`applyBesideFile`).
 */
import type { AppError, AppInfo, Exchange, FaultCandidate, FaultRun, HostMsg, OpenedFile } from '../protocol';
import { errorKey } from '../appErrors';
import { type AppGroup, appLabel, appsView, keptApps } from '../apps';
import { faultSummary } from '../faults';
import type { WsDraft } from '../ws';
import { type DetailTab, EMPTY_FILTERS, type Filters, type State } from './core';
import { notice, omit } from './internal';
import { heldKey, tooLateText, wentOnBefore } from './wsDecision';

export type InsightMsg = Extract<HostMsg, { type: 'appErrors' | 'openedTraffic' | 'trafficFileClosed' | 'faultEndpoints' | 'faultRun' | 'apps' }>;

/** What a list had selected and filtered when another one took its place. */
export interface ListView { selectedId?: string; filters: Filters; detailTab: DetailTab }

export interface OpenedView {
  file: OpenedFile;
  exchanges: Exchange[];
  /** More parts are on the way. */
  loading?: true;
  view?: ListView;
}

export interface InsightState {
  /** CONTRACTS §27.2: the processes that run or ran with interception, oldest first. */
  apps: AppInfo[];
  /** Oldest first, as the host sends them. */
  appErrors: AppError[];
  /** `errorKey` of the errors the user hid. Not remembered: the host counts its ids anew every time it starts. */
  hiddenErrors: string[];
  /** Oldest first (≤ 5: the host closes the oldest). */
  files: OpenedView[];
  /** The file on screen; undefined = live traffic. */
  shownFile?: string;
  /** While a file is shown: the live list's own view, and how many live requests came meanwhile. */
  live?: ListView & { arrived: number };
  /** The endpoints the check can test, once asked for. */
  faultEndpoints?: { endpoints: FaultCandidate[]; canRestart: boolean };
  faultRun?: FaultRun;
  /** The list or form open under the filter row. `errorId`: the error it was opened for. */
  panel?: { kind: 'errors' | 'check'; errorId?: string };
  /** §26.6 "Send a message". Here and not in the form: a message that is held meanwhile takes the form's tab away. */
  wsDraft?: WsDraft;
}

export const NO_INSIGHT: InsightState = { apps: [], appErrors: [], hiddenErrors: [], files: [] };

// ---------------------------------------------------------------- what is on screen

export type InsightPick = Pick<State, 'exchanges' | 'insight'>;

/** The file on screen, if it isn't live traffic. */
export function shownFile(state: Pick<State, 'insight'>): OpenedView | undefined {
  const id = state.insight.shownFile;
  return id === undefined ? undefined : state.insight.files.find((f) => f.file.id === id);
}

/** The exchanges the list, its filters, the counts and the keyboard work on: the opened file's, or live traffic. */
export function shownExchanges(state: InsightPick): Exchange[] {
  return shownFile(state)?.exchanges ?? state.exchanges;
}

/** Ids of opened exchanges are never those of live traffic (CONTRACTS §26.7). */
export const isOpenedId = (id: string | undefined): boolean => !!id && id.startsWith('open-');

/** A live exchange or one of any open file. */
export function exchangeById(state: InsightPick, id: string | undefined): Exchange | undefined {
  if (!id) return undefined;
  if (!isOpenedId(id)) {
    for (let k = state.exchanges.length - 1; k >= 0; k--) if (state.exchanges[k].id === id) return state.exchanges[k];
    return undefined;
  }
  for (const f of state.insight.files) {
    const found = f.exchanges.find((e) => e.id === id);
    if (found) return found;
  }
  return undefined;
}

/** The filters of the live list, also while a file with its own is shown (exports, recordings). */
export function liveFilters(state: Pick<State, 'insight' | 'filters'>): Filters {
  return state.insight.live?.filters ?? state.filters;
}

/** The live list's view, for what is kept across reloads (an opened file isn't). */
export function liveView(state: Pick<State, 'insight' | 'filters' | 'selectedId' | 'detailTab'>): ListView {
  const { selectedId, filters, detailTab } = state.insight.live ?? state;
  return { selectedId, filters, detailTab };
}

/** Errors the user didn't hide, oldest first. */
export function visibleErrors(insight: Pick<InsightState, 'appErrors' | 'hiddenErrors'>): AppError[] {
  if (!insight.hiddenErrors.length) return insight.appErrors;
  const hidden = new Set(insight.hiddenErrors);
  return insight.appErrors.filter((e) => !hidden.has(errorKey(e)));
}

// ---------------------------------------------------------------- live traffic or a file

const viewOf = (s: ListView): ListView => ({ selectedId: s.selectedId, filters: s.filters, detailTab: s.detailTab });

/** `files` with what the one on screen has selected and filtered. */
function keepView(state: State): OpenedView[] {
  const { files, shownFile: id } = state.insight;
  return id === undefined ? files : files.map((f) => (f.file.id === id ? { ...f, view: viewOf(state) } : f));
}

/** Shows an opened file or, without an id, live traffic; the list on screen keeps its selection and filters for later. */
export function showFile(state: State, id: string | undefined): State {
  const { insight } = state;
  if (insight.shownFile === id) return state;
  const to = id === undefined ? undefined : insight.files.find((f) => f.file.id === id);
  if (id !== undefined && !to) return state;
  const live = insight.live ?? { ...viewOf(state), arrived: 0 };
  const view: ListView = to ? to.view ?? { filters: EMPTY_FILTERS, detailTab: 'response' } : live;
  return {
    ...state,
    ...viewOf(view),
    insight: { ...insight, files: keepView(state), shownFile: id, live: to ? live : undefined, panel: undefined },
    composer: state.composer?.open ? { ...state.composer, open: false } : state.composer,
  };
}

/** Not about the live list: these are applied to the state as it is. */
const OWN: ReadonlySet<HostMsg['type']> = new Set<Exclude<InsightMsg['type'], 'apps'> | 'bodies' | 'bodyMatches'>([
  'appErrors', 'openedTraffic', 'trafficFileClosed', 'faultEndpoints', 'faultRun', 'bodies', 'bodyMatches',
]);

/**
 * Applies a host message with `apply`. While a file is on screen, a message about live traffic works on the live list's own
 * selection and filters, so that neither gets in the way of the other. Only what leads to a live request ends the file's
 * turn: a notification's "Show" and a request the user sent.
 */
export function applyBesideFile(state: State, msg: HostMsg, apply: (s: State, m: HostMsg) => State): State {
  const { live } = state.insight;
  if (!live || OWN.has(msg.type)) return afterHostMsg(state, apply(state, msg), msg);
  const next = afterHostMsg(state, apply({ ...state, ...viewOf(live) }, msg), msg);
  const toLive = msg.type === 'select' ? next.revealSeq !== state.revealSeq
    : msg.type === 'sent' ? next.pendingSelectId === undefined
    : state.pendingSelectId !== undefined && next.pendingSelectId === undefined;
  if (toLive) return { ...next, insight: { ...next.insight, files: keepView(state), shownFile: undefined, live: undefined } };
  const arrived = msg.type === 'snapshot' || msg.type === 'cleared' ? 0
    : live.arrived + (msg.type === 'exchange' && next.exchanges.length > state.exchanges.length ? 1 : 0);
  return { ...next, ...viewOf(state), insight: { ...next.insight, live: { ...viewOf(next), arrived } } };
}

function afterHostMsg(before: State, state: State, msg: HostMsg): State {
  let next = state;
  // The live list forgets a compare selection it doesn't hold; one from a file that is open stays (§26.7).
  if (before.compareId && !next.compareId && isOpenedId(before.compareId) && exchangeById(next, before.compareId)) {
    next = { ...next, compareId: before.compareId };
  }
  switch (msg.type) {
    case 'cleared':
      return { ...next, insight: { ...next.insight, appErrors: [], hiddenErrors: [] } };
    case 'snapshot':
      // The host sends open files again, from their first part.
      return next.insight.files.some((f) => f.loading)
        ? { ...next, insight: { ...next.insight, files: next.insight.files.map((f) => ({ ...f, loading: undefined })) } } : next;
    case 'exchange': {
      // §26.6: the next message is held in the same phase as the one just decided; the editor is free again.
      const { exchange } = msg;
      const { id } = exchange;
      const decided = before.resolving[id];
      if (!decided) return next;
      const held = heldKey(exchange);
      // An abort is for the connection, not for one message.
      if (decided === true) return !held || held === heldKey(exchangeById(before, id)) ? next : { ...next, resolving: omit(next.resolving, id) };
      if (held === decided.key) return next;
      return {
        ...next, resolving: omit(next.resolving, id),
        ...(wentOnBefore(exchange, decided) ? { notice: notice(tooLateText(decided.act)) } : {}),
      };
    }
    default:
      return next;
  }
}

// ---------------------------------------------------------------- host messages

export function applyInsightMsg(state: State, msg: InsightMsg): State {
  const { insight } = state;
  switch (msg.type) {
    case 'appErrors': {
      const keys = new Set(msg.errors.map(errorKey));
      const hiddenErrors = insight.hiddenErrors.filter((k) => keys.has(k));
      return { ...state, insight: { ...insight, appErrors: msg.errors, hiddenErrors } };
    }

    case 'openedTraffic':
      return addPart(state, msg);

    case 'trafficFileClosed': {
      const shown = insight.shownFile === msg.id;
      let next = shown ? showFile(state, undefined) : state;
      // CONTRACTS §28.2: the sample goes when the first app starts, maybe while somebody reads it.
      if (shown && insight.files.find((f) => f.file.id === msg.id)?.file.kind === 'sample') next = { ...next, notice: notice('The sample traffic was closed. This is your app\'s live traffic now.') };
      const files = next.insight.files.filter((f) => f.file.id !== msg.id);
      if (files.length === next.insight.files.length) return next;
      const s = { ...next, insight: { ...next.insight, files } };
      return isOpenedId(s.compareId) && !exchangeById(s, s.compareId) ? { ...s, compareId: undefined } : s;
    }

    case 'faultEndpoints':
      return { ...state, insight: { ...insight, faultEndpoints: { endpoints: msg.endpoints, canRestart: msg.canRestart } } };

    case 'faultRun': {
      const next = { ...state, insight: { ...insight, faultRun: msg.run } };
      const ended = insight.faultRun?.state === 'running' && msg.run && msg.run.state !== 'running';
      if (!ended) return next;
      const app = checkedApp(next, msg.run!);
      return { ...next, notice: notice(faultSummary(msg.run!, app && appLabel(app))) };
    }

    case 'apps': {
      const { filters } = state;
      const apps = keptApps(filters.apps, msg.apps);
      return { ...state, insight: { ...insight, apps: msg.apps }, ...(apps?.length === filters.apps?.length ? {} : { filters: { ...filters, apps } }) };
    }
  }
}

/** The app a check is about; undefined when there is only one. */
export function checkedApp(state: InsightPick, run: Pick<FaultRun, 'app'>): AppGroup | undefined {
  const v = appsView(state.exchanges, state.insight.apps);
  return v.groups.length > 1 ? v.of(run.app) : undefined;
}

/** One part of an opened file (§26.13): the first one shows it, unless the host only sends again what is open already. */
function addPart(state: State, msg: Extract<HostMsg, { type: 'openedTraffic' }>): State {
  const { insight } = state;
  const { file } = msg;
  const loading = msg.more ? { loading: true as const } : { loading: undefined };
  const prev = insight.files.find((f) => f.file.id === file.id);
  const put = (f: OpenedView): State => ({
    ...state, insight: { ...insight, files: prev ? insight.files.map((x) => (x === prev ? f : x)) : [...insight.files, f] },
  });
  if (prev?.loading) return put({ ...prev, file, exchanges: prev.exchanges.concat(msg.exchanges), ...loading });
  // Ids start again with the host: the same id with another name is another file.
  if (prev && prev.file.name === file.name && prev.file.count === file.count) return put({ ...prev, file, exchanges: msg.exchanges, ...loading });
  const next = put({ file, exchanges: msg.exchanges, ...loading });
  if (insight.shownFile === file.id) return { ...next, selectedId: undefined, filters: EMPTY_FILTERS, view: 'traffic' };
  return { ...showFile(next, file.id), view: 'traffic' };
}
