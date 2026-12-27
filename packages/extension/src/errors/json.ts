/**
 * CONTRACTS §26.3: looks for one key in a JSON text without building anything. Pure.
 *
 * `JSON.parse` won't do: it reads the whole body (up to 1 MB × 200 candidates) and loses what an error is about, `12` (a Dart int) and
 * `12.0` (a double). This walk is one pass without recursion, stops after so many values, and only ever compares text: a key
 * named `__proto__` or a nesting of thousands is like any other.
 */
import type { JsonType } from './message';

/** Work one error may cause in bodies. `chars` counts what is read, `values` keys and values. */
export interface Budget {
  chars: number;
  values: number;
}

export const MAX_VALUES = 20_000;

interface Visitor {
  open(array: boolean): void;
  close(): void;
  key(start: number, end: number): void;
  /** Scalars; `start` / `end` of the text between the quotes for strings. */
  value(type: JsonType, start: number, end: number): void;
}

export type WalkEnd = 'complete' | 'limit' | 'cut' | 'invalid';

/** One pass over `text`. `cut`: the text ended in the middle of the document. */
export function walkJson(text: string, visit: Visitor, budget: Budget): WalkEnd {
  const stack: boolean[] = []; // true = array
  let i = 0;
  let values = Math.min(MAX_VALUES, budget.values);
  const allowed = values;
  const maxChars = budget.chars;
  let wantKey = false;
  let result: WalkEnd | undefined;
  let afterValue = false;

  while (!result) {
    if (i >= maxChars) {
      result = 'limit';
      break;
    }
    const c = text.charCodeAt(i); // NaN at the end
    if (c === 32 || c === 10 || c === 13 || c === 9) {
      i++;
      continue;
    }
    if (i >= text.length) {
      result = afterValue && !stack.length ? 'complete' : 'cut';
      break;
    }
    if (afterValue) {
      if (!stack.length) {
        result = 'invalid'; // more text after the document
      } else if (c === 44) {
        wantKey = !stack[stack.length - 1];
        afterValue = false;
        i++;
      } else if (c === (stack[stack.length - 1] ? 93 : 125)) {
        stack.pop();
        visit.close();
        i++;
      } else {
        result = 'invalid';
      }
      continue;
    }
    if (c === 34) {
      const end = stringEnd(text, i + 1);
      if (end < 0) {
        result = 'cut';
      } else if (wantKey) {
        let j = end + 1;
        for (let w = text.charCodeAt(j); w === 32 || w === 10 || w === 13 || w === 9; ) w = text.charCodeAt(++j);
        if (text.charCodeAt(j) !== 58) {
          result = j >= text.length ? 'cut' : 'invalid';
        } else {
          visit.key(i + 1, end);
          wantKey = false;
          i = j + 1;
        }
      } else {
        visit.value('String', i + 1, end);
        afterValue = true;
        i = end + 1;
        if (--values <= 0) result = 'limit';
      }
      continue;
    }
    // `}` / `]` right after the opening bracket; after a comma it is the trailing comma that jsonDecode refuses
    if ((c === 125 && wantKey) || (c === 93 && stack.length && stack[stack.length - 1])) {
      const before = lastChar(text, i);
      if (before !== (c === 125 ? 123 : 91)) {
        result = 'invalid';
      } else {
        stack.pop();
        visit.close();
        wantKey = false;
        afterValue = true;
        i++;
      }
      continue;
    }
    if (wantKey) {
      result = 'invalid';
      continue;
    }
    if (c === 123 || c === 91) {
      stack.push(c === 91);
      visit.open(c === 91);
      wantKey = c === 123;
      i++;
      if (--values <= 0) result = 'limit';
      continue;
    }
    const start = i;
    if (c === 45 || (c >= 48 && c <= 57)) {
      let double = false;
      for (i++; i < text.length; i++) {
        const d = text.charCodeAt(i);
        if (d === 46 || d === 101 || d === 69) double = true;
        else if (!((d >= 48 && d <= 57) || d === 43 || d === 45)) break;
      }
      visit.value(double || tooBig(text, start, i) ? 'double' : 'int', start, i);
    } else if (text.startsWith('null', i)) {
      visit.value('Null', start, (i += 4));
    } else if (text.startsWith('true', i)) {
      visit.value('bool', start, (i += 4));
    } else if (text.startsWith('false', i)) {
      visit.value('bool', start, (i += 5));
    } else {
      result = text.length - i < 5 && ['null', 'true', 'false'].some((w) => w.startsWith(text.slice(i))) ? 'cut' : 'invalid';
      continue;
    }
    afterValue = true;
    if (--values <= 0) result = 'limit';
  }
  budget.chars -= i;
  budget.values -= allowed - values;
  return result;
}

/** Index of the closing quote of a string whose text starts at `from`, or -1. */
function stringEnd(text: string, from: number): number {
  const q = text.indexOf('"', from);
  if (q <= from || text.charCodeAt(q - 1) !== 92) return q;
  // There are escapes: read them one by one from the start (once per string).
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) return i;
    if (c === 92) i++;
  }
  return -1;
}

/** The last character before `i` that is not white space. */
function lastChar(text: string, i: number): number {
  let j = i - 1;
  while (j >= 0 && text.charCodeAt(j) <= 32) j--;
  return text.charCodeAt(j);
}

/** An integer beyond 64 bits is a double in Dart. */
function tooBig(text: string, start: number, end: number): boolean {
  const neg = text.charCodeAt(start) === 45;
  const digits = end - start - (neg ? 1 : 0);
  if (digits < 19) return false;
  return digits > 19 || text.slice(end - 19, end) > (neg ? '9223372036854775808' : '9223372036854775807');
}

/** The type of the whole document by its first character; text that isn't JSON is what an app gets as a String. */
export function rootType(text: string): JsonType | undefined {
  const t = text.slice(0, 200).trimStart();
  if (!t) return undefined;
  if (t[0] === '{') return 'Map';
  if (t[0] === '[') return 'List';
  return t.startsWith('null') ? 'Null' : 'String';
}

/** What an unescaped string value holds; undefined when it is longer than any we compare. */
export function stringValue(text: string, start: number, end: number): string | undefined {
  if (end - start > 2000) return undefined;
  const raw = text.slice(start, end);
  if (!raw.includes('\\')) return raw;
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ one key

export interface KeyQuery {
  /** Spellings of the key. */
  names: readonly string[];
  /** Spellings of the key the object must sit under. */
  parent?: readonly string[];
  /** Look at the items of the list at the key, not at its value. */
  item?: boolean;
  /** With `item`: read by its number, so a Map at the key gives null. */
  indexed?: boolean;
  /** Other keys the app reads from the same object (≤ 30): what the object must look like. */
  siblings: readonly string[];
  wrong(type: JsonType, text: string, start: number, end: number): boolean;
  /** An object without the key counts too. */
  missing: boolean;
}

export interface KeyHit {
  path: string;
  type: JsonType;
  /** `indexed`, and a Map stands there. */
  notList?: true;
}

export interface KeyResult {
  /** The first value at the key that is what the error says. `shape`: its object also has most of the siblings (or none are known). */
  wrong?: KeyHit & { shape: boolean };
  /**
   * An object of that shape without the key. 3: the shape is sure (most of ≥ 2 siblings, or the other items of the list have the
   * key); 2: the only known sibling; 1: nothing to tell the shape by.
   */
  missing?: { path: string; sure: 1 | 2 | 3 };
  /** The key is there, in an object of that shape. */
  present: boolean;
  end: WalkEnd;
}

interface Level {
  array: boolean;
  /** Arrays: items so far. */
  index: number;
  /** Objects: the key being read. */
  keyStart: number;
  keyEnd: number;
  /** The current key is the one asked for; `name`: how it is spelled here. */
  isKey: boolean;
  name: string;
  siblings: number;
  /** 0 = no such key, 1 = there and fine, 2 = wrong. */
  state: 0 | 1 | 2;
  wrongType?: JsonType;
  /** `[3]`, when an item of the list at the key is wrong. */
  wrongItem: number;
  /** This array is the list at the key of the object around it. */
  list: boolean;
  /** Arrays of objects: how many have the key, and the first one without it. */
  having: number;
  lacking: number;
}

export function scanKey(text: string, q: KeyQuery, budget: Budget): KeyResult {
  const siblings = new Map(q.siblings.slice(0, 30).map((k, i) => [k, 1 << i]));
  const lengths = new Set([...q.names, ...siblings.keys()].map((k) => k.length));
  const names = new Set(q.names);
  const levels: Level[] = [];
  const result: KeyResult = { present: false, end: 'complete' };
  let outermost = Infinity;

  const keyOf = (l: Level) => text.slice(l.keyStart, l.keyEnd);
  /** The nearest key above the innermost open level's own. */
  const underParent = (): boolean => {
    if (!q.parent) return true;
    for (let i = levels.length - 2; i >= Math.max(0, levels.length - 12); i--) if (!levels[i].array) return q.parent.includes(keyOf(levels[i]));
    return false;
  };
  const path = (last: string): string => {
    let out = '';
    for (let i = Math.max(0, levels.length - 13); i < levels.length - 1; i++) out += levels[i].array ? `[${levels[i].index}]` : `.${shownKey(keyOf(levels[i]))}`;
    out = `${out}${last}`.replace(/^\./, '') || '$';
    return out.length > 200 || levels.length > 13 ? `…${out.slice(-199)}` : out;
  };
  const valueSeen = (type: JsonType, start: number, end: number): void => {
    const l = levels[levels.length - 1];
    if (!l) return;
    if (l.array) {
      if (l.list) {
        const o = levels[levels.length - 2];
        if (o.state !== 2 && q.wrong(type, text, start, end)) {
          o.state = 2;
          o.wrongType = type;
          o.wrongItem = l.index;
        }
      }
    } else if (l.isKey && (!q.item || (q.indexed && type === 'Map' && q.wrong('Null', text, 0, 0)))) {
      const wrong = q.item || q.wrong(type, text, start, end);
      l.state = wrong ? 2 : 1; // a key given twice: Dart keeps the last one
      l.wrongType = wrong ? type : undefined;
    }
  };

  result.end = walkJson(
    text,
    {
      open(array) {
        valueSeen(array ? 'List' : 'Map', 0, 0);
        const up = levels[levels.length - 1];
        const list = array && q.item === true && up !== undefined && !up.array && up.isKey;
        if (list) up.state = 1;
        levels.push({ array, index: 0, keyStart: 0, keyEnd: 0, isKey: false, name: '', siblings: 0, state: 0, wrongItem: -1, list, having: 0, lacking: -1 });
      },
      close() {
        const l = levels[levels.length - 1];
        if (l.array) {
          if (q.missing && l.having > 0 && l.lacking >= 0 && (result.missing?.sure ?? 0) < 3) {
            l.index = l.lacking;
            levels.push(l); // as if inside that item
            result.missing = { path: path(`.${shownKey(q.names[0])}`), sure: 3 };
            levels.pop();
          }
        } else {
          const n = bits(l.siblings);
          const all = siblings.size;
          const most = n >= 2 && n * 3 >= all * 2;
          if (l.state && underParent()) {
            const shape = n * 2 >= all;
            if (l.state === 1) result.present ||= shape;
            else if (!result.wrong || (shape && !result.wrong.shape)) {
              result.wrong = { path: path(`.${shownKey(l.name)}${l.wrongItem >= 0 ? `[${l.wrongItem}]` : ''}`), type: l.wrongType as JsonType, shape, ...(q.item && l.wrongItem < 0 ? { notList: true as const } : {}) };
            }
          } else if (!l.state && q.missing && underParent()) {
            const sure = most ? 3 : n > 0 && n === all ? 2 : all === 0 ? 1 : 0;
            // Nothing to go by: name the outermost object. Each depth once, or a list of thousands would make thousands of paths.
            const known = result.missing?.sure ?? 0;
            if (sure > known || (sure === 1 && known === 1 && levels.length < outermost)) {
              outermost = levels.length;
              result.missing = { path: path(`.${shownKey(q.names[0])}`), sure: sure as 1 | 2 | 3 };
            }
          }
          const up = levels[levels.length - 2];
          if (up?.array) {
            if (l.state) up.having++;
            else if (up.lacking < 0) up.lacking = up.index;
          }
        }
        levels.pop();
        const parent = levels[levels.length - 1];
        if (parent?.array) parent.index++;
      },
      key(start, end) {
        const l = levels[levels.length - 1];
        l.keyStart = start;
        l.keyEnd = end;
        l.isKey = false;
        if (!lengths.has(end - start)) return;
        const k = text.slice(start, end);
        if (names.has(k)) {
          l.isKey = true;
          l.name = k;
        }
        l.siblings |= siblings.get(k) ?? 0;
      },
      value(type, start, end) {
        valueSeen(type, start, end);
        const l = levels[levels.length - 1];
        if (l?.array) l.index++;
      },
    },
    budget,
  );
  return result;
}

/** Whether the document is a list with an item the error is about, next to at least one that is fine. */
export function oddItem(text: string, wrong: KeyQuery['wrong'], budget: Budget): { index: number; type: JsonType } | undefined {
  let depth = 0;
  let index = 0;
  let fine = false;
  let found: { index: number; type: JsonType } | undefined;
  const item = (type: JsonType, start: number, end: number) => {
    if (wrong(type, text, start, end)) found ??= { index, type };
    else fine = true;
    index++;
  };
  const end = walkJson(
    text,
    {
      open(array) {
        if (depth++ === 1) item(array ? 'List' : 'Map', 0, 0);
      },
      close: () => void depth--,
      key: () => undefined,
      value(type, s, e) {
        if (depth === 1) item(type, s, e);
      },
    },
    budget,
  );
  return end !== 'invalid' && fine && rootType(text) === 'List' ? found : undefined;
}

/** A key as it may be shown: an address, a number or a name used as a key is data, not a name. */
function shownKey(k: string): string {
  return /^[A-Za-z_$][\w$-]{0,60}$/.test(k) ? k : '*';
}

function bits(n: number): number {
  let c = 0;
  for (let v = n; v; v &= v - 1) c++;
  return c;
}
