/**
 * CONTRACTS §27.2: which app a request is from, when several run at once. Pure. The host says which processes there are
 * (`AppInfo`), a request names its own (`Exchange.app`). Names are shown as text, never read.
 */
import { routeTemplate } from '@flutter-intercept/proxy/rules';
import type { AppInfo, Exchange, FaultCandidate } from './protocol';

/** One app on one device: a process that took over from another one is the same app. */
export interface AppGroup {
  /** `AppInfo.place`; for a process the host doesn't know its operating system. */
  key: string;
  name: string;
  device: string;
  /** Undefined: the host doesn't know. */
  running?: boolean;
  /** The process that runs, or ran last (`Exchange.app`). */
  app?: string;
  /** Its requests in the list. */
  count: number;
}

export interface AppsView {
  /** Those with requests in the list, then the others the host knows. */
  groups: readonly AppGroup[];
  /** Requests of two apps or more are in the list: which one it is, is worth saying. */
  several: boolean;
  /** By `Exchange.app`; undefined for a request that names none, or one that two devices have. */
  of: (app: string | undefined) => AppGroup | undefined;
}

const OS: ReadonlyMap<string, string> = new Map([
  ['android', 'Android'], ['ios', 'iOS'], ['macos', 'macOS'], ['windows', 'Windows'], ['linux', 'Linux'], ['fuchsia', 'Fuchsia'],
]);
const unknownKey = (app: string): string => `os:${app.split(':')[0]}`;
const unknownGroup = (key: string): AppGroup => {
  const os = key.slice(3);
  return { key, name: `${OS.get(os) ?? os} app`, device: '', count: 0 };
};

function build(exchanges: readonly Pick<Exchange, 'app'>[], apps: readonly AppInfo[]): AppsView {
  const byPlace = new Map<string, AppGroup>();
  const placeOf = new Map<string, string>();
  const twice = new Set<string>();
  const used = new Map<string, number>();
  for (const a of apps) {
    // The same process number on two devices: its requests can't be told apart, and nothing claims to.
    if ((placeOf.get(a.app) ?? a.place) !== a.place) twice.add(a.app);
    placeOf.set(a.app, a.place);
    let g = byPlace.get(a.place);
    if (!g) {
      const title = `${a.name}\n${a.device}`;
      const n = (used.get(title) ?? 0) + 1;
      used.set(title, n);
      byPlace.set(a.place, (g = { key: a.place, name: a.name, device: n > 1 ? `${a.device} (${n})` : a.device, count: 0 }));
    }
    if (a.running || !g.running) Object.assign(g, { app: a.app, running: a.running });
  }
  const unknown = new Map<string, AppGroup>();
  const of = (app: string | undefined): AppGroup | undefined =>
    (!app || twice.has(app) ? undefined : byPlace.get(placeOf.get(app) ?? '') ?? unknown.get(unknownKey(app)));
  const seen = new Set<AppGroup>();
  for (const { app } of exchanges) {
    if (!app || twice.has(app)) continue;
    if (!placeOf.has(app) && !unknown.has(unknownKey(app))) unknown.set(unknownKey(app), unknownGroup(unknownKey(app)));
    const g = of(app)!;
    g.count++;
    seen.add(g);
  }
  return { groups: [...seen, ...[...byPlace.values()].filter((g) => !seen.has(g))], several: seen.size > 1, of };
}

let last: { exchanges: readonly unknown[]; apps: readonly AppInfo[]; view: AppsView } | undefined;

/** Worked out once per change: the toolbar, the list and the details ask for the same. */
export function appsView(exchanges: readonly Exchange[], apps: readonly AppInfo[]): AppsView {
  if (last?.exchanges !== exchanges || last.apps !== apps) last = { exchanges, apps, view: build(exchanges, apps) };
  return last.view;
}

/** "shop on Pixel 9" */
export const appLabel = (g: Pick<AppGroup, 'name' | 'device'>): string => (g.device ? `${g.name} on ${g.device}` : g.name);

/** What tells an app from the others in few words: its device when all of them are the same app, else also its name. */
export function appShort(g: AppGroup, among: readonly AppGroup[]): { main: string; sub: string } {
  const others = among.filter((x) => x !== g);
  if (g.device && others.every((x) => x.name === g.name)) return { main: g.device, sub: '' };
  return { main: g.name, sub: others.every((x) => x.device === g.device) ? '' : g.device };
}

/** What `app:` in the filter looks through: process → name, device and process, in lower case. */
export function appTexts(apps: readonly AppInfo[]): ReadonlyMap<string, string> {
  return new Map(apps.map((a) => [a.app, `${a.name}\n${a.device}\n${a.app}`.toLowerCase()]));
}

/** The keys of the filter's chips that still stand for something, or undefined for none. */
export function keptApps(keys: readonly string[] | undefined, apps: readonly AppInfo[]): string[] | undefined {
  const kept = keys?.filter((k) => k.startsWith('os:') || apps.some((a) => a.place === k));
  return kept?.length ? kept : undefined;
}

// ---------------------------------------------------------------- the resilience check (§27.2)

export const runningApps = (v: AppsView): AppGroup[] => v.groups.filter((g) => g.running && g.app);

/** The app to check when nobody chose one: the only one the list is filtered to, else the one heard last. */
export function likelyApp(running: readonly AppGroup[], v: AppsView, exchanges: readonly Exchange[], filtered: readonly string[] | undefined): AppGroup | undefined {
  const picked = running.filter((g) => filtered?.includes(g.key));
  if (picked.length === 1) return picked[0];
  for (let i = exchanges.length - 1; i >= 0; i--) {
    const g = v.of(exchanges[i].app);
    if (g && running.includes(g)) return g;
  }
  return running[0];
}

const endpointOf = (host: string, route: string): string => `${host.toLowerCase()} ${route}`;

/** The endpoints `g` calls. The host only says who called one last (`FaultCandidate.app`), so the list's requests count too. */
export function endpointsOf(g: AppGroup, all: readonly FaultCandidate[], v: AppsView, exchanges: readonly Exchange[]): FaultCandidate[] {
  const calls = new Set<string>();
  for (const e of exchanges) {
    if (e.method !== 'GET' || e.kind || !e.app || v.of(e.app) !== g) continue;
    const m = /^https?:\/\/([^/?#]*)([^?#]*)/i.exec(e.url);
    if (m) calls.add(endpointOf(m[1], routeTemplate(m[2] || '/') + (e.graphql?.operationName ? ` (${e.graphql.operationName})` : '')));
  }
  return all.filter((c) => !c.app || v.of(c.app) === g || calls.has(endpointOf(c.host, c.route)));
}
