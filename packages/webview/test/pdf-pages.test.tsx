// @vitest-environment happy-dom
// CONTRACTS §26.8 in the panel: "Show pages" on a PDF's card. The library is a stand-in here; test/pdf.test.ts has the real one.
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/components/App';
import type { Host } from '../src/host';
import { type PdfMissing, type PdfPage, PdfProblem } from '../src/pdf';
import type { Exchange, HostMsg, ViewMsg } from '../src/protocol';
import { ex, status } from './fixtures';

/** What the next viewers find, and what was asked of them. */
const doc = { pages: 3, total: 3, fails: new Map<number, PdfProblem>(), opens: undefined as PdfProblem | undefined, missing: [] as PdfMissing[], hold: new Map<number, Promise<void>>() };
let viewers: { text: string; asked: number[]; ended: boolean }[] = [];
vi.mock('../src/pdf', async (original) => {
  const real = await original<typeof import('../src/pdf')>();
  class PdfViewer {
    pages = 0; total = 0; missing = new Set<PdfMissing>(); asked: number[] = []; ended = false; text: string;
    constructor(bytes: Uint8Array) { this.text = new TextDecoder().decode(bytes); viewers.push(this); }
    async open() { if (doc.opens) { this.ended = true; throw doc.opens; } this.pages = doc.pages; this.total = doc.total; }
    async draw(n: number): Promise<PdfPage> {
      this.asked.push(n);
      await doc.hold.get(n);
      const e = doc.fails.get(n);
      if (e) { this.ended = e.reason !== 'damaged'; throw e; }
      doc.missing.forEach((m) => this.missing.add(m));
      return { n, canvas: Object.assign(document.createElement('canvas'), { width: 30, height: 40 }), width: 300 };
    }
    end() { this.ended = true; }
  }
  return { ...real, PdfViewer };
});

let root: HTMLElement;
let posted: ViewMsg[];
let listener: ((m: HostMsg) => void) | undefined;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function emit(...msgs: HostMsg[]) { await act(async () => { for (const m of msgs) listener!(m); await tick(); }); }
const file = (id: string, text: string): Exchange => ex({ id, url: `https://api.example.com/${id}.pdf`, responseHeaders: { 'content-type': 'application/pdf' }, responseBody: { text, encoding: 'utf8' } });
async function show(...list: Exchange[]) {
  const host: Host = {
    post: (m) => { posted.push(m); }, getState: <T,>() => ({ selectedId: list[0].id, detailTab: 'response' }) as T, setState: () => {},
    onMessage: (l) => { listener = l; return () => { listener = undefined; }; },
  };
  await act(() => { render(<App host={host} />, root); });
  await emit({ type: 'snapshot', exchanges: list, rules: [], status });
}
const $ = (sel: string) => root.querySelector<HTMLElement>(sel);
const nameOf = (b: Element) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim();
const button = (label: string) => {
  const all = Array.from(root.querySelectorAll('button'));
  const b = all.find((x) => nameOf(x) === label);
  if (!b) throw new Error(`button ${label} not found in: ${all.map(nameOf).join(' | ')}`);
  return b;
};
/** Effects run when act() ends: drawing starts then, and ends in the second and third round. */
const settled = async (what: () => void) => { await act(async () => what()); for (let i = 0; i < 2; i++) await act(async () => { await tick(2); }); };
const click = (label: string) => settled(() => button(label).click());
const page = () => { const c = $('.pdf-page canvas'); return c && !c.parentElement!.hidden ? c.getAttribute('aria-label') : null; };
const text = () => $('.pdf-pages')!.textContent!;

beforeEach(() => {
  posted = [];
  viewers = [];
  Object.assign(doc, { pages: 3, total: 3, fails: new Map(), opens: undefined, missing: [], hold: new Map() });
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); root.remove(); });

describe('the pages of a PDF', () => {
  it('nothing is opened before "Show pages"; "Hide pages" ends it. "Open" and "Save…" stay', async () => {
    await show(file('a', '%PDF-1.7 a'));
    expect(viewers).toEqual([]);
    expect(button('Show pages of a.pdf').getAttribute('aria-expanded')).toBe('false');
    await click('Show pages of a.pdf');
    expect(viewers.map((v) => v.text)).toEqual(['%PDF-1.7 a']);
    expect(page()).toBe('Page 1 of a.pdf');
    button('Open a.pdf');
    button('Save… a.pdf');
    await click('Hide pages of a.pdf');
    expect($('.pdf-pages')).toBeNull();
    expect(viewers[0].ended).toBe(true);
  });

  it('goes through the pages; the next one is drawn before it is asked for', async () => {
    await show(file('a', '%PDF-1.7 a'));
    await click('Show pages of a.pdf');
    expect(viewers[0].asked).toEqual([1, 2]);
    expect(button('Previous page').disabled).toBe(true);
    await click('Next page');
    expect(page()).toBe('Page 2 of a.pdf');
    expect(viewers[0].asked).toEqual([1, 2, 3]);
    await click('Next page');
    expect(page()).toBe('Page 3 of a.pdf');
    expect(button('Next page').disabled).toBe(true);
    const field = $('.pdf-pages input') as HTMLInputElement;
    const type = (v: string) => settled(() => { field.value = v; field.dispatchEvent(new Event('change', { bubbles: true })); });
    await type('1');
    expect(page()).toBe('Page 1 of a.pdf');
    for (const odd of ['0', '4', '1.5', '', '-1']) { await type(odd); expect([page(), field.value], odd).toEqual(['Page 1 of a.pdf', '1']); }
    expect(viewers).toHaveLength(1);
  });

  it('a page over a limit says so, and the others stay within reach with a new worker', async () => {
    doc.fails.set(2, new PdfProblem('slow', 2));
    await show(file('a', '%PDF-1.7 a'));
    await click('Show pages of a.pdf');
    expect(page()).toBe('Page 1 of a.pdf');
    expect($('.pdf-pages .msg')).toBeNull(); // nobody asked for page 2 yet
    await click('Next page');
    expect($('.pdf-pages .msg')!.textContent).toBe('Page 2 took longer than 10 seconds to draw, so it was stopped.');
    expect(page()).toBeNull();
    await click('Next page');
    expect(page()).toBe('Page 3 of a.pdf');
    expect($('.pdf-pages .msg')).toBeNull();
    expect(viewers.map((v) => [v.asked, v.ended])).toEqual([[[1, 2], true], [[3], false]]);
    await click('Previous page');
    expect($('.pdf-pages .msg')).not.toBeNull();
    expect(viewers).toHaveLength(2); // page 2 is not tried again
  });

  it('a PDF that can’t be opened: the reason, no page controls', async () => {
    doc.opens = new PdfProblem('password');
    await show(file('a', '%PDF-1.7 a'));
    await click('Show pages of a.pdf');
    expect(text()).toBe("This PDF is protected by a password: its pages can't be drawn here.");
    expect(viewers).toHaveLength(1);
  });

  it('says what isn’t shown: pages after the 200th, text without its character map, pictures, form fields', async () => {
    Object.assign(doc, { pages: 200, total: 5000, missing: ['text', 'pictures', 'fields'] });
    await show(file('a', '%PDF-1.7 a'));
    await click('Show pages of a.pdf');
    expect(text()).toContain('of 5,000');
    expect(text()).toContain('Only the first 200 pages can be shown here.');
    expect(text()).toMatch(/Some text isn’t shown: .*Chinese, Japanese and Korean.*Some pictures aren’t shown.*Form fields and comments aren’t shown/);
  });

  it('another request, or another body of the same one, closes the pages and ends the worker', async () => {
    await show(file('a', '%PDF-1.7 a'), file('b', '%PDF-1.7 new')); // b: the bytes that a gets
    await click('Show pages of a.pdf');
    await emit({ type: 'exchange', exchange: { ...file('a', '%PDF-1.7 a'), durationMs: 99 } });
    expect(page()).toBe('Page 1 of a.pdf'); // the same bytes
    await emit({ type: 'exchange', exchange: file('a', '%PDF-1.7 new') });
    expect($('.pdf-pages')).toBeNull();
    expect(viewers[0].ended).toBe(true);
    await click('Show pages of a.pdf');
    expect(viewers[1].text).toBe('%PDF-1.7 new');
    await act(async () => { root.querySelectorAll<HTMLElement>('[role="row"], [role="option"]').forEach((r) => { if (r.textContent!.includes('b.pdf')) r.click(); }); await tick(); });
    button('Show pages of b.pdf');
    expect(viewers[1].ended).toBe(true);
    expect($('.pdf-pages')).toBeNull();
  });

  it('a page that comes late does not replace the one asked for since', async () => {
    let go!: () => void;
    await show(file('a', '%PDF-1.7 a'));
    await click('Show pages of a.pdf');
    await click('Next page');
    doc.hold.set(1, new Promise((r) => { go = r; }));
    await click('Previous page');
    expect($('.pdf-pages')!.getAttribute('aria-busy')).toBe('true');
    expect(text()).toContain('Drawing the page…');
    await click('Next page');
    expect(page()).toBe('Page 2 of a.pdf');
    await settled(go);
    expect(page()).toBe('Page 2 of a.pdf');
    expect($('.pdf-pages')!.getAttribute('aria-busy')).toBe('false');
  });
});

describe('loading the library', () => {
  it('two scripts next to webview.js, with its nonce, when a PDF is opened; tried again after a failure', async () => {
    const own = Object.assign(document.createElement('script'), { nonce: 'N0nce' });
    Object.defineProperty(own, 'src', { value: 'https://files.example/dist/webview/webview.js' });
    Object.defineProperty(document, 'currentScript', { value: own, configurable: true });
    const added: { src: string; nonce: string }[] = [];
    let works = false;
    const append = vi.spyOn(document.head, 'append').mockImplementation((s) => {
      const script = s as HTMLScriptElement;
      added.push({ src: script.src, nonce: script.nonce ?? '' });
      setTimeout(() => (works ? script.onload!(new Event('load')) : (script.onerror as () => void)()));
    });
    try {
      vi.resetModules();
      const real = await vi.importActual<typeof import('../src/pdf')>('../src/pdf');
      expect(added).toEqual([]);
      const said = () => new real.PdfViewer(new Uint8Array()).open().then(() => '', (e) => real.pdfProblemText(e));
      expect(await said()).toBe("The PDF viewer couldn't be loaded. Close this panel, open it again and retry.");
      expect(added).toEqual([{ src: 'https://files.example/dist/webview/pdf.js', nonce: 'N0nce' }]);
      works = true;
      await said();
      expect(added.slice(1).map((a) => a.src)).toEqual(['pdf.js', 'pdf.worker.js'].map((f) => `https://files.example/dist/webview/${f}`));
    } finally {
      append.mockRestore();
      delete (document as { currentScript?: unknown }).currentScript;
    }
  });
});
