// CONTRACTS §26.8: the pages of a PDF body, one at a time. The library and every limit are in pdf.ts.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { PDF_LIMITS, PDF_MISSING_TEXT, type PdfMissing, type PdfPage, PdfProblem, pdfProblemText, PdfViewer } from './pdf';
import './pdfPages.css';

/** A canvas keeps its memory (up to 64 MB) until it is collected: a page that is gone gives it back now. */
function release(page: PdfPage | undefined): void {
  if (page) page.canvas.width = page.canvas.height = 0;
}

/** Mounted for one document: give it another `key` for another one. */
export function PdfPages({ bytes, name }: { bytes: () => Uint8Array | undefined; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const open = useRef<{ viewer: PdfViewer; ready: Promise<void> }>();
  const next = useRef<PdfPage>();
  /** Pages that ended their worker or are damaged: not tried again. */
  const bad = useRef(new Map<number, PdfProblem>());
  const [size, setSize] = useState({ count: 0, total: 0 });
  const [at, setAt] = useState(1);
  const [page, setPage] = useState<PdfPage>();
  const [problem, setProblem] = useState<PdfProblem>();
  const [missing, setMissing] = useState<ReadonlySet<PdfMissing>>(new Set());

  useEffect(() => () => { open.current?.viewer.end(); release(next.current); }, []);

  useEffect(() => {
    let on = true;
    const width = box.current?.clientWidth ?? 0;
    const draw = async (n: number): Promise<PdfPage> => {
      const known = bad.current.get(n);
      if (known) throw known;
      // A page over a limit ends the worker: the other pages get a new one.
      if (!open.current || open.current.viewer.ended) {
        const viewer = new PdfViewer(bytes() ?? new Uint8Array());
        open.current = { viewer, ready: viewer.open() };
      }
      const { viewer, ready } = open.current;
      await ready;
      if (on) setSize({ count: viewer.pages, total: viewer.total });
      if (n > viewer.pages) throw new PdfProblem('damaged', n);
      try {
        const drawn = await viewer.draw(n, width);
        if (on) setMissing((old) => new Set([...old, ...viewer.missing]));
        return drawn;
      } catch (e) {
        if (e instanceof PdfProblem && e.page === n) bad.current.set(n, e);
        throw e;
      }
    };
    const say = (e: unknown) => { if (on && e instanceof PdfProblem) setProblem(e); };
    const ready = next.current;
    next.current = undefined;
    setProblem(undefined);
    if (ready && ready.n !== at) release(ready);
    (ready?.n === at ? Promise.resolve(ready) : draw(at)).then((p) => {
      if (!on) return;
      setPage(p);
      // The next page is ready before it is asked for; what is wrong with it is said when it is.
      if (at < open.current!.viewer.pages) draw(at + 1).then((n) => { if (on) next.current = n; }, () => {});
    }).catch(say);
    return () => { on = false; };
  }, [at]);

  useLayoutEffect(() => {
    if (!page) return undefined;
    holder.current?.replaceChildren(page.canvas);
    page.canvas.style.width = `${page.width}px`;
    page.canvas.setAttribute('role', 'img');
    page.canvas.setAttribute('aria-label', `Page ${page.n} of ${name}`);
    return () => release(page);
  }, [page]);

  const { count, total } = size;
  const waiting = !problem && page?.n !== at;
  const go = (n: number) => { if (Number.isInteger(n) && n >= 1 && n <= count) setAt(n); };
  return (
    <div ref={box} class="pdf-pages" role="group" aria-label={`Pages of ${name}`} aria-busy={waiting}>
      <div class="pdf-nav">
        {count > 0 && (
          <>
            <button type="button" class="btn btn-secondary" disabled={at <= 1} onClick={() => go(at - 1)}>Previous page</button>
            <button type="button" class="btn btn-secondary" disabled={at >= count} onClick={() => go(at + 1)}>Next page</button>
            <label>
              Page
              <input type="number" min={1} max={count} value={at} disabled={count === 1}
                onChange={(e) => { const n = Number(e.currentTarget.value); e.currentTarget.value = String(at); go(n); }} />
              of {total.toLocaleString('en-US')}
            </label>
          </>
        )}
        <span role="status" class="muted">{waiting && <span class="pdf-late">{count ? 'Drawing the page…' : 'Opening the PDF…'}</span>}</span>
      </div>
      <div role="status">{problem && <div class="msg warn">{pdfProblemText(problem)}</div>}</div>
      {total > count && <div class="hint">Only the first {PDF_LIMITS.pages} pages can be shown here.</div>}
      {[...missing].map((m) => <div key={m} class="hint" role="note">{PDF_MISSING_TEXT[m]}</div>)}
      <div ref={holder} class={`pdf-page${waiting ? ' waiting' : ''}`} hidden={!page || (!!problem && page.n !== at)} />
    </div>
  );
}
