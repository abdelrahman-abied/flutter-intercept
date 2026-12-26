// Text in the panel's own colour tokens reads at 4.5 : 1 or better in the themes of the dev page (their values are VS Code's).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
const css = read('src/styles.css');
const themes = read('dev/themes.css');

type Rgb = [number, number, number];
const block = (text: string, selector: string) => {
  const at = text.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return text.slice(at, text.indexOf('}', at));
};
const vars = (text: string) => new Map(Array.from(text.matchAll(/(--[\w-]+):\s*([^;]+);/g), (m) => [m[1], m[2].trim()] as const));

function rgb(value: string, all: Map<string, string>, under?: Rgb): Rgb {
  const share = all.get('--fi-badge-text');
  const mix = /^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/.exec(share ? value.replace('var(--fi-badge-text)', share) : value);
  if (mix) {
    const [a, b] = [rgb(mix[1], all), rgb(mix[3], all)];
    return a.map((v, i) => (v * +mix[2] + b[i] * (100 - +mix[2])) / 100) as Rgb;
  }
  const use = /^var\((--[\w-]+)(?:, (.+))?\)$/.exec(value);
  if (use) {
    const v = all.get(use[1]) ?? use[2];
    if (!v) throw new Error(`${use[1]} has no value`);
    return rgb(v, all, under);
  }
  if (value === 'transparent' && under) return under;
  let n: number[];
  if (value[0] === '#') {
    const h = value.length < 6 ? Array.from(value.slice(1), (c) => c + c).join('') : value.slice(1);
    n = [0, 2, 4, 6].filter((i) => i < h.length).map((i) => parseInt(h.slice(i, i + 2), 16) / (i === 6 ? 255 : 1));
  } else {
    n = value.match(/[\d.]+/g)!.map(Number);
  }
  const alpha = n[3] ?? 1;
  return [0, 1, 2].map((i) => n[i] * alpha + (under?.[i] ?? 0) * (1 - alpha)) as Rgb;
}
const luminance = (c: Rgb) => c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a: Rgb, b: Rgb) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
/** The colour a rule gives its text. */
const colorOf = (selector: string) => {
  const m = /[{;\s]color: ([^;]+);/.exec(block(css, `\n${selector}`));
  if (!m) throw new Error(`${selector} has no colour`);
  return m[1];
};

describe.each(['vscode-light', 'vscode-dark', 'vscode-high-contrast'])('contrast of text, %s', (theme) => {
  const all = new Map([
    ...vars(block(themes, `body.${theme}`)), ...vars(block(css, '\nbody')),
    ...(theme === 'vscode-high-contrast' ? vars(block(css, 'body.vscode-high-contrast:not(.vscode-high-contrast-light)')) : []),
    ...(theme === 'vscode-light' ? vars(block(css, 'body.vscode-light')) : []),
  ]);
  // High contrast has no hover background: it draws an outline.
  const of = (name: string, under?: Rgb) => (under && !all.has(`--vscode-${name}`) ? under : rgb(`var(--vscode-${name})`, all, under));
  const editor = of('editor-background');
  const panel = of('panel-background');

  it.each(['.sc-2xx', '.sc-3xx', '.sc-4xx', '.sc-5xx, .sc-error', '.row.st-aborted, .row.st-error', '.gs-ok, .grpc-ok-text', '.gs-err'])('%s', (selector) => {
    const color = rgb(colorOf(selector), all);
    for (const under of [editor, panel, of('list-hoverBackground', panel), of('list-inactiveSelectionBackground', panel)]) {
      expect(ratio(color, under)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['.frame.framework .frame-btn', '.frame-loc', '.async-gap'])('%s on its block', (selector) => {
    const color = rgb(colorOf(selector), all);
    for (const under of [editor, panel]) expect(ratio(color, of('textCodeBlock-background', under))).toBeGreaterThanOrEqual(4.5);
  });

  // REVIEW-18 part 2: the parts that were too light to read.
  it.each(['.countdown', '.warn-text', '.net-status', '.rule-stat.warn', '.j-num', '.j-bool', '.j-null', '.j-punc', '.j-idx', '.j-sum', '.j-hint', '.sc-none', '.gs-pending, .gs-none'])('%s', (selector) => {
    const color = rgb(colorOf(selector), all);
    for (const under of [editor, panel]) expect(ratio(color, under)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['.state-pending', '.state-mocked', '.state-blocked', '.state-aborted, .state-error', '.sim-badge', '.kind-badge', '.sent-badge', '.badge.warn'])('the badge %s on its tint, in a selected row too', (selector) => {
    const c = /--c: ([^;]+);/.exec(block(css, `\n${selector}`))![1];
    const read = (vars: Map<string, string>, row: Rgb) => ratio(rgb(colorOf('.badge').replace('var(--c)', c), vars), rgb(c, vars).map((v, i) => v * 0.16 + row[i] * 0.84) as Rgb);
    for (const row of [editor, panel]) expect(read(all, row)).toBeGreaterThanOrEqual(4.5);
    expect(read(new Map([...all, ...vars(block(css, '\n.row.selected'))]), of('list-inactiveSelectionBackground', panel))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['.paused-alert', '.state-paused-request, .state-paused-response'])('the words of %s', (selector) => {
    const under = /background: ([^;]+);/.exec(block(css, `\n${selector}`))![1];
    expect(ratio(rgb(colorOf(selector), all), rgb(under, all))).toBeGreaterThanOrEqual(4.5);
  });
});

// CONTRACTS §15.1: the colours come from the IDE; its grey for help texts is mixed until it reads.
describe.each([['light', ['\nbody.fi-ide']], ['dark', ['\nbody.fi-ide', '\nbody.fi-ide.ide-dark']]] as const)('Android Studio / IntelliJ, %s', (_name, blocks) => {
  it('help texts on the background', () => {
    const ide = read('dev/ide-theme.css');
    const all = new Map([...blocks.flatMap((b) => [...vars(block(ide, b))]), ...vars(block(css, '\nbody')), ...vars(block(css, '\nbody.fi-ide'))]);
    expect(ratio(rgb('var(--fi-muted)', all), rgb('var(--fi-bg)', all))).toBeGreaterThanOrEqual(4.5);
  });
});
