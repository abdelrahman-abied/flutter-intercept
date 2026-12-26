// @vitest-environment happy-dom
/**
 * CONTRACTS §26.8: pdf.ts with the files that pdfBuild.mjs makes from the real library, its workers in real threads. Only
 * the canvas is a stand-in: it tells what is drawn on it.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker as Thread } from 'node:worker_threads';
import { deflateSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GIVEN_UP, PDF_LIMITS, PdfProblem, pdfProblemText, PdfViewer, stepsIn } from '../src/pdf';
import { fakeCanvas } from './pdf-canvas';
import { encrypted, formsBomb, japanese, manyPages, onePage, packed, pdf, pictures, stream, TEXT } from './pdf-files';
import { TIME_SCALE } from './time-scale';

const dir = mkdtempSync(join(tmpdir(), 'fi-pdf-'));
let bytes = 0;
let budget = 0;
/** By their blob's address. */
const sources = new Map<string, string>();
const threads = new Set<Thread>();
/** In the drawing worker, and on the panel's own thread. */
const drawn: string[] = [];
const onPanel: string[] = [];

/** A browser's Worker, as far as the library uses it. Without `process` the library takes the thread for one. */
const SHIM = `const { parentPort } = require('node:worker_threads'); const on = new Map();
globalThis.self = globalThis; self.onmessage = null; self.postMessage = (m, t) => parentPort.postMessage(m, t);
self.addEventListener = (k, f, o) => { const g = (data) => f({ data }); on.set(f, g); if (k === 'message') parentPort.on('message', g); };
self.removeEventListener = (k, f) => parentPort.off('message', on.get(f)); globalThis.process = undefined;
(${fakeCanvas.toString()})(globalThis, (name, args) => parentPort.postMessage({ fiDrawn: name === 'fillText' ? 'fillText ' + args[0] : name }));
parentPort.on('message', (m) => { if (m === 'no canvas') globalThis.OffscreenCanvas = class { constructor() { throw new Error(m); } }; });\n`;
class ThreadWorker {
  private readonly thread: Thread;
  constructor(url: string) {
    this.thread = new Thread(SHIM + sources.get(url)!, { eval: true });
    this.thread.on('message', (m: { fiDrawn?: string }) => { if (m?.fiDrawn) drawn.push(m.fiDrawn); });
    threads.add(this.thread); this.thread.once('exit', () => threads.delete(this.thread));
  }
  addEventListener(kind: string, f: (e: { data: unknown }) => void, options?: { signal?: AbortSignal }) {
    const g = (data: unknown) => f({ data, preventDefault() {} } as never);
    this.thread.on(kind, g);
    options?.signal?.addEventListener('abort', () => this.thread.off(kind, g));
  }
  removeEventListener() {}
  postMessage(m: unknown, transfer?: never[]) { this.thread.postMessage(m, transfer); }
  terminate() { void this.thread.terminate(); }
}

function context(canvas: HTMLCanvasElement) {
  return new Proxy({ canvas } as Record<string | symbol, unknown>, {
    get: (o, k) => (k in o ? o[k] : () => { onPanel.push(String(k)); }),
    set: (o, k, v) => { o[k] = v; return true; },
  });
}

beforeAll(async () => {
  const build = '../src/pdfBuild.mjs'; // plain JavaScript, without types
  const { buildPdf, PDF_BUDGET } = await import(/* @vite-ignore */ build);
  budget = PDF_BUDGET;
  bytes = await buildPdf(dir);
  vi.stubGlobal('Worker', ThreadWorker);
  vi.stubGlobal('Blob', class { constructor(readonly parts: string[]) {} });
  URL.createObjectURL = (b) => { const url = `blob:${sources.size}`; sources.set(url, (b as unknown as { parts: string[] }).parts[0]); return url; };
  (HTMLCanvasElement.prototype as { getContext: unknown }).getContext = function (this: HTMLCanvasElement) { return context(this); };
  new Function('process', readFileSync(join(dir, 'pdf.js'), 'utf8'))(undefined);
  new Function(readFileSync(join(dir, 'pdf.worker.js'), 'utf8'))();
}, 60_000);
afterEach(() => { vi.useRealTimers(); for (const t of threads) void t.terminate(); drawn.length = onPanel.length = 0; });
afterAll(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

const TALL = '0 0 600 12000';
const STATES = '/ExtGState << /G << /ca 0.5 >> /M << /BM /Luminosity /ca 0.5 >> >>';
/** Transparency groups that draw each other, each as large as the page. */
const nested = (n: number) => onePage(stream('/G gs /X Do'), { box: TALL, resources: `${STATES} /XObject << /X 6 0 R >>`,
  more: Array.from({ length: n }, (_, i) => stream(i === n - 1 ? '1 0 0 rg 0 0 600 12000 re f' : '/G gs /X Do',
    `/Type /XObject /Subtype /Form /BBox [${TALL}] /Group << /S /Transparency /I true >> /Resources << ${STATES} /XObject << /X ${Math.min(i + 7, n + 5)} 0 R >> >>`)) });

const latin1 = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
async function open(text: string): Promise<PdfViewer> {
  const v = new PdfViewer(latin1(text));
  await v.open();
  return v;
}
/** The words for what went wrong. */
const problem = (p: Promise<unknown>) => p.then(() => 'none', (e) => (e instanceof PdfProblem ? pdfProblemText(e) : `not a problem: ${e}`));
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('the files', () => {
  it('stay under their budget and bring the license along', () => {
    expect(bytes).toBe(statSync(join(dir, 'pdf.js')).size + statSync(join(dir, 'pdf.worker.js')).size);
    expect(bytes).toBeLessThan(budget);
    expect(budget).toBe(2_000_000);
    const license = readFileSync(join(dir, 'pdf.LICENSE.txt'), 'utf8');
    expect(license).toMatch(/pdfjs-dist 6\.5\.438[\s\S]*Apache License\s+Version 2\.0[\s\S]*MIT License[\s\S]*Denis Pushkarev/);
  });

  it('hold nothing the panel’s policy would have to allow', () => {
    for (const f of ['pdf.js', 'pdf.worker.js']) expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(/\bnew Function\(|[^.\w]eval\(/);
  });
});

describe('PdfViewer', () => {
  it('draws a page to fit, with its text', async () => {
    const v = await open(onePage(stream(TEXT)));
    expect([v.pages, v.total]).toEqual([1, 1]);
    const wide = await v.draw(1, 5000);
    expect([wide.n, wide.width, wide.canvas.width, wide.canvas.height]).toEqual([1, 400, 400, 266]); // never larger than printed
    expect(drawn.filter((d) => d.startsWith('fillText')).length).toBe('Invoice 1042'.length);
    const narrow = await v.draw(1, 150);
    expect([narrow.width, narrow.canvas.width]).toEqual([150, 150]);
    expect([...v.missing]).toEqual([]);
    expect([...new Set(onPanel)]).toEqual(['drawImage']); // the finished page, and nothing else
    v.end();
  });

  it('a broken, cut or empty file is damaged; one with a password says so', async () => {
    const damaged = "This PDF is damaged: its pages can't be drawn.";
    expect(await problem(open('%PDF-1.7\nnothing \u0000 obj endobj'))).toBe(damaged);
    expect(await problem(open(onePage(stream(TEXT)).slice(0, 200)))).toBe(damaged);
    expect(await problem(open(''))).toBe(damaged);
    expect(await problem(open(encrypted))).toBe("This PDF is protected by a password: its pages can't be drawn here.");
  });

  it('shows at most 200 pages', async () => {
    const v = await open(manyPages(5000));
    expect([v.pages, v.total]).toEqual([200, 5000]);
    expect((await v.draw(200, 300)).n).toBe(200);
    v.end();
  });

  it('a huge page is drawn smaller: at most 16 megapixels, no side over 16 384', async () => {
    vi.stubGlobal('devicePixelRatio', 100);
    const square = await open(onePage(stream(TEXT), { box: '0 0 200000 200000' }));
    const { canvas } = await square.draw(1, 5000);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(PDF_LIMITS.pixels);
    expect(canvas.width).toBeGreaterThan(3900);
    const strip = await open(onePage(stream(TEXT), { box: '0 0 3 200000' }));
    expect((await strip.draw(1, 5000)).canvas.height).toBe(PDF_LIMITS.side);
    vi.stubGlobal('devicePixelRatio', 1);
    square.end();
    strip.end();
  });

  it('a page that would fill the memory ends the worker at once', async () => {
    const tooMuch = 'Page 1 is too complex to show here, so it was stopped.';
    for (const [name, file] of Object.entries({
      'forms that draw each other': formsBomb,
      '600 MB in 2 KB': onePage(packed(Buffer.alloc(600_000_000, 32), '', 2)),
      '20 000 blended pages': onePage(packed(Buffer.from(`/M gs 1 0 0 rg ${'0 0 600 12000 re f\n'.repeat(20_000)}`)), { box: TALL, resources: STATES }),
      '3 000 dashed lines': onePage(packed(Buffer.from(`40 w [0.01 0.01] 0 d ${'0 0 m 600 12000 l S\n'.repeat(3000)}`)), { box: TALL }),
      '300 groups inside each other': nested(300),
      '600 MB of repeated spaces': onePage(stream(deflateSync(Buffer.alloc(9_400_000, Buffer.from([0x81, 0x20])), { level: 9 }).toString('latin1'), '/Filter [/FlateDecode /RunLengthDecode]')),
      'one path with millions of points': onePage(packed(Buffer.from(`0 0 m ${'100 100 l 5 7 l '.repeat(1_500_000)}S`))),
      '40 pictures of 36 megapixels': pictures(40, 6000),
    })) {
      expect(file.length, name).toBeLessThan(100_000);
      const v = await open(file);
      const t0 = performance.now();
      expect(await problem(v.draw(1, 300)), name).toBe(tooMuch);
      expect(performance.now() - t0, name).toBeLessThan(6000 * TIME_SCALE);
      expect(v.ended, name).toBe(true);
      expect(await problem(v.draw(1, 300)), name).toBe(tooMuch); // it stays ended
    }
    await vi.waitFor(() => expect(threads.size).toBe(0));
  }, 60_000 * TIME_SCALE);

  it('a few groups inside each other are drawn', async () => {
    const v = await open(nested(3));
    expect((await v.draw(1, 600)).canvas.width).toBe(600);
    v.end();
  });

  it('each page has its own budget', async () => {
    const page = `<< /Type /Page /Parent 2 0 R /MediaBox [${TALL}] /Contents 4 0 R /Resources << ${STATES} >> >>`;
    const v = await open(pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>', page, packed(Buffer.from(`/M gs ${'0 0 600 12000 re f '.repeat(90)}`)), page]));
    expect([(await v.draw(1, 600)).n, (await v.draw(2, 600)).n]).toEqual([1, 2]);
    v.end();
  });

  it('3 000 comments that share one long text are mentioned, not read', async () => {
    const v = await open(onePage(stream(TEXT), { page: `/Annots [${'6 0 R '.repeat(3000)}]`, more: ['<< /Type /Annot /Subtype /Text /Rect [0 0 10 10] /Contents 7 0 R >>', `(${'A'.repeat(1 << 20)})`] }));
    const before = process.memoryUsage().rss;
    let most = 0;
    const watch = setInterval(() => { most = Math.max(most, process.memoryUsage().rss - before); }, 5);
    await v.draw(1, 300);
    clearInterval(watch);
    expect([...v.missing]).toEqual(['fields']);
    expect(most).toBeLessThan(400e6);
    v.end();
  });

  it('is not drawn at all without the drawing worker: never on the thread of the panel', async () => {
    const v = await open(onePage(stream(TEXT)));
    (v as unknown as { ports: ThreadWorker[] }).ports[1].postMessage('no canvas');
    expect(await problem(v.draw(1, 300))).toBe("Page 1 is damaged and can't be drawn.");
    expect(onPanel).toEqual([]);
    v.end();
    // One that breaks altogether.
    const broken = await open(onePage(stream(TEXT)));
    (broken as unknown as { ports: ThreadWorker[] }).ports[1].postMessage({ sourceName: 'x', targetName: 'renderer', action: 'unknown' });
    expect(await problem(broken.draw(1, 300))).toMatch(/^The PDF viewer couldn't be loaded/);
    expect([broken.ended, onPanel]).toEqual([true, []]);
  });

  it('a picture that is on every page is drawn on every page', async () => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /XObject << /I 5 0 R >> >> >>';
    const v = await open(pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 6 0 R 7 0 R 8 0 R] /Count 4 >>', page, stream('q 100 0 0 100 0 0 cm /I Do Q'),
      packed(Buffer.alloc(1_080_000, 90), '/Type /XObject /Subtype /Image /Width 600 /Height 600 /ColorSpace /DeviceRGB /BitsPerComponent 8'), page, page, page]));
    for (let n = 1; n <= 4; n++) {
      drawn.length = 0;
      await v.draw(n, 300);
      await vi.waitFor(() => expect(drawn, `page ${n}`).toEqual(expect.arrayContaining(['putImageData', 'drawImage'])));
    }
    v.end();
  });

  it('says what a page lacks', async () => {
    const lacks = async (file: string) => { const v = await open(file); await v.draw(1, 300); v.end(); return [...v.missing]; };
    expect(await lacks(japanese)).toEqual(['text']);
    expect(await lacks(pictures(1, 30_000))).toEqual(['pictures']); // over the limit for one picture
    expect(await lacks(pictures(1, 10, 30_000))).toEqual(['pictures']); // its mask is
    expect(await lacks(pictures(1, 10))).toEqual([]);
    const note = (kind: string, more = '') => onePage(stream(TEXT), { page: '/Annots [6 0 R]', more: [`<< /Type /Annot /Subtype ${kind} ${more} /Rect [0 0 100 100] /FT /Tx /T (name) /V (Sara) /A << /S /URI /URI (https://example.com/) >> >>`] });
    expect(await lacks(note('/Widget'))).toEqual(['fields']);
    expect(await lacks(note('/Widget', '/F 2'))).toEqual([]); // hidden
    expect(await lacks(note('/Link'))).toEqual([]);
  });

  it('a page that takes longer than 10 seconds ends the worker; so does one that never opens', async () => {
    const v = await open(manyPages(3));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The worker is gone without a word: nothing answers any more.
    for (const t of threads) void t.terminate();
    const slow = problem(v.draw(2, 300));
    await vi.advanceTimersByTimeAsync(PDF_LIMITS.pageMs - 1);
    expect(v.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await slow).toBe('Page 2 took longer than 10 seconds to draw, so it was stopped.');
    expect(v.ended).toBe(true);
  });

  it('asks for one page at a time: another one takes over', async () => {
    const v = await open(manyPages(3));
    const first = v.draw(1, 300).catch((e) => e);
    expect(v.draw(1, 300)).toBe(v.draw(1, 300)); // the same page is not drawn twice
    const second = v.draw(2, 300);
    expect(await first).toBe(GIVEN_UP);
    expect((await second).n).toBe(2);
    expect(v.ended).toBe(false);
    v.end();
  });

  it('end() stops the worker, also while it opens', async () => {
    const v = await open(onePage(stream(TEXT)));
    expect(threads.size).toBe(2); // one reads, one draws
    v.end();
    const early = new PdfViewer(latin1(onePage(stream(TEXT))));
    const opening = problem(early.open());
    early.end();
    expect(await opening).not.toBe('none');
    await vi.waitFor(() => expect(threads.size).toBe(0), { timeout: 3000 * TIME_SCALE });
    await settle(10);
  });
});

it('stepsIn: one for each step, and what long paths and texts hold', () => {
  expect(stepsIn({ fnArray: [1, 2], argsArray: [null, [1, [new Float32Array(4)], new Float32Array(4)]] })).toBe(2);
  expect(stepsIn({ fnArray: [1], argsArray: [[1, [new Float32Array(8000)], null]] })).toBe(1001);
  expect(stepsIn({ fnArray: [1], argsArray: [[Array(100).fill({})]] })).toBe(51);
  for (const odd of [undefined, null, 7, 'x', {}, { fnArray: 3, argsArray: [] }]) expect(stepsIn(odd)).toBe(0);
});
