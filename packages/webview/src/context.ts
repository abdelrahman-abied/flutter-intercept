import { createContext } from 'preact';
import { useContext, useMemo } from 'preact/hooks';
import type { Exchange, ViewMsg } from './protocol';
import { filterExchanges, type Action, type State } from './state';

export interface Ctx {
  state: State;
  dispatch: (a: Action) => void;
  post: (m: ViewMsg) => void;
  /** CONTRACTS §25.6: the exchanges the filters show, computed once per change for the list, status line and Export. */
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
  return useMemo(() => shown ?? filterExchanges(state.exchanges, state.filters, state.contracts), [shown, state.exchanges, state.filters, state.contracts]);
}
