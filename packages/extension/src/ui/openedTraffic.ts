/**
 * CONTRACTS §26.7: opened files in the panel, for both hosts. Reads the file the user picked, keeps the opened ones
 * (src/opened/store.ts), and sends them in parts: `openedTraffic` holds ≤ 500 requests, with `more` on all but the last.
 * No vscode.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Exchange } from '@flutter-intercept/proxy';
import { createOpenedStore, MAX_FILE_BYTES, OpenFileError, type OpenedFile, type OpenedTraffic } from '../opened';
import type { HostMsg } from './protocol';
import { uiExchange, uiFrameCost } from './views';

/** CONTRACTS §26.13 */
export const OPENED_PART_REQUESTS = 500;
/** WebSocket messages can make 500 requests very large; a part ends here too. */
export const OPENED_PART_CHARS = 4 * 1024 * 1024;
/** The panel has to keep up: a link that falls 64 MB behind is cut (sidecar/src/uiServer.ts). */
const CHARS_PER_MS = 50_000;
const MAX_PAUSE_MS = 200;

/** The text of a file the user picked. Its size is checked first: it is read into memory. */
export async function readTrafficFile(file: string): Promise<string> {
  const name = path.basename(file);
  const no = (why: string) => new OpenFileError(`"${name}" can't be opened: ${why}`);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file); // before open(): opening a pipe would wait for its other end
  } catch {
    throw no('it was not found.');
  }
  if (!stat.isFile()) throw no('it is not a file.');
  if (stat.size > MAX_FILE_BYTES) throw no('it is larger than 100 MB.');
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, 'r');
    const bytes = Buffer.allocUnsafe(stat.size);
    let at = 0;
    while (at < bytes.length) {
      const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
      if (!bytesRead) break;
      at += bytesRead;
    }
    return bytes.toString('utf8', 0, at);
  } catch (e) {
    throw no(`it could not be read (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** What a request adds to a message, roughly; its bodies are at most 2 KB there. */
function sizeOf(e: Exchange): number {
  let n = 500 + e.url.length + (e.requestBody?.text.length ?? 0) + (e.responseBody?.text.length ?? 0);
  for (const h of [e.requestHeaders, e.responseHeaders]) for (const k in h) n += k.length + String(h[k]).length + 6;
  for (const f of e.frames ?? []) n += uiFrameCost(f);
  return n;
}

export interface OpenedTrafficDeps<S> {
  sinks(): Iterable<S>;
  send(sink: S, msg: HostMsg): void;
}

interface Outbox {
  files: { id: string; from: number }[];
  timer?: ReturnType<typeof setTimeout>;
}

export class OpenedTrafficView<S> {
  private readonly store = createOpenedStore();
  private readonly outboxes = new Map<S, Outbox>();

  constructor(private readonly deps: OpenedTrafficDeps<S>) {}

  /** Opens what `make` returns under the id it gets, and sends it to every panel. Resolves the ids that were closed for it. */
  open(make: (id: string) => OpenedTraffic): { opened: OpenedTraffic; closed: string[] } {
    const opened = make(this.store.nextId());
    const closed = this.store.add(opened);
    for (const id of closed) this.tellClosed(id);
    for (const sink of this.deps.sinks()) this.enqueue(sink, [opened.id]);
    return { opened, closed };
  }

  /** Also answered when there is no such file (any more): the panel must not keep one the host doesn't have. */
  close(id: string): void {
    this.store.close(id);
    this.tellClosed(id);
  }

  files(): OpenedFile[] {
    return this.store.list();
  }

  exchange(id: string): Exchange | undefined {
    return this.store.get(id);
  }

  /** All requests of the file `id` belongs to: what stands beside it when live traffic must not. */
  fileOf(id: string): readonly Exchange[] {
    const file = this.files().find((f) => id.startsWith(`open-${f.id}-`));
    return (file && this.store.traffic(file.id)?.exchanges) ?? [];
  }

  *exchanges(): Iterable<Exchange> {
    for (const f of this.store.list()) yield* this.store.traffic(f.id)?.exchanges ?? [];
  }

  /** A panel says `ready`: all files again, from their first part. */
  sendAll(sink: S): void {
    this.drop(sink);
    this.enqueue(sink, this.files().map((f) => f.id));
  }

  /** The panel is gone. */
  drop(sink: S): void {
    const box = this.outboxes.get(sink);
    if (box?.timer) clearTimeout(box.timer);
    this.outboxes.delete(sink);
  }

  dispose(): void {
    for (const sink of [...this.outboxes.keys()]) this.drop(sink);
    this.store.clear();
  }

  private tellClosed(id: string): void {
    for (const box of this.outboxes.values()) box.files = box.files.filter((f) => f.id !== id);
    for (const sink of this.deps.sinks()) this.deps.send(sink, { type: 'trafficFileClosed', id });
  }

  private enqueue(sink: S, ids: string[]): void {
    if (!ids.length) return;
    let box = this.outboxes.get(sink);
    if (!box) this.outboxes.set(sink, (box = { files: [] }));
    box.files.push(...ids.map((id) => ({ id, from: 0 })));
    if (!box.timer) this.pump(sink, box);
  }

  /** Sends until about one full part is out, then lets the panel (and the proxy on this thread) go on for a moment. */
  private pump(sink: S, box: Outbox): void {
    let requests = 0;
    let chars = 0;
    while (box.files.length && requests < OPENED_PART_REQUESTS && chars < OPENED_PART_CHARS) {
      const job = box.files[0];
      const all = this.store.traffic(job.id);
      const file = this.files().find((f) => f.id === job.id);
      if (!all || !file) {
        box.files.shift();
        continue;
      }
      const exchanges: Exchange[] = [];
      let size = 0;
      while (job.from < all.exchanges.length && exchanges.length < OPENED_PART_REQUESTS && size < OPENED_PART_CHARS) {
        const e = uiExchange(all.exchanges[job.from++]);
        exchanges.push(e);
        size += sizeOf(e);
      }
      const more = job.from < all.exchanges.length;
      if (!more) box.files.shift();
      requests += exchanges.length;
      chars += size;
      this.deps.send(sink, { type: 'openedTraffic', file, exchanges, ...(more ? { more: true as const } : {}) });
    }
    if (!box.files.length) {
      this.outboxes.delete(sink);
      return;
    }
    box.timer = setTimeout(() => {
      box.timer = undefined;
      this.pump(sink, box);
    }, Math.min(MAX_PAUSE_MS, 1 + Math.ceil(chars / CHARS_PER_MS)));
  }
}
