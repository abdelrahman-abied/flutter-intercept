/** A browser's canvas for a worker, as far as pdf.js and pdfMeter.ts use it: transforms and styles are real, nothing is painted. */
/* eslint-disable @typescript-eslint/no-explicit-any */
export function fakeCanvas(scope: any, called: (name: string, args: unknown[], canvas: any) => void): void {
  class Matrix {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
    constructor(m?: number[] | Matrix) { if (m) [this.a, this.b, this.c, this.d, this.e, this.f] = Array.isArray(m) ? m : [m.a, m.b, m.c, m.d, m.e, m.f]; }
    multiplySelf(m: Matrix) {
      const { a, b, c, d, e, f } = this;
      return Object.assign(this, { a: a * m.a + c * m.b, b: b * m.a + d * m.b, c: a * m.c + c * m.d, d: b * m.c + d * m.d, e: a * m.e + c * m.f + e, f: b * m.e + d * m.f + f });
    }
    preMultiplySelf(m: Matrix) { return Object.assign(this, new Matrix(m).multiplySelf(this)); }
    translate(x: number, y: number) { return new Matrix(this).multiplySelf(new Matrix([1, 0, 0, 1, x, y])); }
    scale(x: number, y = x) { return new Matrix(this).multiplySelf(new Matrix([x, 0, 0, y, 0, 0])); }
    invertSelf() {
      const { a, b, c, d, e, f } = this;
      const n = a * d - b * c;
      return Object.assign(this, { a: d / n, b: -b / n, c: -c / n, d: a / n, e: (c * f - d * e) / n, f: (b * e - a * f) / n });
    }
  }
  const FRESH = { fillStyle: '#000000', strokeStyle: '#000000', globalAlpha: 1, globalCompositeOperation: 'source-over', lineWidth: 1, font: '10px sans-serif', filter: 'none', dash: [] as number[] };
  class Context {
    m = new Matrix();
    saved: unknown[] = [];
    constructor(readonly canvas: any) { Object.assign(this, FRESH); }
    save() { this.saved.push({ ...this, m: new Matrix(this.m) }); }
    restore() { const s = this.saved.pop(); if (s) Object.assign(this, s, { saved: this.saved }); }
    getTransform() { return new Matrix(this.m); }
    setTransform(...n: any[]) { this.m = new Matrix(typeof n[0] === 'number' ? n : n[0]); }
    transform(...n: number[]) { this.m.multiplySelf(new Matrix(n)); }
    translate(x: number, y: number) { this.transform(1, 0, 0, 1, x, y); }
    scale(x: number, y: number) { this.transform(x, 0, 0, y, 0, 0); }
    setLineDash(dash: number[]) { (this as any).dash = dash; }
    getLineDash() { return (this as any).dash; }
    getImageData(_x: number, _y: number, w: number, h: number) { called('getImageData', [_x, _y, w, h], this.canvas); return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; }
    createImageData(w: number, h: number) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; }
    createPattern() { return { setTransform() {} }; }
    measureText() { return { width: 1 }; }
  }
  for (const name of ['fill', 'stroke', 'clip', 'fillRect', 'clearRect', 'drawImage', 'putImageData', 'fillText', 'strokeText', 'beginPath', 'rect', 'reset']) {
    (Context.prototype as any)[name] = function (this: Context, ...args: unknown[]) { called(name, args, this.canvas); };
  }
  scope.DOMMatrix = Matrix;
  scope.OffscreenCanvasRenderingContext2D = Context;
  scope.Path2D = class { moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {} rect() {} closePath() {} addPath() {} };
  scope.OffscreenCanvas = class {
    size = [0, 0];
    context?: Context;
    constructor(w: number, h: number) { this.size = [w, h]; }
    get width() { return this.size[0]; }
    set width(v) { this.size[0] = v; }
    get height() { return this.size[1]; }
    set height(v) { this.size[1] = v; }
    getContext() { return (this.context ??= new Context(this)); }
    transferToImageBitmap() { return new MessageChannel().port1; } // can be sent and closed, as a picture
  };
}
