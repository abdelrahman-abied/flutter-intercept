/**
 * The files open in the panel (CONTRACTS §26.7): kept apart from live traffic, looked up by the ids their exchanges have
 * (`open-<fileId>-<n>`), never written anywhere.
 */
import type { Exchange } from '@flutter-intercept/proxy';
import type { OpenedFile, OpenedTraffic } from './types';
import { exchangeId } from './values';

export const MAX_OPEN_FILES = 5;

export interface OpenedStore {
  /** An id for the next file: part of its exchanges' ids, never used twice. */
  nextId(): string;
  /** Adds a file. Past the limit the one opened longest ago is closed; its id is returned, so the panel can be told. */
  add(traffic: OpenedTraffic): string[];
  /** False: there was no such file. */
  close(id: string): boolean;
  /** Oldest first, without the exchanges. */
  list(): OpenedFile[];
  traffic(id: string): OpenedTraffic | undefined;
  /** An exchange of any open file by its id, without searching. */
  get(id: string): Exchange | undefined;
  clear(): void;
}

const PREFIX = 'open-';

/** True for the id of an opened exchange, also when its file is closed by now: it must never be looked up in live traffic. */
export const isOpenedId = (id: unknown): boolean => typeof id === 'string' && id.startsWith(PREFIX);

export function createOpenedStore(limits: { files?: number } = {}): OpenedStore {
  const max = Math.max(1, Math.floor(limits.files ?? MAX_OPEN_FILES));
  const files = new Map<string, OpenedTraffic>();
  let last = 0;
  return {
    nextId: () => `f${++last}`,
    add(traffic) {
      files.delete(traffic.id);
      files.set(traffic.id, traffic);
      const closed: string[] = [];
      for (const id of files.keys()) {
        if (files.size <= max) break;
        files.delete(id);
        closed.push(id);
      }
      return closed;
    },
    close: (id) => files.delete(id),
    list: () => [...files.values()].map(({ exchanges: _exchanges, ...file }) => ({ ...file, problems: [...file.problems] })),
    traffic: (id) => files.get(id),
    get(id) {
      if (!isOpenedId(id)) return undefined;
      const dash = id.lastIndexOf('-');
      const fileId = id.slice(PREFIX.length, dash);
      const index = Number(id.slice(dash + 1)) - 1;
      const e = files.get(fileId)?.exchanges[index];
      return e && id === exchangeId(fileId, index) ? e : undefined; // "open-f1-01" is nobody's id
    },
    clear: () => files.clear(),
  };
}
