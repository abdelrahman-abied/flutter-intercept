/**
 * JSON Patch (RFC 6902) on one remembered record (CONTRACTS §27.7). Pure: no vscode, no fs, no network; never throws.
 *
 * The whole document is checked before anything is applied (a wrong one is `400` whatever the record holds), then the
 * operations run on a copy: the first that can't be done (`409`) leaves the record as it was.
 *
 * Decisions where §27.7 leaves room:
 * - A field whose name is secret (`secrets.ts`) is never kept by the store (REVIEW-16 #4), so an operation that would
 *   put a value there is passed over, as a merge `PATCH` drops the field; so is one that reads or removes a secret
 *   field that isn't there (it was never kept). A value isn't copied or moved out of one into another name.
 * - What one patch copies is bounded (`copyBytes`): `copy` of the record into itself doubles it every time.
 */
import { cleanJson, copyKey, hasOwnKey, isRecord, nullObject, shiftNumberTexts, stringifyJson, utf8Length, type JsonRecord } from './resources';
import { isSecretField } from './secrets';
import { STORE_LIMITS } from './types';

export const JSON_PATCH_TYPE = 'application/json-patch+json';

export const PATCH_LIMITS = {
  operations: 100,
  /** Reference tokens in one JSON Pointer. */
  pointerDepth: 32,
  /** JSON text one patch may copy inside the record, all `copy` operations together. */
  copyBytes: STORE_LIMITS.recordBytes,
} as const;

/** `status` 400: a wrong document; 409: it doesn't fit this record; 507: too much copied. `reason` holds no value. */
export type PatchFailure = { ok: false; status: 400 | 409 | 507; reason: string; operation?: number };
export type PatchResult = { ok: true; record: JsonRecord } | PatchFailure;

type Op = 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test';
interface Operation {
  op: Op;
  path: string[];
  from: string[];
  /** The operation as sent (cleaned): its `value` keeps the text of its numbers there. */
  src: JsonRecord;
}

const OPS: ReadonlySet<string> = new Set<Op>(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const REFUSED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
/** RFC 6901 §4: no leading zeros. */
const INDEX = /^(?:0|[1-9]\d{0,8})$/;
/** Deeper than any record (32) and any patch of one; only there to end the walk. */
const COPY_DEPTH = 64;

// ------------------------------------------------------------------ the document

/** The reference tokens of a JSON Pointer, or why it can't be used. */
function readPointer(v: unknown, member: string): string[] | string {
  if (typeof v !== 'string') return `"${member}" must be a JSON Pointer`;
  if (v === '') return [];
  if (!v.startsWith('/') || /~(?![01])/.test(v)) return `"${member}" isn't a valid JSON Pointer`;
  const raw = v.split('/', PATCH_LIMITS.pointerDepth + 2).slice(1);
  if (raw.length > PATCH_LIMITS.pointerDepth) return `"${member}" is deeper than ${PATCH_LIMITS.pointerDepth} levels`;
  // `~1` first, then `~0`: `~01` is the key `~1`
  const tokens = raw.map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
  return tokens.some((t) => REFUSED_KEYS.has(t)) ? `"${member}" names a key that isn't allowed` : tokens;
}

/** `value` without its secret-named fields, at any depth (in place: the numbers keep their text). */
function dropSecretFields(v: unknown): void {
  if (v === null || typeof v !== 'object') return;
  for (const k of Object.keys(v)) {
    const child = (v as JsonRecord)[k];
    if (!Array.isArray(v) && isSecretField(k, child)) delete (v as JsonRecord)[k];
    else dropSecretFields(child);
  }
}

function readOperations(doc: unknown): { ops: Operation[] } | PatchFailure {
  const wrong = (reason: string, operation?: number): PatchFailure => ({ ok: false, status: 400, reason, ...(operation ? { operation } : {}) });
  if (!Array.isArray(doc)) return wrong('a JSON Patch is a list of operations');
  if (doc.length > PATCH_LIMITS.operations) return wrong(`more than ${PATCH_LIMITS.operations} operations`);
  // null-prototype copies without `__proto__`; the list and the operation are two levels above a value
  const clean = cleanJson(doc, STORE_LIMITS.recordDepth + 2);
  if (!clean.ok) return wrong(clean.reason);
  const ops: Operation[] = [];
  for (const [i, src] of (clean.value as unknown[]).entries()) {
    const n = i + 1;
    if (!isRecord(src)) return wrong('it must be an object', n);
    if (typeof src.op !== 'string' || !OPS.has(src.op)) return wrong('"op" must be add, remove, replace, move, copy or test', n);
    const op = src.op as Op;
    const path = readPointer(src.path, 'path');
    if (typeof path === 'string') return wrong(path, n);
    let from: string[] = [];
    if (op === 'move' || op === 'copy') {
      const f = readPointer(src.from, 'from');
      if (typeof f === 'string') return wrong(f, n);
      from = f;
      if (op === 'move' && path.length > from.length && from.every((t, k) => t === path[k])) return wrong('a value can\'t be moved into itself', n);
    } else if (op !== 'remove') {
      if (!hasOwnKey(src, 'value')) return wrong('"value" is missing', n);
      dropSecretFields(src.value);
    }
    ops.push({ op, path, from, src });
  }
  return { ops };
}

// ------------------------------------------------------------------ places in the record

/** Where a pointer leads: `key` in `holder` (an object, or an array with an index or `-`). */
interface Place {
  holder: JsonRecord | unknown[];
  key: string;
}

function has({ holder, key }: Place): boolean {
  return Array.isArray(holder) ? INDEX.test(key) && Number(key) < holder.length : hasOwnKey(holder, key);
}

function at({ holder, key }: Place): unknown {
  return (holder as JsonRecord)[key];
}

/** The place `path` names below `box.doc`; undefined when something on the way there is missing. */
function find(box: JsonRecord, path: readonly string[]): Place | undefined {
  let place: Place = { holder: box, key: 'doc' };
  for (const key of path) {
    const holder = has(place) ? at(place) : undefined;
    if (holder === null || typeof holder !== 'object') return undefined;
    place = { holder: holder as JsonRecord, key };
  }
  return place;
}

/** RFC 6902 §4.1: into an array at the index (`-`: at the end), else set. False when the index is past the end. */
function put({ holder, key }: Place, src: JsonRecord): boolean {
  if (!Array.isArray(holder)) {
    copyKey(holder, key, src, 'value');
    return true;
  }
  const i = key === '-' ? holder.length : INDEX.test(key) ? Number(key) : -1;
  if (i < 0 || i > holder.length) return false;
  holder.splice(i, 0, undefined);
  shiftNumberTexts(holder, i, 1);
  copyKey(holder as unknown as JsonRecord, String(i), src, 'value');
  return true;
}

function take({ holder, key }: Place): void {
  if (Array.isArray(holder)) {
    holder.splice(Number(key), 1);
    shiftNumberTexts(holder, Number(key), -1);
  } else {
    delete holder[key];
  }
}

/** RFC 6902 §4.6: numbers numerically, objects whatever the order of their keys. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => hasOwnKey(b, k) && sameJson((a as JsonRecord)[k], (b as JsonRecord)[k]));
}

// ------------------------------------------------------------------ applying

/**
 * `doc` (a parsed `application/json-patch+json` body) applied to a copy of `record`, all of it or nothing. `unkept`:
 * fields of the record that are never kept (`writeOnly`), passed over like secret ones.
 */
export function applyJsonPatch(record: JsonRecord, doc: unknown, unkept: readonly string[] = []): PatchResult {
  const read = readOperations(doc);
  if ('ok' in read) return read;
  const copy = cleanJson(record, COPY_DEPTH);
  if (!copy.ok) return { ok: false, status: 409, reason: copy.reason };
  const box = nullObject();
  box.doc = copy.value;
  let copied = 0;
  /** A secret name anywhere on the way to a value (`/auth/token/value`), or its own (`isSecretField`), or an unkept field. */
  const skipped = (path: readonly string[], value: unknown): boolean =>
    (path.length > 0 && unkept.includes(path[0])) || path.some((t, i) => isSecretField(t, i === path.length - 1 ? value : null));
  for (const [i, { op, path, from, src }] of read.ops.entries()) {
    const fail = (status: 400 | 409 | 507, reason: string): PatchFailure => ({ ok: false, status, reason, operation: i + 1 });
    const place = find(box, path);
    if (op === 'add' || op === 'replace') {
      if (skipped(path, src.value)) continue;
      if (!place || (op === 'replace' && !has(place))) return fail(409, "the path doesn't exist");
      if (op === 'replace') copyKey(place.holder as JsonRecord, place.key, src, 'value');
      else if (!put(place, src)) return fail(409, 'the index is past the end of the list');
      continue;
    }
    if (op === 'remove' || op === 'test') {
      if (!place || !has(place)) {
        if (skipped(path, '')) continue;
        return fail(409, "the path doesn't exist");
      }
      if (op === 'test') {
        if (!sameJson(at(place), src.value)) return fail(409, 'the test failed');
      } else if (path.length === 0) {
        return fail(400, 'a record must stay a JSON object');
      } else {
        take(place);
      }
      continue;
    }
    const source = find(box, from);
    if (!source || !has(source)) {
      if (skipped(from, '')) continue;
      return fail(409, 'the "from" path doesn\'t exist');
    }
    const value = at(source);
    if (skipped(from, value) || skipped(path, value)) continue;
    const held = nullObject();
    copyKey(held, 'value', source.holder, source.key);
    if (op === 'move') {
      if (from.length === path.length && from.every((t, k) => t === path[k])) continue;
      take(source);
    } else {
      copied += utf8Length(stringifyJson(value));
      if (copied > PATCH_LIMITS.copyBytes) return fail(507, `a patch copies at most ${Math.round(PATCH_LIMITS.copyBytes / 1048576)} MB`);
      const c = cleanJson(value, COPY_DEPTH);
      if (!c.ok) return fail(400, c.reason);
      if (value !== null && typeof value === 'object') held.value = c.value;
    }
    // found again: taking the source out may have moved the target's place in a list
    const target = find(box, path);
    if (!target) return fail(409, "the path doesn't exist");
    if (!put(target, held)) return fail(409, 'the index is past the end of the list');
  }
  if (!isRecord(box.doc)) return { ok: false, status: 400, reason: 'a record must stay a JSON object' };
  const done = cleanJson(box.doc);
  if (!done.ok) return { ok: false, status: 400, reason: done.reason };
  return { ok: true, record: done.value as JsonRecord };
}
