/**
 * Bruno's YAML format, OpenCollection 1.x (CONTRACTS §27.7). Pure: no vscode, no fs, no network; never throws.
 *
 * Format (the schema `opencollection-dev/opencollection` `packages/oc-schema/src/opencollection.schema.json`; what Bruno
 * reads and writes: usebruno/bruno `packages/bruno-filestore/src/formats/yml`, `packages/bruno-converters/src/opencollection`):
 * - a folder with `opencollection.yml` (`opencollection: "1.0.0"`, `info.name`, `request.auth`, `request.variables`,
 *   `extensions.bruno.ignore`), one `<request>.yml` per request, `folder.yml` in folders, `environments/<name>.yml`.
 *   Only `.yml`, as in Bruno. `bruno.ts` goes through the files, as it does for `.bru`.
 * - or everything in one file ("Export as a single file"): the same objects under `items` (folders hold `items` of their
 *   own) and `config.environments`, with `bundled: true`.
 * - a request: `info { name, type: http, seq }`, `http { method, url, params[{ name, value, type, disabled }], body, auth }`,
 *   `examples[{ name, request, response { status, headers[], body { type, data } } }]`.
 *
 * Read of it is what `bruno.ts` reads of `.bru`: never scripts, tests, docs, auth values (only the type), `secret`
 * variables, `externalSecrets`, `.env` files, request and folder variables. YAML aliases make a small file a big (or
 * endless) tree: what is visited (`walkNodes`) and the text taken (`brunoLimits.totalBytes`) are bounded.
 */
import { brunoLimits, emptyBruno, finishBruno, newDir, REQUEST_METHOD, seqOf, type BrunoAuth, type BrunoTree, type DirNode, type FolderReader, type ParsedRequest } from './brunoTree';
import { addProblem, createWalkBudget, hasOwn, isObj, quoteFileText, touchNode, type Dict, type WalkBudget } from './ref';
import { COLLECTION_LIMITS } from './types';
import { normaliseTemplate, type SourceBody, type SourceExample, type SourceOptions, type SourceParsed } from './viaPostman';
import { parseYaml } from './yaml';

const ROOT_FILE = 'opencollection.yml';
const MAX_LIST = 1000;

/** One collection being read. */
interface OcReader {
  problems: string[];
  budget: WalkBudget;
  /** Characters taken so far. */
  text: number;
  /** Requests read (reading stops one past the endpoint limit, as `finishBruno`). */
  requests: number;
  /** gRPC / WebSocket requests. */
  other: number;
  /** Items and files that are no request, and the first one's name. */
  odd: { count: number; first: string };
  /** Environments by name: `environments/<name>.yml`, `config.environments`. */
  environments: Map<string, OcEnvironment>;
}

interface OcEnvironment {
  /** Undefined: a secret (never read), which still hides an inherited value. */
  values: Map<string, string | undefined>;
  extends?: string;
}

function ocReader(problems: string[]): OcReader {
  return { problems, budget: createWalkBudget(), text: 0, requests: 0, other: 0, odd: { count: 0, first: '' }, environments: new Map() };
}

function own(o: unknown, key: string): unknown {
  return isObj(o) && hasOwn(o, key) ? Object.getOwnPropertyDescriptor(o, key)?.value : undefined;
}

/** A scalar as text; undefined for anything else, and once the collection's text budget is spent. */
function scalar(r: OcReader, v: unknown): string | undefined {
  const s = typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' ? String(v) : undefined;
  if (s === undefined) return undefined;
  if (r.text > brunoLimits.totalBytes) return undefined;
  r.text += s.length;
  if (r.text <= brunoLimits.totalBytes) return s;
  addProblem(r.problems, `Bruno collection holds more than ${brunoLimits.totalBytes / (1024 * 1024)} MB of text; the rest was not read`);
  return undefined;
}

/** The enabled objects of a list. */
function entries(r: OcReader, v: unknown): Dict[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_LIST).filter((e): e is Dict => isObj(e) && own(e, 'disabled') !== true && touchNode(r.budget, r.problems));
}

/** `[{ title, selected, … }]` variants → the selected one, else the first. */
function variant(v: unknown): unknown {
  if (!Array.isArray(v)) return v;
  const list = v.slice(0, MAX_LIST).filter(isObj);
  return list.find((e) => own(e, 'selected') === true) ?? list[0];
}

function nameOf(r: OcReader, doc: Dict, fallback: string): string {
  return scalar(r, own(own(doc, 'info'), 'name'))?.trim() || fallback;
}

/** `none` is written by leaving `auth` out, which hand-written files also do: nothing is claimed then (`unset`). */
function authOf(v: unknown): BrunoAuth {
  const type = isObj(v) ? own(v, 'type') : v;
  if (typeof type !== 'string' || type === '') return 'unset';
  return type === 'inherit' || type === 'none' ? type : 'declared';
}

/** `[{ name, value }]` → name → value; a value may be `{ type, data }` or a list of variants. First of a name wins. */
function variables(r: OcReader, v: unknown): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const e of entries(r, v)) {
    const name = scalar(r, own(e, 'name'));
    if (!name || out.has(name)) continue;
    if (own(e, 'secret') === true) {
      out.set(name, undefined);
      continue;
    }
    const raw = own(e, 'value');
    const value = Array.isArray(raw) ? own(variant(raw), 'value') : raw;
    const text = scalar(r, isObj(value) ? own(value, 'data') : value) ?? '';
    // REVIEW-16 #2: a value longer than a URL can't end up in one; it would only cost time to expand
    if (text.length <= COLLECTION_LIMITS.urlChars) out.set(name, text);
  }
  return out;
}

function known(values: ReadonlyMap<string, string | undefined>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of values) if (v !== undefined) out.set(k, v);
  return out;
}

// ------------------------------------------------------------------ requests

/** JSON text and form entries only, as in `.bru` files (§24.2 matches nothing else). */
function bodyOf(r: OcReader, v: unknown): SourceBody | undefined {
  const body = Array.isArray(v) ? own(variant(v), 'body') : v;
  const type = own(body, 'type');
  if (type === 'json') {
    const text = scalar(r, own(body, 'data'));
    return text === undefined ? undefined : { kind: 'raw', text };
  }
  if (type !== 'form-urlencoded') return undefined;
  const form: { key: string; value: string }[] = [];
  for (const e of entries(r, own(body, 'data'))) {
    const key = scalar(r, own(e, 'name'));
    if (key) form.push({ key, value: scalar(r, own(e, 'value')) ?? '' });
  }
  return { kind: 'form', entries: form };
}

function urlOf(r: OcReader, v: unknown): string {
  const url = scalar(r, v)?.trim() ?? '';
  return url.length > COLLECTION_LIMITS.urlChars ? url : normaliseTemplate(url, false);
}

const LANGUAGES = new Set(['json', 'xml', 'html', 'text']);

function readExample(r: OcReader, doc: Dict, index: number, request: string): SourceExample | undefined {
  const name = scalar(r, own(doc, 'name'))?.trim() || `Example ${index + 1}`;
  const response = own(doc, 'response');
  const body = own(response, 'body');
  const type = own(body, 'type');
  const left = (why: string): void => addProblem(r.problems, `Request "${quoteFileText(request)}" example "${quoteFileText(name)}": ${why}`);
  if (type === 'binary') {
    left('a binary body is not supported (skipped)');
    return undefined;
  }
  const status = own(response, 'status');
  const example: SourceExample = { name, status: typeof status === 'string' && /^\d{3}$/.test(status) ? Number(status) : (status ?? 200), headers: [], body: '' };
  const data = own(body, 'data');
  if (isObj(data) || Array.isArray(data)) left('its body is not text (left empty)');
  else example.body = scalar(r, data) ?? '';
  if (typeof type === 'string' && LANGUAGES.has(type)) example.language = type;
  for (const h of entries(r, own(response, 'headers'))) {
    const header = scalar(r, own(h, 'name'));
    if (header) example.headers.push({ name: header, value: scalar(r, own(h, 'value')) ?? '' });
  }
  const sent = own(doc, 'request');
  if (typeof own(sent, 'url') === 'string') example.requestUrl = urlOf(r, own(sent, 'url'));
  const sentBody = bodyOf(r, own(sent, 'body'));
  if (sentBody) example.requestBody = sentBody;
  return example;
}

/** What an item is: `info.type` (`type` in a script's file); the one-file form may leave it out. */
function itemType(doc: unknown): string | undefined {
  const type = own(own(doc, 'info'), 'type') ?? own(doc, 'type');
  if (typeof type === 'string') return type;
  if (Array.isArray(own(doc, 'items'))) return 'folder';
  // with a URL: another program's file may have an `http` key too
  return ['http', 'graphql', 'grpc', 'websocket'].find((k) => own(own(doc, k), 'url') !== undefined);
}

/** A request's file or item; `label` names it when it has no name. Undefined: not an HTTP request (counted). */
function readRequest(r: OcReader, doc: unknown, label: string, fallbackName = label): ParsedRequest | undefined {
  const type = itemType(doc);
  if (type === 'grpc' || type === 'websocket') {
    r.other++;
    return undefined;
  }
  if (type === 'script') return undefined; // the `.js` files of a `.bru` collection aren't mentioned either
  // a GraphQL request is an HTTP one without the body: `.bru` files are read the same way
  const http = type === 'http' || type === 'graphql' ? own(doc, type) : undefined;
  const method = scalar(r, own(http, 'method'))?.trim() || (type === 'graphql' ? 'POST' : 'GET');
  if (!isObj(doc) || !isObj(http) || !REQUEST_METHOD.test(method)) {
    if (r.odd.count++ === 0) r.odd.first = label;
    return undefined;
  }
  const name = nameOf(r, doc, fallbackName);
  const query: { key: string; value: string; disabled?: boolean }[] = [];
  const params = own(http, 'params');
  for (const p of Array.isArray(params) ? params.slice(0, MAX_LIST) : []) {
    if (!touchNode(r.budget, r.problems)) break;
    const key = own(p, 'type') === 'path' ? undefined : scalar(r, own(p, 'name'));
    if (key) query.push({ key, value: scalar(r, own(p, 'value')) ?? '', ...(own(p, 'disabled') === true ? { disabled: true } : {}) });
  }
  const examples: SourceExample[] = [];
  const saved = own(doc, 'examples');
  const list = Array.isArray(saved) ? saved : [];
  if (list.length > COLLECTION_LIMITS.examplesPerEndpoint) {
    addProblem(r.problems, `Request "${quoteFileText(name)}": has more than ${COLLECTION_LIMITS.examplesPerEndpoint} examples; only the first ${COLLECTION_LIMITS.examplesPerEndpoint} were kept`);
  }
  for (const [i, e] of list.slice(0, COLLECTION_LIMITS.examplesPerEndpoint).entries()) {
    const example = isObj(e) && touchNode(r.budget, r.problems) ? readExample(r, e, i, name) : undefined;
    if (example) examples.push(example);
  }
  const body = type === 'http' ? bodyOf(r, own(http, 'body')) : undefined;
  r.requests++;
  return {
    name,
    seq: seqOf(scalar(r, own(own(doc, 'info'), 'seq'))),
    auth: authOf(own(http, 'auth')),
    req: { name, method: method.toUpperCase(), url: urlOf(r, own(http, 'url')), ...(query.length > 0 ? { query } : {}), folder: [], examples, ...(body ? { body } : {}) },
  };
}

// ------------------------------------------------------------------ folders, environments, the collection

/** `folder.yml`, or a folder item: its name, place and auth. */
function readFolder(r: OcReader, doc: unknown, dir: DirNode): void {
  if (!isObj(doc)) return;
  dir.name = nameOf(r, doc, dir.name);
  dir.seq = seqOf(scalar(r, own(own(doc, 'info'), 'seq')));
  dir.auth = authOf(own(own(doc, 'request'), 'auth'));
}

function readEnvironment(r: OcReader, doc: unknown): OcEnvironment {
  const parent = own(doc, 'extends');
  return { values: variables(r, own(doc, 'variables')), ...(typeof parent === 'string' && parent.trim() ? { extends: parent.trim() } : {}) };
}

/** An environment with what it inherits (`extends`, by name): the nearest value of a name wins. */
function environmentValues(r: OcReader, name: string): Map<string, string> | undefined {
  const chain: OcEnvironment[] = [];
  let next: string | undefined = name;
  while (next !== undefined) {
    const env = r.environments.get(next);
    if (!env || chain.includes(env)) {
      if (chain.length === 0) return undefined;
      addProblem(r.problems, `Environment "${quoteFileText(name)}" extends ${env ? 'itself' : `"${quoteFileText(next)}", which is not in the collection`} (ignored)`);
      break;
    }
    chain.push(env);
    next = env.extends;
  }
  const out = new Map<string, string | undefined>();
  for (const env of chain.reverse()) for (const [k, v] of env.values) out.set(k, v);
  return known(out);
}

function readItems(r: OcReader, items: unknown, node: DirNode, depth: number): void {
  if (!Array.isArray(items)) return;
  for (const [i, it] of items.entries()) {
    // two past the limit: `finishBruno` then knows that there are more
    if (r.requests > COLLECTION_LIMITS.endpoints + 1 || !touchNode(r.budget, r.problems)) return;
    // the file's own order where `seq` doesn't say
    const key = String(i).padStart(9, '0');
    if (itemType(it) === 'folder') {
      const dir = newDir('Folder');
      readFolder(r, it, dir);
      if (depth >= brunoLimits.depth) {
        addProblem(r.problems, `Folder "${quoteFileText(dir.name)}" is deeper than ${brunoLimits.depth} levels (not read)`);
        continue;
      }
      node.dirs.set(key, dir);
      readItems(r, own(it, 'items'), dir, depth + 1);
      continue;
    }
    const parsed = readRequest(r, it, `Request ${i + 1}`);
    if (parsed) node.requests.push({ seq: parsed.seq, file: key, parsed });
  }
}

/** `opencollection.yml`, or a collection in one file: its settings, and the items and environments it holds itself. */
function readRoot(r: OcReader, doc: unknown, top: DirNode): Map<string, string> {
  const version = scalar(r, own(doc, 'opencollection'));
  if (version !== undefined && !/^1(?:\.|$)/.test(version.trim())) addProblem(r.problems, `OpenCollection version "${quoteFileText(version, 20)}" is read as 1.x`);
  if (isObj(doc)) top.name = nameOf(r, doc, top.name);
  const request = own(doc, 'request');
  top.auth = authOf(own(request, 'auth'));
  for (const env of entries(r, own(own(doc, 'config'), 'environments'))) {
    const name = scalar(r, own(env, 'name'))?.trim();
    if (name && !r.environments.has(name)) r.environments.set(name, readEnvironment(r, env));
  }
  readItems(r, own(doc, 'items'), top, 0);
  return known(variables(r, own(request, 'variables')));
}

function treeOf(r: OcReader, top: DirNode, vars: ReadonlyMap<string, string>): BrunoTree {
  if (r.other > 0) addProblem(r.problems, `${r.other} gRPC or WebSocket requests skipped (HTTP only)`);
  const { count, first } = r.odd;
  if (count > 0) addProblem(r.problems, count === 1 ? `"${quoteFileText(first)}" is not an HTTP request (skipped)` : `${count} items are not HTTP requests (skipped), "${quoteFileText(first)}" is one`);
  return { top, vars, environments: [...r.environments.keys()], environment: (name) => environmentValues(r, name) };
}

/** The files of a collection's folder, for the file loop of `bruno.ts`. */
export function ocFolder(problems: string[]): FolderReader {
  const r = ocReader(problems);
  let vars = new Map<string, string>();
  let mocks = false;
  /** Undefined (and told) when the text is not YAML. */
  const read = (text: string, label: string): { value?: unknown } | undefined => {
    const y = parseYaml(text, label);
    if (y.problem === undefined) return y;
    addProblem(problems, `${y.problem} (skipped)`);
    return undefined;
  };
  return {
    ext: '.yml',
    folderFile: 'folder.yml',
    root(text, top) {
      const doc = read(text, ROOT_FILE)?.value;
      vars = readRoot(r, doc, top);
      return { ignore: own(own(own(doc, 'extensions'), 'bruno'), 'ignore'), whole: own(doc, 'bundled') === true };
    },
    collection: () => undefined,
    folder: (text, label, dir) => readFolder(r, read(text, label)?.value, dir),
    environment: (text, label, name) => void r.environments.set(name, readEnvironment(r, read(text, label)?.value)),
    request(text, label, fileName) {
      if (label.startsWith('mocks/')) {
        if (!mocks) addProblem(problems, "The mocks folder holds the data of Bruno's own mock server (not read)");
        mocks = true;
        return undefined;
      }
      if (fileName === ROOT_FILE) return undefined; // a collection inside this one: its requests are read as a folder's
      const y = read(text, label);
      return y && readRequest(r, y.value, label, fileName.slice(0, -'.yml'.length));
    },
    tree: (top) => treeOf(r, top, vars),
  };
}

/**
 * `file`: a whole collection; `folder`: the root file of one that is a folder, which only the host can read
 * (`parseBruno`). Undefined for any other document.
 */
export function openCollectionKind(doc: unknown): 'file' | 'folder' | undefined {
  if (own(doc, 'opencollection') === undefined) return undefined;
  return own(doc, 'bundled') === true || Array.isArray(own(doc, 'items')) ? 'file' : 'folder';
}

/** §27.7: a whole collection in one parsed document ("Export as a single file"). `format: 'bruno'`. Never throws. */
export function parseOpenCollectionDoc(doc: unknown, opts: SourceOptions = {}): SourceParsed {
  const problems: string[] = [];
  try {
    const r = ocReader(problems);
    const top = newDir('Bruno');
    const vars = readRoot(r, doc, top);
    return finishBruno(treeOf(r, top, vars), opts, problems);
  } catch {
    addProblem(problems, 'Bruno collection could not be read');
    return emptyBruno('Bruno', problems);
  }
}
