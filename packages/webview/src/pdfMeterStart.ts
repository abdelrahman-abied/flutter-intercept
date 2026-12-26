// CONTRACTS §26.8: the limits of the drawing worker, in place before pdf.js runs (pdfRenderer.ts).
import { install, PaintMeter } from './pdfMeter';

const meter = new PaintMeter(() => {
  (postMessage as (message: unknown) => void)({ fiPdf: 'too-big' });
  throw new RangeError('over the limit');
});
install(globalThis, meter);
// Before the library's own listener.
addEventListener('message', (e) => {
  if ((e.data as { action?: string } | null)?.action === 'InitializeGraphics') meter.nextPage();
});
