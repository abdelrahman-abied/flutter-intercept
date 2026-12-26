/**
 * CONTRACTS §26.8: the pages of a PDF, drawn by pdf.js. Its two files are loaded when the first PDF is shown (pdfBuild.mjs).
 * A PDF comes from traffic and is hostile: it is read in a worker without a network, nothing in it runs, and every limit
 * below ends that worker. Only drawing happens here, on a canvas; no links, forms or annotations.
 */
import type { getDocument, GlobalWorkerOptions, PDFDocumentProxy, PDFWorker } from 'pdfjs-dist';

export const PDF_LIMITS = {
  pages: 200,
  /** Per page. A bigger page is drawn smaller. */
  pixels: 16_000_000,
  /** Browsers refuse longer canvases. */
  side: 16_384,
  /** For opening, and for each page. */
  pageMs: 10_000,
  /**
   * Drawing steps of one page. 3 KB can ask for billions of them, which are kept in memory here (about 1 KB each), and one
   * path with millions of points stops the panel while it is drawn.
   */
  steps: 500_000,
  /** One picture inside a page: A4 at 600 dpi has 35 million. pdfBuild.mjs has the limits for its mask and for all of a page. */
  picturePixels: 40_000_000,
} as const;

/** 1 PDF point is 4/3 CSS pixels. */
const POINT = 4 / 3;

export type PdfReason = 'damaged' | 'password' | 'slow' | 'complex' | 'unavailable';

/** Why pages can't be drawn. `page` is absent while the document is opened. */
export class PdfProblem extends Error {
  constructor(readonly reason: PdfReason, readonly page?: number) {
    super(reason);
  }
}

/** `draw()` was asked for another page meanwhile. */
export const GIVEN_UP = new Error('given up');

/** What the drawn pages lack, so that nothing is left out without a word. */
export type PdfMissing = 'text' | 'pictures' | 'fields';

export interface PdfPage {
  n: number;
  canvas: HTMLCanvasElement;
  /** CSS pixels. */
  width: number;
}

// ---------------------------------------------------------------- the library

export interface PdfLibrary { getDocument: typeof getDocument; GlobalWorkerOptions: typeof GlobalWorkerOptions; PDFWorker: typeof PDFWorker }

const globals = globalThis as { __FI_PDF__?: PdfLibrary; __FI_PDF_WORKER__?: string; __FI_PDF_RENDERER__?: string };

/** The running webview.js: pdf.js is next to it, and the page's CSP wants the same nonce on its script. */
const self = typeof document === 'undefined' ? null : (document.currentScript as HTMLScriptElement | null);

function loadScript(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!self?.src) return reject(new PdfProblem('unavailable'));
    const s = document.createElement('script');
    s.nonce = self.nonce;
    s.src = new URL(name, self.src).href;
    s.onload = () => { s.remove(); resolve(); };
    s.onerror = () => { s.remove(); reject(new PdfProblem('unavailable')); };
    document.head.append(s);
  });
}

interface Loaded { lib: PdfLibrary; reader: string; drawer: string }
let loading: Promise<Loaded> | undefined;

function load(): Promise<Loaded> {
  loading ??= (async () => {
    if (!globals.__FI_PDF__) await loadScript('pdf.js');
    if (!globals.__FI_PDF_WORKER__) await loadScript('pdf.worker.js');
    const lib = globals.__FI_PDF__;
    const { __FI_PDF_WORKER__: reads, __FI_PDF_RENDERER__: draws } = globals;
    if (!lib || !reads || !draws) throw new PdfProblem('unavailable');
    // Blobs: a VS Code webview can't start a worker from the origin of its files, and these inherit the page's CSP.
    const url = (source: string) => URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const loaded = { lib, reader: url(reads), drawer: url(draws) };
    delete globals.__FI_PDF_WORKER__; // 1.5 MB; the blobs have them now
    delete globals.__FI_PDF_RENDERER__;
    return loaded;
  })();
  loading.catch(() => { loading = undefined; }); // the next click tries again
  return loading;
}

// ---------------------------------------------------------------- one document

/** Steps in a part of a page's drawing list: one each, and what the longer ones hold (points of a path, letters). */
export function stepsIn(chunk: unknown): number {
  const { fnArray, argsArray } = (chunk ?? {}) as { fnArray?: unknown; argsArray?: unknown };
  if (!Array.isArray(fnArray) || !Array.isArray(argsArray)) return 0;
  let n = fnArray.length;
  for (const args of argsArray) if (Array.isArray(args)) for (const a of args) n += held(a) + (Array.isArray(a) ? held(a[0]) : 0);
  return n;
}
const held = (a: unknown): number => Math.floor(ArrayBuffer.isView(a) ? a.byteLength / 32 : Array.isArray(a) ? a.length / 2 : 0);

/** A message of the worker: a part of a page's drawing list, or one that pdfBuild.mjs added to the library. */
interface WorkerMsg { fiPdf?: 'too-big' | 'picture'; chunk?: unknown }

/** One open PDF with its own worker. `end()` when it is no longer on screen; every problem except a damaged page ends it too. */
export class PdfViewer {
  /** Pages that can be shown. */
  pages = 0;
  /** Pages it says it has. */
  total = 0;
  readonly missing = new Set<PdfMissing>();
  private over?: PdfProblem;
  private readonly stopped: Promise<never>;
  private stopNow!: (e: PdfProblem) => void;
  /** One reads the file, one draws. */
  private ports: Worker[] = [];
  private task?: ReturnType<typeof getDocument>;
  private doc?: PDFDocumentProxy;
  private job?: { n: number; done: Promise<PdfPage>; cancel: () => void };
  private steps = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.stopped = new Promise((_, reject) => { this.stopNow = reject; });
    this.stopped.catch(() => {}); // nobody may be waiting
  }

  get ended(): boolean {
    return !!this.over;
  }

  async open(): Promise<void> {
    const { lib, reader, drawer } = await load();
    if (this.over) throw this.over;
    try {
      await this.limited(undefined, async () => {
        this.ports = [reader, drawer].map((url) => new Worker(url));
        for (const port of this.ports) {
          port.addEventListener('message', (e) => this.watch(e.data as WorkerMsg));
          port.addEventListener('error', () => this.stop(new PdfProblem('unavailable')));
        }
        lib.GlobalWorkerOptions.rendererPorts = [this.ports[1]] as never;
        const missing = this.missing;
        this.task = lib.getDocument({
          data: this.bytes,
          worker: new lib.PDFWorker({ port: this.ports[0] as never, verbosity: 0 }),
          verbosity: 0, // errors only: a broken PDF would fill the console
          enableXfa: false,
          disableFontFace: true, // letters are drawn as paths: no font of a PDF is installed in the page
          useSystemFonts: false,
          useWorkerFetch: false, // the worker asks here for character maps, fonts and WebAssembly decoders: there are none
          BinaryDataFactory: class {
            async fetch({ kind, filename }: { kind: string; filename: string }): Promise<never> {
              if (kind === 'cMapUrl') missing.add('text');
              else if (/^(openjpeg|jbig2)/.test(filename)) missing.add('pictures');
              throw new Error('not included');
            }
          },
          isOffscreenCanvasSupported: false,
          isImageDecoderSupported: false, // the browser's own decoders have no limit
          maxImageSize: PDF_LIMITS.picturePixels,
        });
        this.doc = await this.task.promise;
      });
    } catch (e) {
      const problem = e instanceof PdfProblem ? e : new PdfProblem((e as Error)?.name === 'PasswordException' ? 'password' : 'damaged');
      this.stop(problem);
      throw problem;
    }
    this.total = this.doc!.numPages;
    this.pages = Math.min(this.total, PDF_LIMITS.pages);
  }

  /** Draws page `n` to fit `width` CSS pixels. One page at a time: another one that is still being drawn is given up. */
  draw(n: number, width: number): Promise<PdfPage> {
    if (this.over || !this.doc) return Promise.reject(this.over ?? new PdfProblem('damaged'));
    if (this.job?.n === n) return this.job.done;
    this.job?.cancel();
    let task: { cancel(): void } | undefined;
    let giveUp!: () => void;
    const given = new Promise<never>((_, reject) => { giveUp = () => reject(GIVEN_UP); });
    given.catch(() => {});
    const doc = this.doc;
    const work = async (): Promise<PdfPage> => {
      const page = await Promise.race([doc.getPage(n), given]);
      const one = page.getViewport({ scale: 1 });
      const css = Math.min(POINT, width > 0 ? width / one.width : POINT); // never wider than the pane, never blown up
      const scale = Math.min(css * (globalThis.devicePixelRatio || 1), Math.sqrt(PDF_LIMITS.pixels / (one.width * one.height)),
        PDF_LIMITS.side / Math.max(one.width, one.height));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const render = page.render({ canvas, viewport, annotationMode: 0 }); // 0: none
      task = render;
      await render.promise;
      const notes = await page.getAnnotations();
      if (notes.some((a: { subtype?: string }) => a.subtype !== 'Link' && a.subtype !== 'Popup')) this.missing.add('fields');
      page.cleanup();
      return { n, canvas, width: one.width * css };
    };
    const done = this.limited(n, () => Promise.race([work(), given])).catch((e) => { throw e === GIVEN_UP || e instanceof PdfProblem ? e : new PdfProblem('damaged', n); });
    const job = { n, done, cancel: () => { giveUp(); task?.cancel(); } };
    this.job = job;
    const after = () => { if (this.job === job) this.job = undefined; };
    done.then(after, after);
    return done;
  }

  end(): void {
    this.stop(new PdfProblem('unavailable'));
  }

  private async limited<T>(page: number | undefined, work: () => Promise<T>): Promise<T> {
    this.steps = 0;
    const timer = setTimeout(() => this.stop(new PdfProblem('slow', page)), PDF_LIMITS.pageMs);
    try {
      return await Promise.race([work(), this.stopped]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Listens next to the library: what a page costs here is known before it is drawn. */
  private watch(msg: WorkerMsg): void {
    if (msg.fiPdf === 'picture') {
      this.missing.add('pictures');
      return;
    }
    this.steps += stepsIn(msg.chunk);
    if (msg.fiPdf || this.steps > PDF_LIMITS.steps) this.stop(new PdfProblem('complex', this.job?.n));
  }

  private stop(problem: PdfProblem): void {
    if (this.over) return;
    this.over = problem;
    this.stopNow(problem); // before the job is given up: whoever waits gets the reason
    this.job?.cancel();
    // The library's own clean-up waits for an answer of the worker; it takes its helpers out of the page.
    this.task?.destroy().catch(() => {});
    setTimeout(() => this.ports.forEach((p) => p.terminate()), problem.reason === 'slow' || problem.reason === 'complex' ? 0 : 500);
  }
}

// ---------------------------------------------------------------- words

export function pdfProblemText({ reason, page }: PdfProblem): string {
  const what = page ? `Page ${page.toLocaleString('en-US')}` : 'This PDF';
  switch (reason) {
    case 'damaged': return page ? `${what} is damaged and can't be drawn.` : "This PDF is damaged: its pages can't be drawn.";
    case 'password': return "This PDF is protected by a password: its pages can't be drawn here.";
    case 'slow': return `${what} took longer than 10 seconds to ${page ? 'draw' : 'open'}, so it was stopped.`;
    case 'complex': return `${what} is too complex to show here, so it was stopped.`;
    case 'unavailable': return "The PDF viewer couldn't be loaded. Close this panel, open it again and retry.";
  }
}

export const PDF_MISSING_TEXT: Record<PdfMissing, string> = {
  text: 'Some text isn’t shown: its font needs a character map that isn’t included here (some Chinese, Japanese and Korean fonts).',
  pictures: 'Some pictures aren’t shown: JPEG 2000, JBIG2, fax and very large ones can’t be drawn here.',
  fields: 'Form fields and comments aren’t shown.',
};
