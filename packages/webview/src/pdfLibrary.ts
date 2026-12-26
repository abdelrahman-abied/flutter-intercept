// CONTRACTS §26.8: the entry of dist/pdf.js, a file of its own that pdf.ts loads when someone asks for the pages of a PDF.
// The "legacy" build carries the newer JavaScript functions that VS Code 1.90 (Chromium 122) and older browsers lack; the only
// one it expects itself, Promise.withResolvers, comes from pdfBuild.mjs.
import { getDocument, GlobalWorkerOptions, PDFWorker } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PdfLibrary } from './pdf';

(globalThis as { __FI_PDF__?: PdfLibrary }).__FI_PDF__ = { getDocument, GlobalWorkerOptions, PDFWorker };
