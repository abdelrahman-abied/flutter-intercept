/** CONTRACTS §26.5, §27.2: where the app started again in a list of requests. Pure: for the panel and for agents. */
import type { Exchange } from './types';

export type RunRequest = Pick<Exchange, 'id' | 'run' | 'startedAt'> & Partial<Pick<Exchange, 'durationMs' | 'state' | 'source' | 'viaLan' | 'app'>>;

/** Where an app (`Exchange.app`) runs: `place` is the same for the same project on the same device (`AppInfo`). */
export interface AppPlace {
  app: string;
  place: string;
}

export interface RunStart {
  /** Time of the run's first request. */
  at: number;
  /** False: nothing had ended before it, so this is another app (or a second device), not a restart. */
  restarted: boolean;
  /** `Exchange.app` of the run. */
  app?: string;
}

export interface AppRuns {
  /** Every run but the first one, by run id. */
  starts: ReadonlyMap<string, RunStart>;
  /** Runs that a restart ended. A run that may still go on is never one of them. */
  over: ReadonlySet<string>;
  /** Where the oldest run that may go on begins; 0 when that is the first one of all. What names no run and came before is older than the restart. */
  from: number;
  /** The same per app, for requests that name their app and no run (a background isolate); Infinity when all its runs are over. */
  apps: ReadonlyMap<string, number>;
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
  /** Its process. Undefined also for one that two devices have: an `<os>:<pid>` is only unique on one. */
  app?: string;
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
 * What two runs' processes say: the later one replaced the other (the same process, or another one of the same project on the
 * same device), it is another app, or they don't tell.
 */
function relation(a: Seen, b: Seen, places: ReadonlyMap<string, string>): 'restart' | 'other' | undefined {
  if (a.app === undefined || b.app === undefined) return undefined;
  if (a.app === b.app) return 'restart';
  const [pa, pb] = [places.get(a.app), places.get(b.app)];
  if (pa !== undefined && pb !== undefined) return pa === pb ? 'restart' : 'other';
  return a.app.split(':')[0] === b.app.split(':')[0] ? undefined : 'other'; // another operating system: another device
}

/**
 * What the runs in `all` (oldest first) are to each other. With their processes (`app`, and `places` for them) that is known.
 * Without, a request only says which run it is from, not which device or app that is: a run that starts while an earlier one has gone quiet is taken for its restart, unless their code or their
 * way in differs. Where several had gone quiet, one of them ended and nobody knows which: all of them stay, until enough
 * restarts followed or one is heard again. Requests without a run don't count.
 */
export function appRuns(all: readonly RunRequest[], places: readonly AppPlace[] = []): AppRuns {
  const placeOf = new Map<string, string>();
  const twice = new Set<string>();
  for (const { app, place } of places) {
    if ((placeOf.get(app) ?? place) !== place) twice.add(app);
    placeOf.set(app, place);
  }
  const runs = new Map<string, Seen>();
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    if (!e.run) continue;
    let s = runs.get(e.run);
    if (!s) runs.set(e.run, s = { run: e.run, first: i, last: i, end: 0, packages: new Set(), lan: !!e.viaLan });
    s.last = i;
    s.end = Math.max(s.end, openState(e.state) ? Infinity : e.state === 'completed' ? e.startedAt + (e.durationMs ?? 0) : 0);
    if (e.app && !twice.has(e.app)) s.app ??= e.app;
    const p = packageOf(e);
    if (p && s.packages.size < 20) s.packages.add(p);
  }
  const starts = new Map<string, RunStart>();
  const over = new Set<string>();
  const apps = new Map<string, number>();
  if (runs.size < 2) return { starts, over, from: 0, apps };

  let live: Seen[] = [];
  /** Per restart whose run isn't known: those it can have been. */
  let unsure: Seen[][] = [];
  for (const s of runs.values()) {
    const { startedAt } = all[s.first];
    const ended = live.filter((r) => r.last < s.first && relation(r, s, placeOf) === 'restart');
    // Known which one ended: no other did by this start.
    const quiet = ended.length ? [] : live.filter((r) => r.last < s.first && r.end <= startedAt && !differ(r, s) && !relation(r, s, placeOf));
    if (live.length) starts.set(s.run, { at: startedAt, restarted: ended.length + quiet.length > 0, ...(s.app !== undefined ? { app: s.app } : {}) });
    if (ended.length) {
      for (const r of ended) over.add(r.run);
      live = live.filter((r) => !ended.includes(r));
      unsure = unsure.map((u) => u.filter((r) => !ended.includes(r))).filter((u) => u.length);
    } else if (quiet.length) {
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
  for (const s of runs.values()) {
    if (s.app === undefined) continue;
    const at = apps.get(s.app);
    if (over.has(s.run)) apps.set(s.app, at ?? Infinity);
    else if (at === undefined) apps.set(s.app, 0); // nothing of it is over
    else if (at === Infinity) apps.set(s.app, s.first);
  }
  return { starts, over, from, apps };
}

/**
 * What "Since last restart" leaves out: runs that are over, and what names no run (native code, a background isolate)
 * before the others. Never a request that is still open: it can be paused, and wait for an answer in the panel.
 */
export const beforeRestart = (runs: AppRuns, e: Pick<Exchange, 'run' | 'state' | 'app'>, index: number): boolean =>
  (e.run ? runs.over.has(e.run) : index < ((e.app ? runs.apps.get(e.app) : undefined) ?? runs.from) && !openState(e.state));
