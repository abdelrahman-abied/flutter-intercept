/**
 * What the two readers of Bruno collections share (CONTRACTS §24.4, §27.7): `bruno.ts` (`.bru` files) and
 * `openCollection.ts` (YAML). Both build one tree of folders and requests; this module puts it in Bruno's order, settles
 * inherited auth, resolves the variables and hands the requests to `viaPostman.ts`. Pure: no vscode, no fs, no network.
 */
import { mergeCollectionVars } from './environment';
import { addProblem, quoteFileText } from './ref';
import { COLLECTION_LIMITS } from './types';
import { expandValues, MAX_ENVIRONMENTS, parseSourceRequests, type SourceOptions, type SourceParsed, type SourceRequest } from './viaPostman';

/** What the host's folder walk must enforce (CONTRACTS §24.4); the parser checks them again. */
export const brunoLimits = {
  /** Files read from one collection folder (request files and `bruno.json` / `opencollection.yml`). */
  files: 2000,
  /** Folder depth below the folder holding the collection's root file. */
  depth: 32,
  /** Total bytes of the files read. */
  totalBytes: 20 * 1024 * 1024,
} as const;

/** `unset`: the file sets no auth and doesn't say "inherit" either, so nothing is claimed about the requests. */
export type BrunoAuth = 'none' | 'declared' | 'inherit' | 'unset';

export interface ParsedRequest {
  name: string;
  seq: number;
  req: SourceRequest;
  /** As written; undefined = no word about it: inherited. */
  auth?: BrunoAuth;
}

export interface DirNode {
  /** Folder name (the folder file's, else the directory's). */
  name: string;
  seq: number;
  auth?: BrunoAuth;
  dirs: Map<string, DirNode>;
  requests: { seq: number; file: string; parsed: ParsedRequest }[];
}

export function newDir(name: string): DirNode {
  return { name, seq: Number.POSITIVE_INFINITY, dirs: new Map(), requests: [] };
}

export function seqOf(v: string | undefined): number {
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

export const REQUEST_METHOD = /^[A-Za-z][A-Za-z0-9_-]{0,19}$/;

export interface BrunoTree {
  /** The collection's folder; its name and `auth` are the collection's. */
  top: DirNode;
  /** The collection's own variables. */
  vars: ReadonlyMap<string, string>;
  /** Environment names, in file order. */
  environments: string[];
  /** The values of one of them; undefined when there is none by that name. */
  environment(name: string): ReadonlyMap<string, string> | undefined;
}

/** One format's files, as the file loop of `bruno.ts` hands them over. `label` is the file's name for problem lines. */
export interface FolderReader {
  ext: '.bru' | '.yml';
  /** The file next to the root file with the collection's own settings (`.bru` only). */
  collectionFile?: string;
  folderFile: string;
  /** The root file: names `top`, returns the ignored folder names; `whole`: it holds everything, read no other file. */
  root(text: string, top: DirNode): { ignore: unknown; whole?: boolean };
  collection(text: string, label: string, top: DirNode): void;
  folder(text: string, label: string, dir: DirNode): void;
  environment(text: string, label: string, name: string): void;
  /** Undefined when it is not an HTTP request (counted or told by the reader). */
  request(text: string, label: string, fileName: string): ParsedRequest | undefined;
  tree(top: DirNode): BrunoTree;
}

export function emptyBruno(name: string, problems: string[], environments: string[] = []): SourceParsed {
  return { format: 'bruno', name, endpoints: [], variables: [], problems, environments };
}

export function finishBruno(tree: BrunoTree, opts: SourceOptions, problems: string[]): SourceParsed {
  // requests in Bruno's order: by seq inside each folder (folders by their folder file's seq), then by name
  const requests: SourceRequest[] = [];
  let truncated = false;
  const settle = (own: BrunoAuth | undefined, inherited: BrunoAuth | undefined): BrunoAuth | undefined => (own === 'inherit' || own === undefined ? inherited : own);
  const walk = (node: DirNode, folder: string[], inherited: BrunoAuth | undefined): void => {
    type Item = { seq: number; key: string; run: () => void };
    const items: Item[] = [];
    for (const rq of node.requests) {
      items.push({
        seq: rq.seq,
        key: rq.file,
        run: () => {
          if (requests.length > COLLECTION_LIMITS.endpoints) {
            truncated = true;
            return;
          }
          const auth = settle(rq.parsed.auth, inherited);
          requests.push({ ...rq.parsed.req, folder, ...(auth === 'none' || auth === 'declared' ? { auth } : {}) });
        },
      });
    }
    for (const [dirName, d] of node.dirs) items.push({ seq: d.seq, key: dirName, run: () => walk(d, [...folder, d.name], settle(d.auth, inherited)) });
    items.sort((a, b) => (a.seq === b.seq ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.seq < b.seq ? -1 : 1));
    for (const it of items) it.run();
  };
  walk(tree.top, [], settle(tree.top.auth, undefined));

  // variables: link → the chosen environment → the collection's own (§21.6); values may use others
  const environments = tree.environments.slice(0, MAX_ENVIRONMENTS).map((n) => n.slice(0, 100));
  let chosen: ReadonlyMap<string, string> | undefined;
  if (opts.environment !== undefined) {
    chosen = tree.environment(opts.environment);
    if (!chosen) addProblem(problems, `Environment "${quoteFileText(opts.environment)}" is not in the collection`);
  }
  const raw = new Map(tree.vars);
  for (const [k, v] of chosen ?? []) raw.set(k, v);
  const expanded = expandValues(raw, false);
  const env = new Map<string, string>();
  const coll = new Map<string, string>();
  for (const [k, v] of expanded) (chosen?.has(k) ? env : coll).set(k, v);
  const vars = mergeCollectionVars(opts.variables ?? {}, env, coll);

  const parsed = parseSourceRequests('bruno', tree.top.name, requests, vars, problems, truncated);
  return { ...parsed, environments, envValues: env };
}
