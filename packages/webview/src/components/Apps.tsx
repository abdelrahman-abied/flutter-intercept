// CONTRACTS §27.2: which app, when requests of two or more are in the list. With one app none of this is on screen.
import { appLabel, appShort, appsView, type AppGroup, type AppsView } from '../apps';
import { useApp } from '../context';
import type { Exchange } from '../protocol';
import { shownFile } from '../state';
import { MenuButton } from './bits';
import { Icon } from './Icon';

export function useApps(): AppsView {
  const { state } = useApp();
  return appsView(state.exchanges, state.insight.apps);
}

/** Names an app by its process where that says something: in live traffic, with requests of several in the list. */
export function useAppOf(): (app: string | undefined) => AppGroup | undefined {
  const { state } = useApp();
  const v = useApps();
  return v.several && !shownFile(state) ? v.of : () => undefined;
}

/** The app of an error that doesn't say (`AppError.app`): that of the requests it is linked to, never another one's. */
export const appOfError = (links: readonly { exchangeId: string }[], find: (id: string) => Exchange | undefined): string | undefined => {
  for (const l of links) {
    const app = find(l.exchangeId)?.app;
    if (app) return app;
  }
  return undefined;
};

/** More are in a menu: the filter row stays one or two lines. */
const MAX_CHIPS = 4;

const requests = (n: number): string => `${n} request${n === 1 ? '' : 's'}`;
const stateOf = (g: AppGroup): string => (g.running === undefined ? '' : g.running ? ', running' : ', not running');

/** One toggle per app in the filter row: only these apps' requests are listed. */
export function AppChips() {
  const { state, dispatch } = useApp();
  const v = useApps();
  const picked = state.filters.apps ?? [];
  // What the list is filtered to always has its chip: without one nothing says why requests are missing.
  const shown = v.groups.filter((g) => (v.several && g.count > 0) || picked.includes(g.key));
  const gone = picked.filter((k) => !shown.some((g) => g.key === k)).map((key): AppGroup => ({ key, name: 'An app without requests', device: '', count: 0 }));
  const all = [...shown, ...gone];
  if (!all.length) return null;
  const toggle = (g: AppGroup) => {
    const apps = picked.includes(g.key) ? picked.filter((k) => k !== g.key) : [...picked, g.key];
    dispatch({ type: 'setFilters', patch: { apps: apps.length ? apps : undefined } });
  };
  // A pressed one is never only in the menu.
  const chips = all.length <= MAX_CHIPS ? all : all.filter((g, i) => i < MAX_CHIPS - 1 || picked.includes(g.key));
  const rest = all.filter((g) => !chips.includes(g));
  return (
    <div class="toggles app-chips" role="group" aria-label="Filter by app">
      {chips.map((g) => {
        const { main, sub } = appShort(g, all);
        const on = picked.includes(g.key);
        return (
          <button key={g.key} type="button" class={`toggle app-chip${g.running === false ? ' ended' : ''}`} aria-pressed={on}
            aria-label={`${appLabel(g)}, ${requests(g.count)}${stateOf(g)}`}
            title={`${appLabel(g)}: ${requests(g.count)}${stateOf(g)}\n${on ? 'Click to show the other apps too' : 'Click to show only this app'}`} onClick={() => toggle(g)}>
            {g.running !== undefined && <span class={`dot ${g.running ? 'running' : 'ended'}`} aria-hidden="true" />}
            <span class="app-chip-name"><bdi>{main}</bdi>{sub && <span class="muted"> <bdi>{sub}</bdi></span>}</span>
            <span class="count">{g.count}</span>
          </button>
        );
      })}
      {rest.length > 0 && (
        <MenuButton label="More apps" buttonLabel={`${rest.length} more app${rest.length === 1 ? '' : 's'}`} title="More apps with requests in the list" items={rest.map((g) => ({
          label: `${appLabel(g)} (${g.count})`, title: `Show only the requests of ${appLabel(g)}${stateOf(g)}`, onSelect: () => toggle(g),
        }))}>
          +{rest.length} <Icon name="chevronDown" />
        </MenuButton>
      )}
    </div>
  );
}
