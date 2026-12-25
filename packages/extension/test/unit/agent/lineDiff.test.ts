// CONTRACTS §25.8: the unified diff behind get_request `compareWith` — correct, small, and bounded for hostile texts.
import { describe, expect, it } from 'vitest';
import { unifiedDiff } from '../../../src/agent/lineDiff';
import { expectWithin } from '../timing';

const KB16 = 16 * 1024;
const diff = (a: string, b: string, maxBytes = KB16, context?: number) => unifiedDiff(a, b, { names: ['a', 'b'], maxBytes, ...(context !== undefined ? { context } : {}) });
const text = (lines: readonly string[]) => lines.map((l) => `${l}\n`).join('');

/** Applies a diff that was not cut, checking every line and number in it. */
function patch(left: string[], d: string): { lines: string[]; edits: number } {
  if (d === '') return { lines: left, edits: 0 };
  const [from, to, ...rest] = d.split('\n');
  expect([from, to]).toEqual(['--- a', '+++ b']);
  const lines: string[] = [];
  let at = 0;
  let edits = 0;
  let want = [0, 0];
  for (const l of rest) {
    const h = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(l);
    if (h) {
      expect(want).toEqual([0, 0]);
      const [a, an, b, bn] = h.slice(1).map(Number);
      const start = an ? a - 1 : a;
      expect(start).toBeGreaterThanOrEqual(at);
      while (at < start) lines.push(left[at++]);
      expect(bn ? b - 1 : b).toBe(lines.length);
      want = [an, bn];
      continue;
    }
    const s = l.slice(1);
    if (l[0] !== '+') {
      expect(left[at++]).toBe(s);
      want[0]--;
    }
    if (l[0] !== '-') {
      lines.push(s);
      want[1]--;
    }
    if (l[0] !== ' ') edits++;
  }
  expect(want).toEqual([0, 0]);
  return { lines: [...lines, ...left.slice(at)], edits };
}

/** Added and removed lines of a shortest diff, by the textbook table. */
function shortest(a: string[], b: string[]): number {
  const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  return a.length + b.length - 2 * t[0][0];
}

describe('unifiedDiff', () => {
  it('is empty for equal texts', () => {
    expect(diff('', '')).toBe('');
    expect(diff('a\nb\n', 'a\nb\n')).toBe('');
  });

  it('shows changes with three lines of context, near ones in one hunk', () => {
    const a = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const b = [...a];
    b[4] = 'five';
    b.splice(8, 1);
    b.splice(24, 0, 'new');
    expect(diff(text(a), text(b))).toBe(
      [
        '--- a', '+++ b',
        '@@ -2,11 +2,10 @@', ' line 2', ' line 3', ' line 4', '-line 5', '+five', ' line 6', ' line 7', ' line 8', '-line 9', ' line 10', ' line 11', ' line 12',
        '@@ -23,6 +22,7 @@', ' line 23', ' line 24', ' line 25', '+new', ' line 26', ' line 27', ' line 28',
      ].join('\n'),
    );
  });

  it('names the section of a hunk; an added line belongs to the one before it', () => {
    const at: number[] = [];
    const o = { names: ['a', 'b'] as const, maxBytes: KB16, section: (l: number) => (at.push(l), l < 3 ? 'request' : 'response') };
    expect(unifiedDiff('1\n2\n3\n4\n', '1\n2\n3\nx\n4\n', o)).toContain('@@ -1,4 +1,5 @@ request\n');
    expect(unifiedDiff('1\n2\n3\n4\n', '1\n2\n3\nx\n', o)).toContain('@@ -1,4 +1,4 @@ response\n');
    expect(at).toEqual([2, 3]);
  });

  it('handles an empty side', () => {
    expect(diff('', 'x\ny\n')).toBe('--- a\n+++ b\n@@ -0,0 +1,2 @@\n+x\n+y');
    expect(diff('x\n', '')).toBe('--- a\n+++ b\n@@ -1,1 +0,0 @@\n-x');
  });

  it('gives a shortest diff that turns one text into the other', () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 400; i++) {
      const lines = () => Array.from({ length: next(25) }, () => `${next(2 + (i % 9))}`);
      const a = lines();
      const b = i % 3 ? lines() : a.flatMap((l) => (next(4) ? [l] : next(2) ? [] : [l, `${next(5)}`]));
      const r = patch(a, diff(text(a), text(b), KB16, i % 5));
      expect(r.lines).toEqual(b);
      expect(r.edits).toBe(shortest(a, b));
    }
  });

  it('is still correct when the search stops early', () => {
    const a = Array.from({ length: 3000 }, (_, i) => (i % 3 ? `a${i}` : `both ${i}`));
    const b = Array.from({ length: 3200 }, (_, i) => (i % 3 ? `b${i}` : `both ${i}`));
    const r = patch(a, diff(text(a), text(b), 10_000_000));
    expect(r.lines).toEqual(b);
    expect(diff(text(a), text(b), 10_000_000)).toContain('\n-a1\n-a2\n+b1\n+b2\n both 3\n'); // exact at the start
  });
});

describe('a diff that is too long', () => {
  const size = (d: string) => Buffer.byteLength(d, 'utf8');

  it('stays within the limit, shows both sides of a long change and says that it was cut', () => {
    const many = (c: string) => text(Array.from({ length: 5000 }, (_, i) => `${c} ${i}`));
    const d = diff(`same\n${many('a')}`, `same\n${many('b')}`);
    expect(size(d)).toBeLessThanOrEqual(KB16);
    expect(d).toContain('\n-a 0\n');
    expect(d).toContain('\n+b 0\n');
    expect(d).toMatch(/\n\[… \d+ more lines removed\]\n/);
    expect(d).toMatch(/\n\[diff cut at 16 KB: long changes are shortened\]$/);
  });

  it('counts the changed places that are left out', () => {
    const lines = (c: string) => text(Array.from({ length: 9000 }, (_, i) => (i % 10 ? `line ${i}` : `${c} ${i}`)));
    const d = diff(lines('a'), lines('b'));
    expect(size(d)).toBeLessThanOrEqual(KB16);
    const [, missing, all] = /\[diff cut at 16 KB: (\d+) of (\d+) changed places not shown, or not in full\]$/.exec(d)!.map(Number);
    expect(d.match(/^@@/gm)!.length).toBeGreaterThanOrEqual(all - missing);
    expect(missing).toBeLessThan(all);
  });

  it('shows a long line around its first difference', () => {
    const line = (c: string) => `${'x'.repeat(100_000)}<${c}>${'y'.repeat(100_000)}`;
    const d = diff(line('one'), line('two'));
    expect(size(d)).toBeLessThan(2000);
    expect(d).toMatch(/\n-\[…\]x+<one>y+\[…\]\n\+\[…\]x+<two>y+\[…\]\n/);
  });

  it('counts bytes, not characters', () => {
    const many = (c: string) => text(Array.from({ length: 3000 }, (_, i) => `${'漢字'.repeat(20)}${c}${i}`));
    expect(size(diff(many('a'), many('b')))).toBeLessThanOrEqual(KB16);
    expect(size(diff('漢'.repeat(500_000), '字'.repeat(500_000)))).toBeLessThanOrEqual(KB16);
  });
});

describe('hostile texts', () => {
  const MB5 = 5 * 1024 * 1024;
  const cases: [string, () => [string, string]][] = [
    ['100 000 different lines', () => [text(Array.from({ length: 100_000 }, (_, i) => `a${i}`)), text(Array.from({ length: 100_000 }, (_, i) => `b${i}`))]],
    ['100 000 lines, every other one equal', () => [text(Array.from({ length: 100_000 }, (_, i) => (i % 2 ? 'same' : `a${i}`))), text(Array.from({ length: 100_000 }, (_, i) => (i % 2 ? 'same' : `b${i}`)))]],
    ['100 000 lines in two patterns', () => [text(Array.from({ length: 100_000 }, (_, i) => `${i % 7}`)), text(Array.from({ length: 100_000 }, (_, i) => `${(i * i) % 5}`))]],
    ['the same lines, moved', () => [`${'x\n'.repeat(50_000)}m\n${'x\n'.repeat(50_000)}1\n`, `0\n${'x\n'.repeat(99_000)}m\n${'x\n'.repeat(1000)}`]],
    ['5 MB without a line break', () => ['a'.repeat(MB5), `${'a'.repeat(MB5 - 1)}b`]],
    ['5 MB of line breaks', () => ['\n'.repeat(MB5), `${'\n'.repeat(MB5 / 2)}x${'\n'.repeat(MB5 / 2)}`]],
    ['5 MB of short lines against long ones', () => ['ab\n'.repeat(MB5 / 3), `${'c'.repeat(1000)}\n`.repeat(MB5 / 1001)]],
  ];
  it.each(cases)('%s', async (_name, make) => {
    const [a, b] = make();
    let d = '';
    await expectWithin(() => (d = diff(a, b)), 3000, 2);
    expect(d.startsWith('--- a\n+++ b\n@@ -')).toBe(true);
    expect(Buffer.byteLength(d, 'utf8')).toBeLessThanOrEqual(KB16);
  });
});
