/**
 * A unified diff of two texts by line (CONTRACTS §25.8). Pure; bounded for hostile texts:
 *
 * - The common start and end are skipped, then Myers' search runs for at most MAX_EDITS added or removed lines. Past that,
 *   the path that got furthest is kept and the rest is one block, so the start of a long diff is still exact. Time is
 *   O(lines × MAX_EDITS), memory MAX_EDITS² numbers.
 * - The answer is at most `maxBytes` of UTF-8. A longer diff shows the start of each run of changed lines and the changed
 *   part of long lines, and its last line says that it was cut.
 */
const MAX_EDITS = 1000;
/** Only in a diff that is cut: characters shown of one line, and how many of them come before the first difference. */
const LINE_CHARS = 400;
const LEAD_CHARS = 100;
/** Room for the last line of a diff that is cut. */
const NOTE_BYTES = 120;

export interface UnifiedDiffOptions {
  names: readonly [string, string];
  maxBytes: number;
  context?: number;
  /** Shown after the `@@` of a hunk: `line` (0-based) of the left text is the first one removed, or the one before the first added. */
  section?: (line: number) => string;
}

/** Lines a0…a1 of the left text became lines b0…b1 of the right one (ends not included). */
interface Change {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Adds an edit, joined to the one before when nothing equal is between them. */
function push(list: Change[], c: Change): void {
  const last = list[list.length - 1];
  if (last && last.a1 === c.a0 && last.b1 === c.b0) {
    last.a1 = c.a1;
    last.b1 = c.b1;
  } else list.push({ ...c });
}

/** Myers' greedy search on numbered lines. */
function search(a: Int32Array, b: Int32Array): Change[] {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  const mid = max + 1;
  const v = new Int32Array(2 * max + 3); // the furthest x on diagonal k = x - y, at mid + k
  const rounds: Int32Array[] = []; // v after each round, diagonals -d … d
  let end: { x: number; k: number } | undefined;
  for (let d = 0; d <= max && !end; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : k === -d || (k !== d && v[mid + k - 1] < v[mid + k + 1]) ? v[mid + k + 1] : v[mid + k - 1] + 1;
      while (x < n && x - k < m && a[x] === b[x - k]) x++;
      v[mid + k] = x;
      if (x === n && x - k === m) {
        end = { x, k };
        break;
      }
    }
    rounds.push(v.slice(mid - d, mid + d + 1));
  }

  const d = rounds.length - 1;
  if (!end) {
    // too different: go on from the point that got furthest
    let far = -1;
    for (let k = -d; k <= d; k += 2) {
      const x = v[mid + k];
      const sum = 2 * x - k;
      if (x <= n && x - k <= m && (sum > far || (sum === far && Math.abs(k) < Math.abs(end!.k)))) {
        far = sum;
        end = { x, k };
      }
    }
    if (!end) return [{ a0: 0, a1: n, b0: 0, b1: m }];
  }

  const edits: Change[] = [];
  let { k } = end;
  for (let r = d; r > 0; r--) {
    const at = (diagonal: number) => rounds[r - 1][diagonal + r - 1];
    const added = k === -r || (k !== r && at(k - 1) < at(k + 1));
    k += added ? 1 : -1;
    const x = at(k);
    edits.push({ a0: x, a1: added ? x : x + 1, b0: x - k, b1: added ? x - k + 1 : x - k });
  }
  const changes: Change[] = [];
  for (const e of edits.reverse()) push(changes, e);
  const y = end.x - end.k;
  if (end.x < n || y < m) push(changes, { a0: end.x, a1: n, b0: y, b1: m });
  return changes;
}

function changesOf(a: readonly string[], b: readonly string[]): Change[] {
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start++;
  let end = 0;
  while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const n = a.length - start - end;
  const m = b.length - start - end;
  if (!n && !m) return [];
  if (!n || !m) return [{ a0: start, a1: start + n, b0: start, b1: start + m }];
  const numbers = new Map<string, number>();
  const numbered = (lines: readonly string[], count: number) => {
    const out = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      const line = lines[start + i];
      let id = numbers.get(line);
      if (id === undefined) numbers.set(line, (id = numbers.size));
      out[i] = id;
    }
    return out;
  };
  return search(numbered(a, n), numbered(b, m)).map((c) => ({ a0: c.a0 + start, a1: c.a1 + start, b0: c.b0 + start, b1: c.b1 + start }));
}

/** A long line around its first difference from `other`. */
function clip(line: string, other: string | undefined): string {
  if (line.length <= LINE_CHARS) return line;
  let from = 0;
  if (other !== undefined) {
    let same = 0;
    while (same < line.length && line[same] === other[same]) same++;
    from = Math.max(0, Math.min(same - LEAD_CHARS, line.length - LINE_CHARS));
  }
  return `${from ? '[…]' : ''}${line.slice(from, from + LINE_CHARS)}${from + LINE_CHARS < line.length ? '[…]' : ''}`;
}

/** The diff in at most `maxBytes`, or undefined when it doesn't fit and `cut` is false. */
function render(a: readonly string[], b: readonly string[], hunks: readonly Change[][], o: UnifiedDiffOptions, cut: boolean): string | undefined {
  const context = o.context ?? 3;
  const out: string[] = [];
  let room = o.maxBytes + 1 - (cut ? NOTE_BYTES : 0);
  const add = (line: string): boolean => {
    room -= Buffer.byteLength(line, 'utf8') + 1;
    if (room >= 0) out.push(line);
    return room >= 0;
  };
  /** One run of removed or added lines; `other` = the lines that took their place (or were there before). */
  const run = (sign: '-' | '+', lines: readonly string[], from: number, to: number, other: readonly string[], otherFrom: number, otherTo: number): boolean => {
    const stop = room - o.maxBytes / 3; // both sides of a long change are shown
    for (let i = from; i < to; i++) {
      if (cut && room < stop) return add(`[… ${to - i} more lines ${sign === '-' ? 'removed' : 'added'}]`);
      const j = otherFrom + i - from;
      if (!add(sign + (cut ? clip(lines[i], j < otherTo ? other[j] : undefined) : lines[i]))) return false;
    }
    return true;
  };
  const same = (from: number, to: number): boolean => {
    for (let i = from; i < to; i++) if (!add(` ${cut ? clip(a[i], undefined) : a[i]}`)) return false;
    return true;
  };
  const hunk = (changes: readonly Change[]): boolean => {
    const first = changes[0];
    const last = changes[changes.length - 1];
    const before = Math.min(context, first.a0);
    const after = Math.min(context, a.length - last.a1);
    const range = (from: number, to: number) => `${to > from ? from + 1 : from},${to - from}`;
    const section = o.section?.(first.a1 > first.a0 ? first.a0 : first.a0 - 1) ?? '';
    if (!add(`@@ -${range(first.a0 - before, last.a1 + after)} +${range(first.b0 - before, last.b1 + after)} @@${section && ` ${section}`}`)) return false;
    let at = first.a0 - before;
    for (const c of changes) {
      if (!same(at, c.a0) || !run('-', a, c.a0, c.a1, b, c.b0, c.b1) || !run('+', b, c.b0, c.b1, a, c.a0, c.a1)) return false;
      at = c.a1;
    }
    return same(at, last.a1 + after);
  };

  let shown = add(`--- ${o.names[0]}`) && add(`+++ ${o.names[1]}`) ? 0 : -1;
  while (shown >= 0 && shown < hunks.length && hunk(hunks[shown])) shown++;
  if (!cut) return shown === hunks.length ? out.join('\n') : undefined;
  const missing = hunks.length - Math.max(0, shown);
  out.push(`[diff cut at ${Math.round(o.maxBytes / 1024)} KB${missing ? `: ${missing} of ${hunks.length} changed places not shown, or not in full` : ': long changes are shortened'}]`);
  return out.join('\n');
}

/** What changed from `left` to `right` as a unified diff; '' when they are equal. */
export function unifiedDiff(left: string, right: string, o: UnifiedDiffOptions): string {
  if (left === right) return '';
  const a = linesOf(left);
  const b = linesOf(right);
  const hunks: Change[][] = [];
  for (const c of changesOf(a, b)) {
    const last = hunks[hunks.length - 1];
    if (last && c.a0 - last[last.length - 1].a1 <= 2 * (o.context ?? 3)) last.push(c);
    else hunks.push([c]);
  }
  if (!hunks.length) return '';
  return render(a, b, hunks, o, false) ?? render(a, b, hunks, o, true) ?? '';
}
