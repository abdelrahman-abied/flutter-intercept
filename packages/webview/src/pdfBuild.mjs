/**
 * CONTRACTS §26.8: pdfjs-dist as two files of their own, loaded when someone asks for the pages of a PDF.
 *   pdf.js            the library's page side (src/pdfLibrary.ts)
 *   pdf.worker.js     two sources as strings: the worker that reads the file and the one that draws (src/pdfRenderer.ts). pdf.ts
 *                     starts them from blobs, because a VS Code webview can't start a worker from another origin. They inherit
 *                     the page's CSP, so they can't reach the network.
 *   pdf.LICENSE.txt   the licenses, for both hosts' packages
 */
import * as esbuild from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const library = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));

/** Both scripts together. */
export const PDF_BUDGET = 2_000_000;
/** One stream of a PDF, unpacked: 3 KB of nested compression can hold gigabytes. */
export const PDF_STREAM_MAX = 128 * 1024 * 1024;
/** Pixels of one picture or its mask (as PDF_LIMITS.picturePixels), and of all pictures of a page: 4 bytes each. */
export const PDF_PICTURE_MAX = 40_000_000;
export const PDF_PICTURES_MAX = 100_000_000;

/**
 * The library has no limit for unpacked data, all pictures of a page or their masks, and leaves out big pictures without a
 * word. Each text must be there exactly once: a new version of the library that changed them fails the build instead of
 * losing the limit. pdf.ts listens for `fiPdf`.
 */
const TOO_BIG = `{ self.postMessage({ fiPdf: 'too-big' }); throw new RangeError('over the limit'); }`;
const NO_PICTURE = `self.postMessage({ fiPdf: 'picture' });`;
const PATCHES = [
  ['  ensureBuffer(requested) {\n    const buffer = this.buffer;', `  ensureBuffer(requested) {\n    if (requested > ${PDF_STREAM_MAX}) ${TOO_BIG}\n    const buffer = this.buffer;`],
  // In pieces: a browser unpacks all of one write before the first byte can be read, and counted.
  ['      writer.write(bytes).catch(() => {});\n      writer.close().catch(() => {});',
    '      (async () => { for (let i = 0; i < bytes.length; i += 32768) await writer.write(bytes.subarray(i, i + 32768)); await writer.close(); })().catch(() => {});'],
  ['        totalLength += chunk.byteLength;\n      }\n      if (chunks.length === 1) {', `        totalLength += chunk.byteLength;\n        if (totalLength > ${PDF_STREAM_MAX}) ${TOO_BIG}\n      }\n      if (chunks.length === 1) {`],
  ['      const msg = "Image exceeded maximum allowed size and was removed.";', `      ${NO_PICTURE}\n      const msg = "Image exceeded maximum allowed size and was removed.";`],
  ['    if (maxImageSize !== -1 && w * h > maxImageSize) {', `    if (w * h <= maxImageSize && (this.fiPixels = (this.fiPixels ?? 0) + Math.abs(w * h)) > ${PDF_PICTURES_MAX}) ${TOO_BIG}\n    if (maxImageSize !== -1 && w * h > maxImageSize) {`],
  ['    this.width = width;\n    this.height = height;\n    this.interpolate =', `    if (width * height > ${PDF_PICTURE_MAX}) { ${NO_PICTURE} throw new RangeError('over the limit'); }\n    this.width = width;\n    this.height = height;\n    this.interpolate =`],
];

/**
 * Comments and form fields aren't drawn, only mentioned (pdf.ts), but the library reads all of them before it draws and copies
 * the text of each: 3 000 that share one text of 1 MB took 4 GB. So it finds none, and the question what a page has is
 * answered from their types.
 */
PATCHES.push(
  ['  get _parsedAnnotations() {\n    const promise = this.pdfManager', '  get _parsedAnnotations() {\n    const promise = true ? Promise.resolve([]) : this.pdfManager'],
  ['  async getAnnotationsData(handler, task, intent) {\n    const annotations = await this._parsedAnnotations;', `  async getAnnotationsData(handler, task, intent) {
    const HIDDEN = 2 | 32;
    for (const ref of this.annotations.slice(0, 5000)) {
      const one = await this.xref.fetchIfRefAsync(ref).catch(() => null);
      const subtype = one instanceof Dict && !(one.get("F") & HIDDEN) && one.get("Subtype")?.name;
      if (subtype && subtype !== "Link" && subtype !== "Popup") return [{ subtype }];
    }
    const annotations = [];`],
);

/** Pages are drawn in the drawing worker (pdfRenderer.ts) or not at all: the library would go on in the panel without a word. */
const PAGE_PATCHES = [
  ['  const disableWorkerRendering = src.disableWorkerRendering === true || !isOffscreenCanvasSupported || ownerDocument !== globalThis.document || !!styleElement || !RendererWorker.isAvailable;', '  const disableWorkerRendering = false;'],
  ['    if (!this.#rendererTask) {\n      const {\n        viewport,\n        transform,', '    if (!this.#rendererTask) {\n      throw new Error("no drawing worker");\n      const {\n        viewport,\n        transform,'],
  // A picture is handed on to the drawing worker instead of being kept here as well: 120 MB for a big one.
  ['      if (objectHandler.resolveObject(id, pageProxyId, type, imageData)) {', '      const { ref, dataLen } = imageData ?? {};\n      if (objectHandler.resolveObject(id, pageProxyId, type, type === "Image" ? { ref, dataLen } : imageData)) {'],
  ['      this.#messageHandler?.send(action, data);\n    } catch (reason) {', '      this.#messageHandler?.send(action, data, action === "obj" && data[2] === "Image" && data[3]?.data?.buffer ? [data[3].data.buffer] : undefined);\n    } catch (reason) {'],
  ['          rendererWorker?.sendCommonObj(id, "Image", this.commonObjs.get(id));', '          rendererWorker?.sendCommonObj(id, type, exportedData);'],
];

function patched(source, patches) {
  let out = source;
  for (const [from, to] of patches) {
    const parts = out.split(from);
    if (parts.length !== 2) throw new Error(`pdfjs-dist changed: found ${parts.length - 1} times instead of once:\n${from}`);
    out = parts.join(to);
  }
  return out;
}

const limits = {
  name: 'pdf-limits',
  setup(build) {
    build.onLoad({ filter: /[\\/]pdf\.worker\.mjs$/ }, ({ path }) => ({ contents: patched(readFileSync(path, 'utf8'), PATCHES), loader: 'js' }));
    build.onLoad({ filter: /[\\/]pdf\.mjs$/ }, ({ path }) => ({ contents: patched(readFileSync(path, 'utf8'), PAGE_PATCHES), loader: 'js' }));
  },
};

/** The one function that the library's build for older browsers still expects from them (Chromium 119). */
const WITH_RESOLVERS = 'Promise.withResolvers??=function(){let a,b;const promise=new this((c,d)=>{a=c;b=d});return{promise,resolve:a,reject:b}};';

const options = {
  bundle: true,
  write: false,
  minify: true,
  format: 'iife',
  target: ['chrome114'], // as webview.js
  define: { 'import.meta.url': '""' }, // only used in Node and for WebAssembly files, which are never loaded
  legalComments: 'none', // in pdf.LICENSE.txt
  banner: { js: WITH_RESOLVERS },
  logLevel: 'warning',
};

function licenses() {
  const { version } = JSON.parse(readFileSync(join(library, 'package.json'), 'utf8'));
  const read = (f) => readFileSync(join(library, f), 'utf8').trim();
  const coreJs = /copyright: '([^']+)',\n\s*license: 'https:\/\/github\.com\/zloirock\/core-js/.exec(readFileSync(join(library, 'legacy/build/pdf.mjs'), 'utf8'));
  if (!coreJs) throw new Error('pdfjs-dist changed: the core-js copyright line was not found');
  const line = '\n\n' + '-'.repeat(80) + '\n\n';
  return [
    `pdf.js and pdf.worker.js contain pdfjs-dist ${version} (https://github.com/mozilla/pdf.js), Copyright Mozilla Foundation,\n`
      + 'under the Apache License 2.0 below. Changed: bundled and minified; the workers limit the size of unpacked data, of\n'
      + 'pictures and of painting, and report pictures they leave out; pages are only drawn in a worker.',
    read('LICENSE'),
    `Both files contain core-js (https://github.com/zloirock/core-js), under the MIT License.\n${coreJs[1]}\n\n${MIT}`,
    `pdf.worker.js contains the JavaScript part of these decoders:\n\n${['JBIG2', 'OPENJPEG', 'QCMS'].map((n) => read(`wasm/LICENSE_PDFJS_${n}`)).join(line)}`,
  ].join(line) + '\n';
}

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`;

/** Writes the three files to `outdir`; throws when the scripts are over the budget. Returns their bytes. */
export async function buildPdf(outdir) {
  const [page, reader, drawer] = await Promise.all([join(here, 'pdfLibrary.ts'), join(library, 'legacy/build/pdf.worker.mjs'), join(here, 'pdfRenderer.ts')]
    .map(async (entry) => (await esbuild.build({ ...options, entryPoints: [entry], plugins: [limits] })).outputFiles[0].text));
  const files = {
    'pdf.js': page,
    'pdf.worker.js': `globalThis.__FI_PDF_WORKER__=${JSON.stringify(reader)};\nglobalThis.__FI_PDF_RENDERER__=${JSON.stringify(drawer)};\n`,
  };
  const bytes = Object.values(files).reduce((n, text) => n + Buffer.byteLength(text), 0);
  if (bytes > PDF_BUDGET) throw new Error(`pdf.js + pdf.worker.js are ${bytes} bytes, over the ${PDF_BUDGET} budget (CONTRACTS §26.8)`);
  mkdirSync(outdir, { recursive: true });
  for (const [name, text] of Object.entries({ ...files, 'pdf.LICENSE.txt': licenses() })) writeFileSync(join(outdir, name), text);
  return bytes;
}
