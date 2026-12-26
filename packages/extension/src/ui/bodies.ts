/**
 * CONTRACTS §26.10: bodies on demand. The panel gets an exchange without its bodies over 2 KB (`listedBody`), asks for the
 * ones it shows (`getBodies`) and has the host look through the others (`searchBodies`: BodySearches). No vscode.
 */
import type { Body, Exchange } from '@flutter-intercept/proxy';

/** A larger body is left out of what the panel gets. */
export const UI_MAX_BODY_BYTES = 2048;
const HEAD_CHARS = 64;

/** Exchanges are sent again on every change, their bodies hardly ever change: measured once. */
const listed = new WeakMap<Body, { text: string; view: Body }>();

/** The body as the panel's list gets it: whole, or `omitted` with its size and the first characters of a text. */
export function listedBody(body: Body): Body {
  if (body.omitted || body.text.length * 3 <= UI_MAX_BODY_BYTES) return body;
  const known = listed.get(body);
  if (known && known.text === body.text) return known.view;
  const bytes = Buffer.byteLength(body.text, body.encoding === 'base64' ? 'base64' : 'utf8');
  const view: Body = bytes <= UI_MAX_BODY_BYTES ? body : {
    text: '',
    encoding: body.encoding,
    ...(body.truncated ? { truncated: true } : {}),
    omitted: true,
    bytes,
    ...(body.encoding === 'utf8' ? { head: body.text.slice(0, HEAD_CHARS) } : {}),
  };
  listed.set(body, { text: body.text, view });
  return view;
}

// ------------------------------------------------------------------ `body:` in the panel's filter

/** What `searchBodies` may ask for; the panel's own limit for one `body:` is the same. */
export const MAX_SEARCH_CHARS = 1000;
/** One slice of work; the proxy runs on the same thread (≤ 50 ms with the one body that may still follow, ≤ 5 MB). */
const SLICE_MS = 20;
/** New requests are searched together this often. */
export const SEARCH_UPDATE_MS = 250;

interface Search {
  seq: number;
  /** Lower case, as the panel searches the bodies it has. */
  needle: string;
  queue: Map<string, Exchange>;
  ids: Set<string>;
  /** Bodies looked through: an exchange comes again with every change. */
  known: WeakMap<Body, boolean>;
  /** The first answer waits for the whole first pass: a part of it would look like all there is. */
  answered: boolean;
  changed: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface BodySearchDeps<S> {
  /** Everything there is now: live traffic and the opened files. */
  exchanges(): Iterable<Exchange>;
  /** `ids`: all matches so far. */
  found(sink: S, seq: number, ids: string[]): void;
}

/** One search per panel: in slices, then kept up to date with what arrives. */
export class BodySearches<S> {
  private readonly active = new Map<S, Search>();

  constructor(private readonly deps: BodySearchDeps<S>) {}

  /** A new search ends the panel's last one; an empty text only ends it. An older `seq` than the running one is late. */
  start(sink: S, seq: number, text: string): void {
    const last = this.active.get(sink);
    if (last && seq < last.seq) return;
    this.stop(sink);
    if (!text) return;
    const s: Search = { seq, needle: text.toLowerCase(), queue: new Map(), ids: new Set(), known: new WeakMap(), answered: false, changed: false };
    for (const e of this.deps.exchanges()) s.queue.set(e.id, e);
    this.active.set(sink, s);
    this.schedule(sink, s, 0);
  }

  stop(sink: S): void {
    const s = this.active.get(sink);
    if (s?.timer) clearTimeout(s.timer);
    this.active.delete(sink);
  }

  stopAll(): void {
    for (const sink of [...this.active.keys()]) this.stop(sink);
  }

  /** New or changed exchanges. */
  add(exchanges: Iterable<Exchange>): void {
    if (!this.active.size) return;
    const list = [...exchanges];
    for (const [sink, s] of this.active) {
      for (const e of list) s.queue.set(e.id, e);
      if (s.queue.size) this.schedule(sink, s, SEARCH_UPDATE_MS);
    }
  }

  /** They left the list: the panel knows. */
  remove(gone: (id: string) => boolean): void {
    for (const s of this.active.values()) {
      for (const id of [...s.queue.keys()]) if (gone(id)) s.queue.delete(id);
      for (const id of [...s.ids]) if (gone(id)) s.ids.delete(id);
    }
  }

  private schedule(sink: S, s: Search, ms: number): void {
    s.timer ??= setTimeout(() => {
      s.timer = undefined;
      this.slice(sink, s);
    }, ms);
  }

  private slice(sink: S, s: Search): void {
    const end = performance.now() + SLICE_MS;
    for (const [id, e] of s.queue) {
      s.queue.delete(id);
      const hit = contains(e.requestBody, s) || contains(e.responseBody, s);
      if (hit !== s.ids.has(id)) {
        if (hit) s.ids.add(id);
        else s.ids.delete(id);
        s.changed = true;
      }
      if (performance.now() >= end) break;
    }
    if (s.queue.size) {
      this.schedule(sink, s, 0);
      return;
    }
    if (s.answered && !s.changed) return;
    s.answered = true;
    s.changed = false;
    this.deps.found(sink, s.seq, [...s.ids]);
  }
}

function contains(body: Body | undefined, s: Search): boolean {
  // binary bodies are never searched, like in the panel (webview/src/filter.ts)
  if (!body || body.encoding !== 'utf8' || !body.text) return false;
  let hit = s.known.get(body);
  if (hit === undefined) {
    hit = body.text.toLowerCase().includes(s.needle);
    s.known.set(body, hit);
  }
  return hit;
}
