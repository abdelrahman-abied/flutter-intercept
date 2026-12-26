/** CONTRACTS §26.5: the lines in the list where the app started again. Which runs are over is worked out in the proxy's `runs`. */
import { appRuns, type AppPlace, type RunRequest, type RunStart } from '@flutter-intercept/proxy/runs';

export { appRuns, beforeRestart, type AppRuns, type RunStart } from '@flutter-intercept/proxy/runs';

export interface Divider extends RunStart { /** Before `list[index]`. */ index: number }

/** The lines between runs in what the list shows of `all` (both oldest first): each before its run's first shown request. `places`: `AppInfo`s. */
export function runDividers(list: readonly RunRequest[], all: readonly RunRequest[], places?: readonly AppPlace[]): Divider[] {
  const { starts } = appRuns(all, places);
  if (!starts.size) return [];
  const out: Divider[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < list.length && out.length < starts.size; index++) {
    const { run } = list[index];
    if (!run || seen.has(run)) continue;
    seen.add(run);
    const start = starts.get(run);
    if (start) out.push({ index, ...start });
  }
  return out;
}

/** `app`: which one, when there are several (CONTRACTS §27.2). */
export const DIVIDER_TEXT = (d: RunStart, app = 'App'): string => `${app} ${d.restarted ? 'restarted' : 'started'}`;
