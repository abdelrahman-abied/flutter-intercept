// CONTRACTS §26.8: the drawing worker, the second source in dist/pdf.worker.js. pdf.js draws in it on canvases of its own and
// sends the finished page, so painting never blocks the panel and ends with the worker. The meter has to come first.
import './pdfMeterStart';
import 'pdfjs-dist/legacy/build/pdf.renderer.mjs';
