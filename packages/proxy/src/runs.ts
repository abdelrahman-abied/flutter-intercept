/** CONTRACTS §26.5: where the app started again in a list of requests. Pure: for the panel and for agents. */
import type { Exchange } from './types';

export type RunRequest = Pick<Exchange, 'id' | 'run' | 'startedAt'> & Partial<Pick<Exchange, 'durationMs' | 'state' | 'source' | 'viaLan'>>;

export interface RunStart {
  /** Time of the run's first request. */
  at: number;
  /** False: nothing had ended before it, so this is another app (or a second device), not a restart. */
  restarted: boolean;
}

export interface AppRuns {
  /** Every run but the first one, by run id. */
  starts: ReadonlyMap<string, RunStart>;
  /** Runs that a restart ended. A run that may still go on is never one of them. */
  over: ReadonlySet<string>;
  /** Where the oldest run that may go on begins; 0 when that is the first one of all. What names no run and came before is older than the restart. */
  from: number;
}

/** More apps at once than this aren't told apart: the oldest are taken to go on. */
const MAX_APPS = 8;

interface Seen {
  run: string;
  first: number;
  last: number;
  /** When its last request was over; Infinity while one is open. An app that starts again closes its connections. */
  end: number;
  /** The packages its requests come from (`package:shop/…`), and whether it came through the LAN listener. */
  packages: Set<string>;
  lan: boolean;
}

const openState = (s: Exchange['state'] | undefined): boolean => s === 'pending' || s === 'paused-request' || s === 'paused-response';

function packageOf(e: RunRequest): string | undefined {
  const uri = e.source?.appFrame === undefined ? undefined : e.source.frames[e.source.appFrame]?.uri;
  const end = uri?.startsWith('package:') ? uri.indexOf('/') : -1;
  return end > 0 ? uri!.slice(0, end) : undefined;
}

/** Two apps, or one app on two devices, as far as their requests tell. */
const differ = (a: Seen, b: Seen): boolean =>
  a.lan !== b.lan || (a.packages.size > 0 && b.packages.size > 0 && ![...a.packages].some((p) => b.packages.has(p)));

/**
 * What the runs in `all` (oldest first) are to each other. A request only says which run it is from, not which device or
 * app that is: a run that starts while an earlier one has gone quiet is taken for its restart, unless their code or their
 * way in differs. Where several had gone quiet, one of them ended and nobody knows which: all of them stay, until enough
 * restarts followed or one is heard again. Requests without a run don't count.
 */
export function appRuns(all: readonly RunRequest[]): AppRuns {
  const runs = new Map<string, Seen>();
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    if (!e.run) continue;
    let s = runs.get(e.run);
    if (!s) runs.set(e.run, s = { run: e.run, first: i, last: i, end: 0, packages: new Set(), lan: !!e.viaLan });
    s.last = i;
    s.end = Math.max(s.end, openState(e.state) ? Infinity : e.state === 'completed' ? e.startedAt + (e.durationMs ?? 0) : 0);
    const p = packageOf(e);
    if (p && s.packages.size < 20) s.packages.add(p);
  }
  const starts = new Map<string, RunStart>();
  const over = new Set<string>();
  if (runs.size < 2) return { starts, over, from: 0 };

  let live: Seen[] = [];
  /** Per restart whose run isn't known: those it can have been. */
  let unsure: Seen[][] = [];
  for (const s of runs.values()) {
    const { startedAt } = all[s.first];
    const quiet = live.filter((r) => r.last < s.first && r.end <= startedAt && !differ(r, s));
    if (live.length) starts.set(s.run, { at: startedAt, restarted: quiet.length > 0 });
    if (quiet.length) {
      // As many restarts as runs they can have ended: all of these are over.
      unsure.push(quiet);
      const inside = unsure.filter((u) => u.every((r) => quiet.includes(r)));
      if (inside.length >= quiet.length) {
        for (const r of quiet) over.add(r.run);
        live = live.filter((r) => !quiet.includes(r));
        unsure = unsure.filter((u) => !inside.includes(u));
      }
      unsure = unsure.slice(-MAX_APPS);
    }
    live = [...live, s].slice(-MAX_APPS);
  }
  const [oldest, ...later] = runs.values();
  const from = over.has(oldest.run) ? later.find((s) => !over.has(s.run))!.first : 0;
  return { starts, over, from };
}

/**
 * What "Since last restart" leaves out: runs that are over, and what names no run (native code, a background isolate)
 * before the others. Never a request that is still open: it can be paused, and wait for an answer in the panel.
 */
export const beforeRestart = (runs: AppRuns, e: Pick<Exchange, 'run' | 'state'>, index: number): boolean =>
  (e.run ? runs.over.has(e.run) : index < runs.from && !openState(e.state));
