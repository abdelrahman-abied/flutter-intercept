/**
 * CONTRACTS §26.3: which JSON key an error is about, read from the source line it points at. Pure.
 *
 * Dart's column says exactly where a check failed (measured with Dart 3.14): at `as` and `!`, at the `[` of `json['n']` passed or used
 * where another type is expected, at the variable in `String x = json['n']`, at the member called on null, at `parse` / `List.from`.
 * So the operand there is read, not the nearest key: anything this file doesn't understand gives no key, and no evidence.
 */

/** `lineAt(0)` is the error's own line, -1 the one above it. */
export type Lines = (offset: number) => string | undefined;

export interface Subject {
  /** Spellings of the key; empty = the document itself. */
  names: string[];
  /** The whole document: `jsonDecode(body) as List`; `maybe`: a variable, or `response.data`, which may hold it. */
  document?: 'yes' | 'maybe';
  /** A field name half of all classes have (`snapshot.data!`, `state.error!`): it says little about a response. */
  generic?: true;
  /** Written as a key (`json['name']`), not the Dart field read later (`user.name`). */
  literal: boolean;
  /** Spellings of the key above it: `json['address']['city']`. */
  parent?: string[];
  /** An item of the list at the key: `(json['tags'] as List).map((e) => e as String)`. */
  item: boolean;
  /** With `item`: one item by its number, `json['tags'][0]`. Of a Map that is null. */
  indexed?: true;
  /** Other keys read from the same object near that line. */
  siblings: string[];
}

export type SubjectKind =
  /** The value there has the wrong type or is null. */
  | 'value'
  /** It is a list and empty, or was indexed with a key: what stands before `.first`, `[0]`, `['x']`. */
  | 'receiver';

interface Token {
  t: 'id' | 'str' | 'op';
  v: string;
  at: number;
}

type Operand =
  | { k: 'key'; name: string; literal: boolean; of?: Operand }
  | { k: 'item'; of: Operand; indexed?: true }
  /** `param`: of a closure whose list or key is not in sight. */
  | { k: 'var'; name: string; param?: true }
  | { k: 'root' };

const MAX_CODE = 4000;
const LINES_ABOVE = 4;
const SIBLING_LINES = 30;
const TOKEN = /\s+|'([^'\\\n]*)'|"([^"\\\n]*)"|([A-Za-z_$][\w$]*)|(\d[\w.]*|\?\?=?|\?\.|=>|[^\s])/y;
/** Members that give one item of the list they are called on. */
const ONE_ITEM = new Set(['first', 'last', 'single']);
const GENERIC = new Set(['data', 'json', 'map', 'list', 'item', 'body', 'value', 'error', 'errors', 'message', 'result', 'response', 'currentState', 'currentContext']);
/** Calls whose closure gets the items of the list they are called on. */
const PER_ITEM = new Set(['map', 'forEach', 'where', 'expand', 'any', 'every', 'firstWhere', 'lastWhere', 'indexWhere', 'takeWhile', 'skipWhile']);

class Code {
  readonly tokens: Token[] = [];
  /** Index of the matching bracket. */
  readonly match: number[] = [];
  /** Index of the bracket around each token, or -1. */
  readonly around: number[] = [];

  constructor(code: string) {
    TOKEN.lastIndex = 0;
    const open: number[] = [];
    for (let m = TOKEN.exec(code); m; m = TOKEN.exec(code)) {
      const at = m.index;
      const [, a, b, id, op] = m;
      if (op === '/' && code[at + 1] === '/') break;
      const i = this.tokens.length;
      if (a !== undefined || b !== undefined) this.tokens.push({ t: 'str', v: a ?? b, at });
      else if (id !== undefined) this.tokens.push({ t: 'id', v: id, at });
      else if (op !== undefined) {
        this.tokens.push({ t: 'op', v: op, at });
        if (op === '(' || op === '[' || op === '{') {
          this.around[i] = open.length ? open[open.length - 1] : -1;
          open.push(i);
          continue;
        }
        if (op === ')' || op === ']' || op === '}') {
          const o = open.pop();
          if (o !== undefined) {
            this.match[i] = o;
            this.match[o] = i;
          }
        }
      } else continue;
      this.around[i] = open.length ? open[open.length - 1] : -1;
    }
  }

  is(i: number, v: string): boolean {
    const t = this.tokens[i];
    return t !== undefined && t.t !== 'str' && t.v === v;
  }

  isId(i: number): boolean {
    return this.tokens[i]?.t === 'id';
  }

  dot(i: number): boolean {
    return this.is(i, '.') || this.is(i, '?.');
  }

  /** The function name before the `(` at `open`, skipping type arguments; index or -1. */
  callee(open: number): number {
    let i = open - 1;
    if (this.is(i, '>')) {
      let depth = 0;
      for (; i >= 0; i--) {
        if (this.is(i, '>')) depth++;
        else if (this.is(i, '<') && --depth === 0) break;
      }
      i--;
    }
    return this.isId(i) ? i : -1;
  }

  /** The value of the expression whose last token is `i`. */
  operand(i: number, depth = 0): Operand | undefined {
    if (depth > 20) return undefined;
    while (this.is(i, '!') || this.is(i, '?')) i--;
    const t = this.tokens[i];
    if (!t || t.t === 'str') return undefined;
    if (this.is(i, ']')) {
      const open = this.match[i];
      if (open === undefined || open === i - 1) return undefined; // `[]`
      const of = this.operand(open - 1, depth + 1);
      if (i - open === 2 && this.tokens[i - 1].t === 'str') {
        const name = this.tokens[i - 1].v;
        return name.includes('$') || !name ? undefined : { k: 'key', name, literal: true, ...(of ? { of } : {}) };
      }
      return of && i - open === 2 && /^\d/.test(this.tokens[i - 1].v) ? { k: 'item', of, indexed: true } : undefined;
    }
    if (this.is(i, ')')) {
      const open = this.match[i];
      if (open === undefined) return undefined;
      const callee = this.callee(open);
      if (callee >= 0 && !['return', 'await', 'in', 'as', 'is', 'case', 'throw', 'yield'].includes(this.tokens[callee].v)) {
        const name = this.tokens[callee].v;
        if (name === 'toString' && open === i - 1 && this.dot(callee - 1)) return this.operand(callee - 2, depth + 1);
        return name === 'jsonDecode' || (name === 'decode' && this.dot(callee - 1) && this.is(callee - 2, 'json')) ? { k: 'root' } : undefined;
      }
      return this.expression(open + 1, i, depth + 1);
    }
    if (t.t !== 'id') return undefined;
    if (this.dot(i - 1)) {
      const of = this.operand(i - 2, depth + 1);
      if (ONE_ITEM.has(t.v)) return of && { k: 'item', of };
      return { k: 'key', name: t.v, literal: false, ...(of ? { of } : {}) };
    }
    return this.variable(t.v, i, depth + 1);
  }

  /** The tokens from `from` up to `end`: `x as Map<String, dynamic>` is x, `x ?? ''` is x; any other choice is unknown. */
  private expression(from: number, end: number, depth = 0): Operand | undefined {
    let last = end - 1;
    let ternary = false;
    for (let j = from; j < end; j++) {
      if (this.around[j] !== this.around[from]) continue;
      if (this.is(j, 'as')) last = j - 1;
      else if (this.is(j, ',') && last < j) break; // in the type arguments of the cast
      else if (this.is(j, '??') && end - j <= 3 && !this.isId(j + 1)) return this.expression(from, j, depth + 1);
      else if (this.is(j, '?')) ternary = true; // or a nullable type
      else if (this.is(j, '??') || this.is(j, ',') || (ternary && this.is(j, ':'))) return undefined;
    }
    return this.operand(last, depth + 1);
  }

  /** A closure's parameter is an item of the list (`.map((e) => …)`) or the value at a key (`$checkedConvert('name', (v) => …)`). */
  private variable(name: string, i: number, depth: number): Operand {
    for (let j = i - 1; j > 0; j--) {
      if (!this.is(j, name)) continue;
      if (this.is(j + 1, 'in') && this.around[j] >= 0 && this.is(this.around[j] - 1, 'for')) {
        const of = this.operand(this.match[this.around[j]] - 1, depth + 1);
        return of ? { k: 'item', of } : { k: 'var', name, param: true };
      }
      const params = this.around[j];
      if (!this.is(j + 1, ')') || params < 1 || !this.is(params, '(') || !(this.is(j + 2, '=>') || this.is(j + 2, '{'))) continue;
      const call = this.around[params];
      const callee = call >= 0 && this.is(call, '(') ? this.callee(call) : -1;
      if (callee < 0) return { k: 'var', name, param: true };
      if (/convert$/i.test(this.tokens[callee].v) && this.tokens[call + 1]?.t === 'str') {
        return { k: 'key', name: this.tokens[call + 1].v, literal: true, of: { k: 'var', name: CHECKED } };
      }
      const of = PER_ITEM.has(this.tokens[callee].v) && this.dot(callee - 1) ? this.operand(callee - 2, depth + 1) : undefined;
      return of ? { k: 'item', of } : { k: 'var', name, param: true };
    }
    return { k: 'var', name };
  }

  private endsValue(i: number): boolean {
    return this.is(i, ')') || this.is(i, ']') || (this.isId(i) && !['return', 'await', 'in', 'case', 'when', 'yield'].includes(this.tokens[i].v));
  }

  /** The last token of the value that starts at `i`: `json['a']['b']`, `(json['a'] as Map)['b']`. */
  private valueEnd(i: number): number {
    let end = this.match[i] ?? i;
    for (;;) {
      if (this.is(end + 1, '[') || this.is(end + 1, '(')) {
        const close = this.match[end + 1];
        if (close === undefined) return end;
        end = close;
      } else if (this.dot(end + 1)) end += 2;
      else return end;
    }
  }

  /** What the error at character `c` is about. */
  at(c: number, kind: SubjectKind): Operand | undefined {
    const i = this.tokens.findIndex((t) => t.at === c);
    if (i < 0) return undefined;
    if (this.is(i, '[')) return kind === 'receiver' ? this.operand(i - 1) : this.match[i] !== undefined ? this.operand(this.match[i]) : undefined;
    if (this.is(i, '!') && !this.endsValue(i - 1)) return this.operand(this.valueEnd(i + 1)); // `!json['active']`
    if (!this.isId(i) || this.is(i, 'as')) return this.operand(i - 1); // `as`, `!`, an operator
    if (this.is(i + 1, '=')) {
      let end = i + 2;
      while (end < this.tokens.length && !(this.around[end] === this.around[i] && (this.is(end, ';') || this.is(end, ',')))) end++;
      return this.expression(i + 2, end);
    }
    if (kind === 'receiver') return this.dot(i - 1) ? this.operand(i - 2) : undefined;
    // `DateTime.parse(json['at'])`, `List<String>.from(json['tags'])`: Dart points at `parse`, at `List`
    let open = i + 1;
    while (open < this.tokens.length && !this.is(open, '(') && !this.is(open, ';')) open++;
    const callee = this.is(open, '(') ? this.callee(open) : -1;
    const fn = callee >= 0 ? this.tokens[callee].v : '';
    if (callee >= i && /^(?:parse|tryParse|byName|from|of|\$enumDecode)$/.test(fn)) {
      let end = open + 1;
      while (end < this.tokens.length && end !== this.match[open] && !(this.around[end] === open && this.is(end, ','))) end++;
      const arg = fn === '$enumDecode' ? this.operand((this.match[open] ?? 0) - 1) : this.expression(open + 1, end);
      return arg && (fn === 'from' || fn === 'of') ? { k: 'item', of: arg } : arg;
    }
    return this.dot(i - 1) ? this.operand(i - 2) : undefined; // a member called on it
  }

  /** The keys read from `receiver`. */
  keysOf(receiver: string): string[] {
    const out: string[] = [];
    this.tokens.forEach((t, i) => {
      if (t.t !== 'str' || !t.v || t.v.includes('$')) return;
      if (receiver === CHECKED) {
        if (this.is(i - 1, '(') && /convert$/i.test(this.tokens[this.callee(i - 1)]?.v ?? '')) out.push(t.v);
      } else if (this.is(i - 1, '[') && this.is(i + 1, ']') && receiverOf(this.operand(i - 2)) === receiver) out.push(t.v);
    });
    return out;
  }
}

const CHECKED = '$checkedConvert';

function receiverOf(o: Operand | undefined): string | undefined {
  if (!o) return undefined;
  if (o.k === 'var') return o.name;
  if (o.k === 'root') return '()';
  const of = o.of && receiverOf(o.of);
  return o.k === 'item' ? of && `${of}[]` : `${of ?? '?'}.${o.name}`;
}

/** How a Dart field may be spelled in JSON: `createdAt` → `created_at`, `created-at`, `CreatedAt`. */
export function spellings(field: string): string[] {
  const name = field.replace(/^_+/, '').slice(0, 100);
  const words = name.replace(/([a-z\d])([A-Z])/g, '$1 $2').split(' ');
  const lower = words.map((w) => w.toLowerCase());
  return [...new Set([name, lower.join('_'), lower.join('-'), lower.join(''), name.charAt(0).toUpperCase() + name.slice(1)])].filter(Boolean);
}

/** What the whole is, past `[0]` and `.first`. */
const rootOf = (o: Operand | undefined): Operand | undefined => (o?.k === 'item' ? rootOf(o.of) : o);

const namesOf = (o: Operand & { k: 'key' }): string[] => (o.literal ? [o.name] : spellings(o.name));

function toSubject(o: Operand | undefined, siblings: (receiver: string) => string[]): Subject | undefined {
  let item = false;
  let indexed = false;
  while (o?.k === 'item') {
    item = true;
    indexed = o.indexed === true; // the one next to the key
    o = o.of;
  }
  if (!o) return undefined;
  if (o.k === 'root') return { names: [], document: 'yes', literal: true, item, siblings: [] };
  if (o.k === 'var') {
    // A local or a field of the class itself (`items!.first`): its name is worth as much as that of `user.city`.
    const named = !o.param && o.name.length >= 3;
    return { names: named ? spellings(o.name) : [], document: 'maybe', literal: false, item, siblings: [], ...(GENERIC.has(o.name) ? { generic: true as const } : {}) };
  }
  const own = o;
  let up = o.of;
  while (up?.k === 'item') up = up.of;
  const receiver = receiverOf(o.of);
  return {
    names: namesOf(o),
    literal: o.literal,
    item,
    ...(indexed ? { indexed: true as const } : {}),
    ...(!o.literal && GENERIC.has(o.name) ? { generic: true as const } : {}),
    ...(!o.literal && (o.name === 'data' || o.name === 'body') ? { document: 'maybe' as const } : {}),
    ...(o.literal && up?.k === 'key' && up.literal ? { parent: namesOf(up) } : {}),
    siblings: o.literal && receiver ? siblings(receiver).filter((k) => k !== own.name) : [],
  };
}

/** The key the error at `column` (1-based) of `lines(0)` is about; undefined when the code there doesn't say. */
export function subjectAt(lines: Lines, column: number, kind: SubjectKind = 'value'): Subject | undefined {
  const own = lines(0);
  if (!own || column < 1 || column > own.length) return undefined;
  const near = (receiver: string) => nearKeys(lines, receiver);
  let above = '';
  let variable: Subject | undefined;
  // One line is enough for most; `.map((e) => e as String)` and `(v) => …` need the lines the expression starts on.
  for (let n = 0; n <= LINES_ABOVE; n++) {
    if (n) {
      const line = lines(-n);
      if (line === undefined) break;
      above = `${line.replace(/\/\/.*/, '')} ${above}`;
    }
    if (above.length + own.length > MAX_CODE) break;
    const found = new Code(above + own).at(above.length + column - 1, kind);
    const subject = toSubject(found, near);
    if (subject && rootOf(found)?.k !== 'var') return subject;
    // A variable may be a closure's parameter that is declared further up.
    if (subject) variable = subject;
  }
  return variable;
}

/** The keys the function around the line reads from `receiver`, `json['id']` next to `json['name']` (≤ SIBLING_LINES each way). */
export function nearKeys(lines: Lines, receiver: string): string[] {
  const own = lines(0) ?? '';
  const text = [own];
  // dartfmt: a member starts at 2 spaces, a top-level function at 0; the body is deeper. A line that starts one ends the search.
  const inside = indent(own) > 2;
  if (inside) {
    for (let n = 1; n <= SIBLING_LINES; n++) {
      const line = lines(-n);
      if (line === undefined) break;
      text.unshift(line);
      if (line.trim() && indent(line) <= 2) break;
    }
  }
  if (inside || /(?:=>|[({])\s*$/.test(own)) {
    for (let n = 1; n <= SIBLING_LINES; n++) {
      const line = lines(n);
      if (line === undefined || (line.trim() && indent(line) <= 2)) break;
      text.push(line);
    }
  }
  const keys = new Set<string>();
  // Together, so a call over several lines is read as one; in parts, so a long function stays cheap.
  for (let i = 0; i < text.length && keys.size < 30; i += 20) {
    const code = text.slice(i, i + 22).map((l) => l.slice(0, 400).replace(/\/\/.*/, '')).join('\n');
    for (const k of new Code(code).keysOf(receiver)) if (keys.size < 30) keys.add(k);
  }
  return [...keys];
}

const indent = (line: string): number => line.length - line.trimStart().length;

/** For an error that names its key itself (CheckedFromJsonException): the keys converted around the app's line. */
export const checkedKeys = (lines: Lines): string[] => nearKeys(lines, CHECKED);
