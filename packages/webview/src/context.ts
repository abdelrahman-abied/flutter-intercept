import { createContext } from 'preact';
import { useContext, useMemo } from 'preact/hooks';
import type { Exchange, ViewMsg } from './protocol';
import { filterExchanges, shownExchanges, type Action, type State } from './state';

export interface Ctx {
  state: State;
  dispatch: (a: Action) => void;
  post: (m: ViewMsg) => void;
  /** CONTRACTS §25.6: the exchanges the filters show, computed once per change for the list, status line and Export (an opened file's while one is on screen, §26.7). */
  shown?: Exchange[];
}

export const AppContext = createContext<Ctx | null>(null);

export function useApp(): Ctx {
  const c = useContext(AppContext);
  if (!c) throw new Error('AppContext missing');
  return c;
}

/** The exchanges the filters show (oldest first). */
export function useShown(): Exchange[] {
  const { state, shown } = useApp();
  const all = shownExchanges(state);
  return useMemo(() => shown ?? filterExchanges(all, state.filters, state.contracts, state.bodies.found, state.insight.apps), [shown, all, state.filters, state.contracts, state.bodies.found, state.insight.apps]);
}
