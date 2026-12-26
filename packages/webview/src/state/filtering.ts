/** Traffic list filtering (the filter language lives in ../filter). Split out of ../state.ts (QUALITY-1 Q6). */
import { type BodyMatches, matchesFilter, parseFilter } from '../filter';
import { appsView, appTexts } from '../apps';
import type { AppInfo, ContractSummary, Exchange } from '../protocol';
import { appRuns, beforeRestart } from '../runs';
import { isPaused, statusClassOf } from '../util';
import type { Filters, State } from './core';

// ---------------------------------------------------------------- filtering

export function hasActiveFilters(f: Filters): boolean {
  return !!f.text.trim() || !!f.method || f.statusClasses.length > 0 || f.pausedOnly || !!f.issue || !!f.sinceRestart || !!f.apps?.length;
}

/**
 * The text box speaks the filter language in ./filter (free words match the URL, m: s: t: body: h: state:
 * src:, -negation); it is AND-ed with the method / status-class / paused-only controls. `bodies` = `state.bodies.found`:
 * without it a `body:` doesn't find what is only in an omitted body (CONTRACTS §26.10). `apps`: the processes the host
 * knows, for `app:`, the chips of the apps and which run is over (§27.2).
 */
export function filterExchanges(
  exchanges: Exchange[], f: Filters, contracts?: Record<string, ContractSummary>, bodies?: BodyMatches, apps: readonly AppInfo[] = [],
): Exchange[] {
  const parsed = parseFilter(f.text);
  // Browser-internal traffic is hidden unless the toggle is on or the filter asks for it (`browser:`).
  const hideBrowser = !f.showBrowser && !parsed.keys.has('browser');
  if (!hasActiveFilters(f) && !(hideBrowser && exchanges.some(isBrowserInternal))) return exchanges;
  const method = f.method.toUpperCase();
  const only = f.issue && new Set(f.issue.ids);
  const runs = f.sinceRestart ? appRuns(exchanges, apps) : undefined;
  const ofApps = f.apps?.length ? { keys: new Set(f.apps), of: appsView(exchanges, apps).of } : undefined;
  const ctx = { contracts, bodies, apps: parsed.keys.has('app') ? appTexts(apps) : undefined };
  return exchanges.filter((e, i) => {
    if (only && !only.has(e.id)) return false;
    if (runs && beforeRestart(runs, e, i)) return false;
    if (ofApps && !ofApps.keys.has(ofApps.of(e.app)?.key ?? '')) return false;
    if (hideBrowser && e.browserInternal) return false;
    if (f.pausedOnly && !isPaused(e)) return false;
    if (method && e.method.toUpperCase() !== method) return false;
    if (f.statusClasses.length) {
      const c = statusClassOf(e);
      if (!c || !f.statusClasses.includes(c)) return false;
    }
    return parsed.empty || matchesFilter(e, parsed, ctx);
  });
}

const isBrowserInternal = (e: Exchange) => !!e.browserInternal;

/** How many browser-internal exchanges the list hides right now (0 when the toggle or a `browser:` token shows them). */
export function hiddenBrowserCount(exchanges: Exchange[], f: Filters): number {
  if (f.showBrowser || parseFilter(f.text).keys.has('browser')) return 0;
  let n = 0;
  for (const e of exchanges) if (e.browserInternal) n++;
  return n;
}

export function findExchange(state: Pick<State, 'exchanges'>, id: string): Exchange | undefined {
  for (let k = state.exchanges.length - 1; k >= 0; k--) if (state.exchanges[k].id === id) return state.exchanges[k];
  return undefined;
}

/**
 * After exchanges left the list: an issue filter without any of its requests, and a compare selection that is gone, are
 * dropped (CONTRACTS §25.4 / §25.5). The same object when nothing changes.
 */
export function dropGone(state: State): State {
  const { issue } = state.filters;
  const ids = issue && new Set(issue.ids);
  const staleIssue = !!ids && !state.exchanges.some((e) => ids.has(e.id));
  const staleCompare = !!state.compareId && !findExchange(state, state.compareId);
  if (!staleIssue && !staleCompare) return state;
  return {
    ...state,
    filters: staleIssue ? { ...state.filters, issue: undefined } : state.filters,
    compareId: staleCompare ? undefined : state.compareId,
  };
}

export function pausedCount(exchanges: Exchange[]): number {
  let n = 0;
  for (const e of exchanges) if (isPaused(e)) n++;
  return n;
}
