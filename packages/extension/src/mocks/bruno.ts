/**
 * Bruno collections (CONTRACTS §24.4). Pure: no vscode, no fs, no network — the host walks the folder (realpath-checked,
 * no symlinks, `brunoLimits`) and passes the files it read.
 *
 * Format (usebruno/bruno `packages/bruno-lang/v2`: `src/bruToJson.js`, `src/envToJson.js`,
 * `src/example/bruToJson.js`, `src/example/response/bruToJson.js`, `src/example/jsonToBru.js`; fixtures
 * `tests/fixtures/request.bru`, `tests/examples/fixtures/bru/*.bru`):
 * - a collection is a folder with `bruno.json`; every request is one `.bru` file; a folder may have `folder.bru`
 *   (`meta { name, seq }`, `auth { mode }`); the root may have `collection.bru`; environments are
 *   `environments/<name>.bru` with `vars { … }` and `vars:secret [ … ]`.
 * - a `.bru` file is a list of top-level blocks `<name> {` … a line that is exactly `}` (or `<name> [` … `]`).
 *   Dictionary blocks hold `key: value` lines (`~key` = disabled, `"quoted key"`, `'''` multi-line values); text
 *   blocks (`body:json`, `body:text`, `body:xml`) hold text indented by two spaces.
 * - `example { name: …, request: { url, method, mode, params:query: {…}, headers: {…}, body:json: {…} },
 *   response: { headers: {…}, status: { code, text }, body: { type, content: ''' … ''' } } }`, nested blocks closed by
 *   `}` at their own indentation.
 *
 * This reader is hand-written and bounded (linear in the file, fixed nesting). It reads `meta`, the method block
 * (`get|post|put|patch|delete|options|head|connect|trace { url, body, auth }`, `http { method, url }`), `params:path`,
 * `params:query`, `headers`, `body:json|text|xml|form-urlencoded` and `example`. Scripts, tests, docs, `auth:*`
 * blocks (credentials), `vars:secret` and `.env` files are never read; of an `auth` block only `mode` is.
 *
 * Bruno's other format, YAML files next to an `opencollection.yml` (§27.7), is read by `openCollection.ts`; going
 * through the files of a folder (`parseBruno`) is the same for both.
 */
import { brunoLimits, emptyBruno, finishBruno, newDir, REQUEST_METHOD, seqOf, type FolderReader, type ParsedRequest } from './brunoTree';
import { ocFolder } from './openCollection';
import { addProblem, quoteFileText } from './ref';
import { COLLECTION_LIMITS } from './types';
import { normaliseTemplate, type SourceBody, type SourceExample, type SourceHeader, type SourceOptions, type SourceParsed } from './viaPostman';

export { brunoLimits } from './brunoTree';

export interface BrunoFile {
  /** Path as the host found it (`/` or `\` separated); the folder holding `bruno.json` / `opencollection.yml` is the root. */
  path: string;
  text: string;
}

const METHOD_BLOCKS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'connect', 'trace']);
const HEADER = /^([A-Za-z][\w:.-]*)[ \t]*([{[])[ \t]*$/;
const STRUCT_KEY = /^([A-Za-z~][\w-]*(?::[A-Za-z][\w-]*)*)[ \t]*:[ \t]?(.*)$/;
const MAX_ENTRIES = 1000;

// ------------------------------------------------------------------ the .bru reader

interface Block {
  name: string;
  /** Header line index; content is `start + 1 … end - 1`. */
  start: number;
  end: number;
}

interface Entry {
  key: string;
  enabled: boolean;
  value: string;
  indent: number;
  line: number;
  /** For `key: {` — the content lines `[start, end)`. */
  block?: [number, number];
}

function indentOf(line: string): number {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  return i;
}

/** Removes up to `n` leading spaces / tabs. */
function outdent(line: string, n: number): string {
  let i = 0;
  while (i < n && i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  return line.slice(i);
}

interface Reader {
  lines: string[];
  label: string;
  problems: string[];
}

/** Top-level blocks. An unclosed block ends the file with a problem line. */
function topBlocks(r: Reader): Block[] {
  const blocks: Block[] = [];
  const { lines } = r;
  let stray = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const m = indentOf(line) === 0 ? HEADER.exec(line) : null;
    if (!m) {
      stray = true;
      continue;
    }
    const closer = m[2] === '{' ? /^\}[ \t]*$/ : /^[ \t]*\][ \t]*$/;
    let j = i + 1;
    while (j < lines.length && !closer.test(lines[j])) j++;
    if (j >= lines.length) {
      addProblem(r.problems, `${r.label}: block "${quoteFileText(m[1], 40)}" at line ${i + 1} is not closed (rest of the file ignored)`);
      break;
    }
    blocks.push({ name: m[1], start: i, end: j });
    i = j;
  }
  if (stray) addProblem(r.problems, `${r.label}: text outside a block (ignored)`);
  return blocks;
}

/** A `'''` multi-line value starting on `line` (the key line). Returns the value and the last line used. */
function multiline(r: Reader, rest: string, keyLine: number, end: number): { value: string; last: number } {
  const after = rest.slice(3);
  const close = after.indexOf("'''");
  if (close >= 0) return { value: after.slice(0, close), last: keyLine };
  const n = indentOf(r.lines[keyLine]) + 2;
  const out: string[] = [];
  for (let j = keyLine + 1; j < end; j++) {
    if (r.lines[j].trim().startsWith("'''")) return { value: out.join('\n'), last: j };
    out.push(outdent(r.lines[j], n));
  }
  addProblem(r.problems, `${r.label}: multi-line value at line ${keyLine + 1} is not closed`);
  return { value: out.join('\n'), last: end - 1 };
}

/**
 * `key: value` lines of a dictionary block (Bruno's `pairlist`): `~` disables, `"…"` quotes a key, `@annotations`
 * are skipped, a key without `:` is ignored. Keys are kept as data (the caller stores them in Maps / arrays).
 */
function readDict(r: Reader, start: number, end: number): Entry[] {
  const out: Entry[] = [];
  for (let i = start; i < end && out.length < MAX_ENTRIES; i++) {
    const raw = r.lines[i];
    let s = raw.trimStart();
    if (s === '' || s.startsWith('@')) continue;
    let enabled = true;
    if (s.startsWith('~')) {
      enabled = false;
      s = s.slice(1);
    }
    let key: string;
    let rest: string;
    if (s.startsWith('"')) {
      let k = 1;
      let name = '';
      while (k < s.length && s[k] !== '"') {
        if (s[k] === '\\' && s[k + 1] === '"') {
          name += '"';
          k += 2;
          continue;
        }
        name += s[k];
        k++;
      }
      if (k >= s.length) continue;
      key = name;
      rest = s.slice(k + 1).trimStart();
    } else {
      const m = /^([^\s:]+)[ \t]*/.exec(s);
      if (!m) continue;
      key = m[1];
      rest = s.slice(m[0].length);
    }
    if (!rest.startsWith(':')) continue;
    let value = rest.slice(1).trim();
    if (value.startsWith("'''")) {
      const ml = multiline(r, value, i, end);
      value = ml.value;
      i = ml.last;
    } else if (value === '[') {
      while (i + 1 < end && !/^[ \t]*\][ \t]*$/.test(r.lines[i + 1])) i++;
      i++;
      continue;
    }
    out.push({ key, enabled, value, indent: indentOf(raw), line: i });
  }
  return out;
}

/**
 * Entries of a structured level (inside `example`): `key: value`, `key: '''…'''`, and `key: {` … `}` closed at the
 * key's own indentation. Compound keys (`params:query`, `body:json`) are one key. An unclosed block stops the level.
 */
function readEntries(r: Reader, start: number, end: number): Entry[] {
  const out: Entry[] = [];
  for (let i = start; i < end && out.length < MAX_ENTRIES; i++) {
    const raw = r.lines[i];
    const s = raw.trim();
    if (s === '') continue;
    const m = STRUCT_KEY.exec(s);
    if (!m) continue;
    const indent = indentOf(raw);
    const enabled = !m[1].startsWith('~');
    const key = enabled ? m[1] : m[1].slice(1);
    const value = m[2].trim();
    if (value === '{') {
      let j = i + 1;
      while (j < end && !(r.lines[j].trim() === '}' && indentOf(r.lines[j]) === indent)) j++;
      if (j >= end) {
        addProblem(r.problems, `${r.label}: "${quoteFileText(key, 40)}" at line ${i + 1} is not closed`);
        break;
      }
      out.push({ key, enabled, value: '', indent, line: i, block: [i + 1, j] });
      i = j;
    } else if (value.startsWith("'''")) {
      const ml = multiline(r, value, i, end);
      out.push({ key, enabled, value: ml.value, indent, line: i });
      i = ml.last;
    } else {
      out.push({ key, enabled, value, indent, line: i });
    }
  }
  return out;
}

/** A text block's lines, outdented by `n`, leading empty lines dropped (Bruno's `"{" nl* textblock`). */
function text(r: Reader, start: number, end: number, n: number): string {
  let s = start;
  while (s < end && r.lines[s] === '') s++;
  const out: string[] = [];
  for (let i = s; i < end; i++) out.push(outdent(r.lines[i], n));
  return out.join('\n');
}

function first(entries: Entry[], key: string): Entry | undefined {
  return entries.find((e) => e.key === key);
}

function dictValue(entries: Entry[], key: string): string | undefined {
  const e = entries.find((x) => x.key === key && x.enabled);
  return e?.value;
}

// ------------------------------------------------------------------ request files

function authMode(mode: string | undefined): 'none' | 'declared' | 'inherit' | undefined {
  if (mode === undefined || mode === '') return undefined;
  if (mode === 'inherit') return 'inherit';
  return mode === 'none' ? 'none' : 'declared';
}

function formEntries(entries: Entry[]): { key: string; value: string }[] {
  return entries.filter((e) => e.enabled && e.key !== '').map((e) => ({ key: e.key, value: e.value }));
}

function language(type: string | undefined): string | undefined {
  const t = type?.trim().toLowerCase();
  return t === 'json' || t === 'xml' || t === 'html' || t === 'text' ? t : undefined;
}

function statusOf(entries: Entry[] | undefined): unknown {
  if (!entries) return 200;
  const code = dictValue(entries, 'code')?.trim();
  const textValue = dictValue(entries, 'text')?.trim();
  if (code !== undefined && /^\d{3}$/.test(code)) return Number(code);
  // Postman imports into older Bruno versions swapped the two (bruToJson-swapped-status.bru).
  if (textValue !== undefined && /^\d{3}$/.test(textValue)) return Number(textValue);
  return code ?? 200;
}

function readExample(r: Reader, block: Block, index: number): SourceExample {
  const top = readEntries(r, block.start + 1, block.end);
  const name = first(top, 'name')?.value.trim() || `Example ${index + 1}`;
  const example: SourceExample = { name, status: 200, headers: [], body: '' };

  const request = first(top, 'request');
  if (request?.block) {
    const req = readEntries(r, request.block[0], request.block[1]);
    const url = first(req, 'url')?.value;
    if (url !== undefined && url.length <= COLLECTION_LIMITS.urlChars) example.requestUrl = normaliseTemplate(url, false);
    const mode = first(req, 'mode')?.value.trim();
    const json = first(req, 'body:json');
    const form = first(req, 'body:form-urlencoded');
    if (json?.block && (mode === undefined || mode === 'json')) {
      example.requestBody = { kind: 'raw', text: text(r, json.block[0], json.block[1], json.indent + 2) };
    } else if (form?.block && (mode === undefined || mode === 'formUrlEncoded')) {
      example.requestBody = { kind: 'form', entries: formEntries(readDict(r, form.block[0], form.block[1])) };
    }
  }

  const response = first(top, 'response');
  if (response?.block) {
    const res = readEntries(r, response.block[0], response.block[1]);
    const status = first(res, 'status');
    example.status = statusOf(status?.block ? readDict(r, status.block[0], status.block[1]) : undefined);
    const headers = first(res, 'headers');
    if (headers?.block) {
      example.headers = readDict(r, headers.block[0], headers.block[1])
        .filter((e) => e.enabled)
        .map((e): SourceHeader => ({ name: e.key, value: e.value }));
    }
    const body = first(res, 'body');
    if (body?.block) {
      const fields = readEntries(r, body.block[0], body.block[1]);
      example.body = first(fields, 'content')?.value ?? '';
      const lang = language(first(fields, 'type')?.value);
      if (lang) example.language = lang;
    }
  }
  return example;
}

/** Undefined when it can't be used; `other` counts the gRPC / WebSocket ones. */
function readRequest(r: Reader, fileName: string, problems: string[], other: { count: number }): ParsedRequest | undefined {
  const blocks = topBlocks(r);
  const byName = (n: string): Block | undefined => blocks.find((b) => b.name === n);
  const meta = byName('meta');
  const metaDict = meta ? readDict(r, meta.start + 1, meta.end) : [];
  const name = dictValue(metaDict, 'name')?.trim() || fileName.replace(/\.bru$/i, '');
  const seq = seqOf(dictValue(metaDict, 'seq'));

  const methodBlock = blocks.find((b) => METHOD_BLOCKS.has(b.name) || b.name === 'http');
  if (!methodBlock) {
    if (byName('grpc') || byName('ws')) other.count++;
    else addProblem(problems, `${r.label}: no HTTP method block (skipped)`);
    return undefined;
  }
  const http = readDict(r, methodBlock.start + 1, methodBlock.end);
  const rawMethod = methodBlock.name === 'http' ? (dictValue(http, 'method')?.trim() ?? '') : methodBlock.name;
  if (!REQUEST_METHOD.test(rawMethod)) {
    addProblem(problems, `${r.label}: invalid method (skipped)`);
    return undefined;
  }
  const method = rawMethod.toUpperCase();
  const rawUrl = dictValue(http, 'url')?.trim() ?? '';
  const url = rawUrl.length > COLLECTION_LIMITS.urlChars ? rawUrl : normaliseTemplate(rawUrl, false);

  const queryBlock = byName('params:query') ?? byName('query');
  const query = queryBlock
    ? readDict(r, queryBlock.start + 1, queryBlock.end).map((e) => ({ key: e.key, value: e.value, ...(e.enabled ? {} : { disabled: true }) }))
    : [];

  const bodyMode = dictValue(http, 'body')?.trim();
  let body: SourceBody | undefined;
  const json = byName('body:json');
  const form = byName('body:form-urlencoded');
  if (json && (bodyMode === undefined || bodyMode === 'json')) {
    body = { kind: 'raw', text: text(r, json.start + 1, json.end, 2) };
  } else if (form && (bodyMode === undefined || bodyMode === 'formUrlEncoded')) {
    body = { kind: 'form', entries: formEntries(readDict(r, form.start + 1, form.end)) };
  }

  const examples: SourceExample[] = [];
  const exampleBlocks = blocks.filter((b) => b.name === 'example');
  if (exampleBlocks.length > COLLECTION_LIMITS.examplesPerEndpoint) {
    addProblem(
      problems,
      `Request "${quoteFileText(name)}": has more than ${COLLECTION_LIMITS.examplesPerEndpoint} examples; only the first ${COLLECTION_LIMITS.examplesPerEndpoint} were kept`,
    );
  }
  for (const [i, b] of exampleBlocks.slice(0, COLLECTION_LIMITS.examplesPerEndpoint).entries()) {
    examples.push(readExample(r, b, i));
  }

  return {
    name,
    seq,
    // `inherit` (or no auth line) is settled later: folder.bru, then collection.bru
    auth: authMode(dictValue(http, 'auth')?.trim()),
    req: {
      name,
      method,
      url,
      ...(query.length > 0 ? { query } : {}),
      folder: [],
      examples,
      ...(body ? { body } : {}),
    },
  };
}

/** `folder.bru` / `collection.bru`: `meta { name, seq }`, `auth { mode }`, `vars:pre-request` (collection.bru only). */
function readFolderFile(r: Reader): { name?: string; seq: number; auth?: 'none' | 'declared' | 'inherit'; vars: Entry[] } {
  const blocks = topBlocks(r);
  const meta = blocks.find((b) => b.name === 'meta');
  const metaDict = meta ? readDict(r, meta.start + 1, meta.end) : [];
  const auth = blocks.find((b) => b.name === 'auth');
  const vars = blocks.find((b) => b.name === 'vars:pre-request');
  return {
    name: dictValue(metaDict, 'name')?.trim() || undefined,
    seq: seqOf(dictValue(metaDict, 'seq')),
    auth: auth ? authMode(dictValue(readDict(r, auth.start + 1, auth.end), 'mode')?.trim()) : undefined,
    vars: vars ? readDict(r, vars.start + 1, vars.end) : [],
  };
}

/** `environments/<name>.bru`: `vars { … }` only (never `vars:secret`). */
function readEnvFile(r: Reader): Map<string, string> {
  const values = new Map<string, string>();
  for (const b of topBlocks(r)) {
    if (b.name !== 'vars') continue;
    for (const e of readDict(r, b.start + 1, b.end)) {
      // REVIEW-16 #2: a value longer than a URL can't end up in one; it would only cost time to expand
      if (e.enabled && e.key && !values.has(e.key) && e.value.length <= COLLECTION_LIMITS.urlChars) values.set(e.key, e.value);
    }
  }
  return values;
}

// ------------------------------------------------------------------ the collection

function reader(text: string, label: string, problems: string[]): Reader {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return { lines: src.split(/\r?\n/), label, problems };
}

/** The files of a `.bru` collection. */
function bruFolder(problems: string[]): FolderReader {
  const environments = new Map<string, Map<string, string>>();
  const vars = new Map<string, string>();
  const other = { count: 0 };
  return {
    ext: '.bru',
    collectionFile: 'collection.bru',
    folderFile: 'folder.bru',
    root(text, top) {
      try {
        const cfg: unknown = JSON.parse(text);
        if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
          const n = Object.getOwnPropertyDescriptor(cfg, 'name')?.value;
          if (typeof n === 'string' && n.trim() !== '') top.name = n.trim();
          return { ignore: Object.getOwnPropertyDescriptor(cfg, 'ignore')?.value };
        }
      } catch {
        addProblem(problems, 'bruno.json is not valid JSON (folder name used)');
      }
      return { ignore: undefined };
    },
    collection(text, label, top) {
      const c = readFolderFile(reader(text, label, problems));
      top.auth = c.auth;
      for (const e of c.vars) if (e.enabled && e.key && !vars.has(e.key) && e.value.length <= COLLECTION_LIMITS.urlChars) vars.set(e.key, e.value);
    },
    folder(text, label, dir) {
      const f = readFolderFile(reader(text, label, problems));
      if (f.name) dir.name = f.name;
      dir.seq = f.seq;
      dir.auth = f.auth;
    },
    environment: (text, label, name) => void environments.set(name, readEnvFile(reader(text, label, problems))),
    request: (text, label, fileName) => readRequest(reader(text, label, problems), fileName, problems, other),
    tree(top) {
      if (other.count > 0) addProblem(problems, `${other.count} gRPC or WebSocket requests skipped (HTTP only)`);
      return { top, vars, environments: [...environments.keys()], environment: (name) => environments.get(name) };
    },
  };
}

/**
 * CONTRACTS §24.4, §27.7: a Bruno collection from the files the host read. The folder holding `bruno.json` or
 * `opencollection.yml` (the shallowest one; the second when both are there, as in Bruno) is the root and says which files
 * are read, `.bru` or `.yml`; files outside it, in ignored or hidden folders, and every other kind are not read.
 * `format: 'bruno'`. Never throws.
 */
export function parseBruno(files: readonly BrunoFile[], opts: SourceOptions = {}): SourceParsed {
  const problems: string[] = [];
  try {
    return parse(files, opts, problems);
  } catch {
    addProblem(problems, 'Bruno collection could not be read');
    return emptyBruno('Bruno', problems);
  }
}

const ROOT_FILE = /(^|\/)(?:bruno\.json|opencollection\.yml)$/;

function parse(files: readonly BrunoFile[], opts: SourceOptions, problems: string[]): SourceParsed {
  if (!Array.isArray(files)) {
    addProblem(problems, 'Bruno collection: no files');
    return emptyBruno('Bruno', problems);
  }
  let list = files.filter((f): f is BrunoFile => !!f && typeof f.path === 'string' && typeof f.text === 'string');
  if (list.length > brunoLimits.files) {
    addProblem(problems, `Bruno collection has more than ${brunoLimits.files} files; the rest were not read`);
    list = list.slice(0, brunoLimits.files);
  }
  const norm = list.map((f) => ({ path: f.path.replace(/\\/g, '/').replace(/^(\.\/)+/, ''), text: f.text }));

  let rootFile: { path: string; text: string } | undefined;
  const depthOf = (p: string): number => p.split('/').length;
  for (const f of norm) {
    if (!ROOT_FILE.test(f.path)) continue;
    const by = rootFile ? depthOf(f.path) - depthOf(rootFile.path) : -1;
    if (by < 0 || (by === 0 && f.path.endsWith('.yml') && !rootFile!.path.endsWith('.yml'))) rootFile = f;
  }
  if (!rootFile) {
    addProblem(problems, 'Bruno collection: no bruno.json or opencollection.yml');
    return emptyBruno('Bruno', problems);
  }
  const root = rootFile.path.replace(ROOT_FILE, '$1');
  const from = rootFile.path.endsWith('.yml') ? ocFolder(problems) : bruFolder(problems);
  const top = newDir(root.replace(/\/$/, '').split('/').pop() || 'Bruno');
  const settings = from.root(rootFile.text, top);
  const ignore = new Set<string>(['node_modules', '.git']);
  if (Array.isArray(settings.ignore)) for (const s of settings.ignore.slice(0, 100)) if (typeof s === 'string' && s) ignore.add(s.replace(/\/+$/, ''));

  let total = 0;
  let deepWarned = false;
  for (const f of settings.whole ? [] : norm) {
    if (!f.path.startsWith(root) || f === rootFile) continue;
    const rel = f.path.slice(root.length);
    if (!rel.toLowerCase().endsWith(from.ext)) continue; // .env, scripts, anything else: never read
    const segs = rel.split('/');
    if (segs.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.') || ignore.has(s))) continue;
    if (segs.length - 1 > brunoLimits.depth) {
      if (!deepWarned) addProblem(problems, `Bruno folders deeper than ${brunoLimits.depth} levels were not read`);
      deepWarned = true;
      continue;
    }
    total += f.text.length;
    if (total > brunoLimits.totalBytes) {
      addProblem(problems, `Bruno collection is larger than ${brunoLimits.totalBytes / (1024 * 1024)} MB; the rest was not read`);
      break;
    }
    const label = quoteFileText(rel);
    const fileName = segs[segs.length - 1];

    if (segs.length === 2 && segs[0] === 'environments') {
      from.environment(f.text, label, fileName.slice(0, -from.ext.length));
      continue;
    }
    if (segs.length === 1 && fileName === from.collectionFile) {
      from.collection(f.text, label, top);
      continue;
    }
    // the folder node of this file
    let node = top;
    for (const s of segs.slice(0, -1)) {
      let next = node.dirs.get(s);
      if (!next) {
        next = newDir(s);
        node.dirs.set(s, next);
      }
      node = next;
    }
    if (fileName === from.folderFile) {
      if (node !== top) from.folder(f.text, label, node); // Bruno reads none next to the root file
      continue;
    }
    const parsed = from.request(f.text, label, fileName);
    if (parsed) node.requests.push({ seq: parsed.seq, file: fileName, parsed });
  }
  return finishBruno(from.tree(top), opts, problems);
}
