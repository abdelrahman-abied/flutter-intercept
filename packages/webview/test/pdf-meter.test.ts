// CONTRACTS §26.8: what a call costs is measured before it is made. The numbers of real pages: a page of text about 10 ms, a dense map 700 ms.
import { beforeEach, describe, expect, it } from 'vitest';
import { install, PAINT_LIMITS, PaintMeter } from '../src/pdfMeter';
import { fakeCanvas } from './pdf-canvas';

type Scope = typeof globalThis;
let scope: Scope;
let meter: PaintMeter;
let calls: string[];
class Refused extends Error {}
beforeEach(() => {
  calls = [];
  scope = {} as Scope;
  fakeCanvas(scope, (name) => { calls.push(name); });
  meter = new PaintMeter(() => { throw new Refused(); });
  install(scope, meter);
});
type Ctx = OffscreenCanvasRenderingContext2D;
const page = (w = 1600, h = 2300): Ctx => { const c = new scope.OffscreenCanvas(w, h).getContext('2d')!; meter.work = 0; return c; };
const box = (x: number, y: number, w: number, h: number): Path2D => { const p = new scope.Path2D(); p.moveTo(x, y); p.lineTo(x + w, y); p.lineTo(x + w, y + h); p.lineTo(x, y + h); p.closePath(); return p; };
const zigzag = (n: number, w = 1600, h = 2300): Path2D => { const p = new scope.Path2D(); p.moveTo(0, 0); for (let i = 0; i < n; i++) p.lineTo((i * 37) % w, i % 2 ? h : 0); return p; };
/** Estimated milliseconds of `n` calls. */
const ms = (draw: (c: Ctx) => void, n = 1, c = page()): number => { for (let i = 0; i < n; i++) draw(c); return meter.work / 1e6; };
const refused = (f: () => unknown): boolean => { try { f(); return false; } catch (e) { if (!(e instanceof Refused)) throw e; return true; } };
const times = (n: number, f: () => unknown) => () => { for (let i = 0; i < n; i++) f(); };

describe('the work of a page', () => {
  it('blending, looked-up colors, dashes, curves, wide lines and the even-odd rule cost more', () => {
    const all = (c: Ctx) => c.fill(box(0, 0, 1600, 2300));
    const plain = ms(all);
    const blended = ms((c) => { c.globalCompositeOperation = 'multiply'; all(c); });
    expect(blended).toBeGreaterThan(plain * 2);
    expect(ms((c) => { c.globalCompositeOperation = 'luminosity'; all(c); })).toBeGreaterThan(blended * 2);
    expect(ms((c) => { c.fillStyle = {} as CanvasGradient; all(c); })).toBeGreaterThan(plain * 5);
    expect(ms((c) => { c.filter = 'blur(3px)'; all(c); })).toBeGreaterThan(plain * 2);
    const line = (dash: number[], width = 1) => ms((c) => { c.setLineDash(dash); c.lineWidth = width; c.stroke(box(0, 0, 1000, 1000)); });
    expect(line([0.1])).toBeGreaterThan(line([]) * 10);
    expect(line([], 40)).toBeGreaterThan(line([]) * 5);
    expect(ms((c) => c.fill(zigzag(1000), 'evenodd'))).toBeGreaterThan(ms((c) => c.fill(zigzag(1000))) * 4);
    const curve = (kind: 'lineTo' | 'bezierCurveTo') => ms((c) => { const p = new scope.Path2D(); p.moveTo(0, 0); for (let i = 0; i < 100; i++) (p[kind] as (...n: number[]) => void)(...(kind === 'lineTo' ? [1600, 2300] : [0, 2300, 1600, 0, 1600, 2300])); c.fill(p); });
    expect(curve('bezierCurveTo')).toBeGreaterThan(curve('lineTo'));
  });

  it('counts what can be seen: inside the canvas, the clip and after the transform', () => {
    const full = ms((c) => c.fill(box(-1e6, -1e6, 2e6, 2e6)));
    expect(full).toBeLessThan(5);
    expect(ms((c) => { c.clip(box(0, 0, 10, 10)); c.fill(box(0, 0, 1600, 2300)); })).toBeLessThan(full / 2);
    expect(ms((c) => { c.save(); c.clip(box(0, 0, 10, 10)); c.restore(); c.fillRect(0, 0, 1600, 2300); })).toBeGreaterThan(0.9);
    expect(ms((c) => { c.scale(1000, 1000); c.fillRect(0, 0, 1, 1); })).toBeGreaterThan(0.2);
    expect(ms((c) => { c.scale(2000, 2000); c.fill(box(0, 0, 1, 1)); })).toBeGreaterThan(1);
    expect(ms((c) => c.fill(box(5000, 5000, 100, 100)))).toBeLessThan(0.1);
  });

  it('a page of text and a dense drawing stay far below the limit', () => {
    const letter = box(0, 0, 8, 12);
    expect(ms((c) => { c.setTransform(1, 0, 0, 1, 300, 300); c.fill(letter); }, 5000)).toBeLessThan(PAINT_LIMITS.work / 1e6 / 50);
    expect(ms((c) => c.stroke(box(10, 10, 60, 40)), 50_000)).toBeLessThan(PAINT_LIMITS.work / 1e6 / 5);
  });

  it('a call over the limit is not made, and the next page starts at zero', () => {
    const c = page();
    c.globalCompositeOperation = 'luminosity';
    const whole = box(0, 0, 1600, 2300);
    expect(refused(times(5000, () => c.fill(whole)))).toBe(true);
    const made = calls.length;
    expect(made).toBeLessThan(500);
    expect(refused(() => c.fill(whole))).toBe(true);
    expect(calls).toHaveLength(made);
    meter.nextPage();
    expect(refused(() => c.fill(whole))).toBe(false);
  });

  it('one call has a limit of its own, because it can’t be stopped', () => {
    const c = page(600, 12_000);
    c.lineWidth = 40;
    c.setLineDash([0.01, 0.01]);
    const line = new scope.Path2D();
    line.moveTo(0, 0);
    line.lineTo(600, 12_000);
    expect(refused(() => c.stroke(line))).toBe(true);
    expect(meter.work).toBeLessThan(PAINT_LIMITS.work);
    expect(calls).not.toContain('stroke');
  });

  it.each<[string, (c: Ctx) => void, number]>([
    ['dashed wide lines', (c) => { c.lineWidth = 40; c.setLineDash([0.01, 0.01]); c.stroke(box(0, 0, 1600, 2300)); }, 50],
    ['one line of many curves', (c) => { const p = new scope.Path2D(); p.moveTo(0, 0); for (let i = 0; i < 60_000; i++) p.bezierCurveTo(1600, 2300, 0, 2300, 1600, 0); c.lineWidth = 5; c.stroke(p); }, 1],
    ['one star with many points', (c) => c.fill(zigzag(100_000), 'evenodd'), 1],
    ['clips', (c) => c.clip(zigzag(500)), 2000],
    ['pictures', (c) => c.drawImage({ width: 10, height: 10 } as ImageBitmap, 0, 0, 1600, 2300), 1000],
    ['part of a picture', (c) => c.drawImage({ width: 10, height: 10 } as ImageBitmap, 0, 0, 5, 5, 0, 0, 1600, 2300), 1000],
    ['huge letters', (c) => { c.font = '5000px serif'; c.globalCompositeOperation = 'hue'; c.fillText('AAAA', 0, 0); }, 200],
    ['letters without end', (c) => c.strokeText('A'.repeat(2_000_000), 0, 0), 1],
    ['numbers beyond numbers', (c) => { c.scale(1e200, 1e200); c.fillRect(0, 0, 1e200, NaN); }, 1],
    ['a combined path', (c) => { const p = new scope.Path2D(); const star = zigzag(1000); for (let i = 0; i < 100; i++) p.addPath(star); c.fill(p, 'evenodd'); }, 1],
  ])('refuses %s', (_name, draw, n) => {
    const c = page();
    expect(refused(times(n, () => draw(c)))).toBe(true);
  });

  it('has the browser paint every now and then, so that ending the worker ends the painting', () => {
    const c = page();
    c.globalCompositeOperation = 'luminosity';
    times(100, () => c.fillRect(0, 0, 1600, 2300))();
    expect(calls.filter((x) => x === 'getImageData').length).toBeGreaterThan(5);
    calls.length = 0;
    const small = page(100, 100);
    times(20, () => small.drawImage({ width: 3000, height: 3000 } as ImageBitmap, 0, 0, 10, 10))();
    expect(calls.filter((x) => x === 'getImageData').length).toBeGreaterThan(4); // the pictures would wait in memory
  });
});

describe('the memory of a page', () => {
  it('limits the canvases that live at once; one that is given back makes room', () => {
    const held = [page(1600, 2300)];
    expect(refused(times(300, () => held.push(page(1600, 2300))))).toBe(true);
    expect(held.length).toBe(Math.floor(PAINT_LIMITS.pixels / (1600 * 2300)));
    meter.nextPage();
    expect(refused(times(100, () => { const { canvas } = page(1600, 2300); canvas.width = canvas.height = 0; }))).toBe(false);
    expect(meter.pixels).toBe(0);
    for (const c of held) c.canvas.width = 0; // of the page before
    expect(meter.pixels).toBe(0);
  });

  it('a tiny canvas is not free, and one can’t grow unseen', () => {
    expect(refused(times(3000, () => new scope.OffscreenCanvas(5, 5)))).toBe(true);
    meter.nextPage();
    const { canvas } = page(10, 10);
    expect(refused(() => { canvas.width = 10_000; canvas.height = 10_000; })).toBe(true);
    expect(canvas.width * canvas.height).toBeLessThan(PAINT_LIMITS.pixels);
  });

  it('limits what is only garbage: pattern tiles and pixels that were read', () => {
    const c = page();
    expect(refused(times(100, () => c.createPattern({ width: 1600, height: 2300 } as ImageBitmap, 'repeat')))).toBe(true);
    meter.nextPage();
    expect(refused(times(5000, () => c.createPattern({ width: 60, height: 60 } as ImageBitmap, 'repeat')))).toBe(false);
    meter.nextPage();
    // (Not read here: that would take the memory.)
    expect(refused(() => c.getImageData(0, 0, 10_000, 10_000))).toBe(true);
    meter.nextPage();
    expect(refused(() => c.createImageData(10_000, 10_000))).toBe(true);
  });
});
