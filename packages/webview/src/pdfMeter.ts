/**
 * CONTRACTS §26.8: runs in the drawing worker, before pdf.js. A few hundred bytes of a PDF can ask for minutes of painting or
 * for gigabytes of canvases, inside single calls of the browser that no timer interrupts. So everything that pdf.js paints
 * with is measured here first: a call that would go over a limit is not made, and the panel (pdf.ts) ends the worker.
 */
export const PAINT_LIMITS = {
  /** Estimated painting of one page, in nanoseconds of a fast computer. */
  work: 5e9,
  /** And of one call, which goes on when the worker is ended. It also keeps a line with endless dashes from filling the memory. */
  call: 1e9,
  /** Pixels (4 bytes) of all canvases that live at once: the page, its transparency groups and its masks. */
  pixels: 60_000_000,
  /** Pixels of all pattern tiles of a page and of those read back for masks: they stay until the garbage is collected. */
  garbage: 64_000_000,
  /** The browser collects calls and paints them later. After this much work it has to, so that ending the worker ends it soon. */
  batch: 1.5e8,
  /** Pictures and dashes that wait in such a batch are kept in memory: 4 bytes per pixel. */
  batchPixels: 24_000_000,
} as const;

type Box = [left: number, top: number, right: number, bottom: number];

/** Pixels a canvas counts as at least: a small one takes about 200 KB too. */
const CANVAS_MIN = 50_000;

/** What a browser needs on a fast computer, in nanoseconds (measured with software canvases). */
export const COST = {
  call: 1_000,
  /** Per point of a path. */
  point: 150,
  /** Per pixel of its outline: every row that an edge crosses. Five times as much with the even-odd rule. */
  edge: 60,
  dash: 800,
  /** Per painted pixel, times BLEND. */
  pixel: 0.25,
  /** Patterns, gradients and pictures are looked up for each pixel. */
  lookup: 3.5,
  /** Reading and writing pixels in JavaScript. */
  copy: 1.5,
};

/** Compared with painting over. Not named: 18, the ones that mix colors as a whole (`hue`…). */
const BLEND: Record<string, number> = {
  'source-over': 1, copy: 1, 'destination-out': 1, 'destination-in': 1, 'destination-over': 1, 'source-in': 1, 'source-atop': 1, 'destination-atop': 1,
  multiply: 5, screen: 5, overlay: 5, darken: 5, lighten: 5, 'hard-light': 5, difference: 5, exclusion: 5, 'color-dodge': 12, 'color-burn': 12, 'soft-light': 18,
};

/** The browser gives up a line with more dashes. */
const DASHES_MAX = 1_000_000;

interface Clip { box: Box; rough: boolean }
/** What a canvas is limited to by its clips, and what waits to be painted on it. */
interface Surface { clip: Clip; saved: Clip[]; work: number; pixels: number }

export class PaintMeter {
  work = 0;
  pixels = 0;
  garbage = 0;
  /** Canvases of an earlier page don't count, not even when they are given back. */
  private page = 0;
  private readonly sizes = new WeakMap<object, { page: number; pixels: number }>();

  constructor(private readonly refuse: () => never, private readonly limits: { [K in keyof typeof PAINT_LIMITS]: number } = PAINT_LIMITS) {}

  nextPage(): void {
    this.page++;
    this.work = this.pixels = this.garbage = 0;
  }

  /** Before the work is done. */
  charge(work: number): void {
    this.work += work >= 0 ? work : Infinity; // NaN: from numbers beyond what a canvas takes
    if (this.work > this.limits.work || work > this.limits.call) this.refuse();
  }

  /** Before a canvas gets this size. */
  resize(canvas: object, width: number, height: number): void {
    const old = this.sizes.get(canvas);
    if (old?.page === this.page) this.pixels -= old.pixels;
    const area = width * height;
    const pixels = area > 0 ? Math.max(CANVAS_MIN, area) : 0;
    this.sizes.set(canvas, { page: this.page, pixels });
    this.pixels += pixels;
    if (this.pixels > this.limits.pixels) this.refuse();
    this.charge(area > 0 ? area * COST.pixel : 0);
  }

  leave(pixels: number): void {
    this.garbage += pixels;
    if (this.garbage > this.limits.garbage) this.refuse();
  }

  /** Is it time to paint what waits? */
  full(s: { work: number; pixels: number }): boolean {
    return s.work > this.limits.batch || s.pixels > this.limits.batchPixels;
  }
}

/** The outline of a path in its own units. `square`: only lines along the axes, cheap to clip with. */
interface Outline { box: Box; points: number; length: number; square: boolean }

/** Puts the meter between pdf.js and the browser's canvas, in the worker's global object. */
export function install(scope: typeof globalThis, meter: PaintMeter): void {
  const { OffscreenCanvas: NativeCanvas, Path2D: NativePath } = scope;
  const proto = scope.OffscreenCanvasRenderingContext2D.prototype;
  type Ctx = OffscreenCanvasRenderingContext2D;

  class Path extends NativePath implements Outline {
    box: Box = [Infinity, Infinity, -Infinity, -Infinity];
    points = 0;
    length = 0;
    square = true;
    private x = 0;
    private y = 0;
    private startX = 0;
    private startY = 0;

    private to(x: number, y: number, draws = true): void {
      const b = this.box;
      if (x < b[0]) b[0] = x;
      if (x > b[2]) b[2] = x;
      if (y < b[1]) b[1] = y;
      if (y > b[3]) b[3] = y;
      this.points++;
      if (draws) {
        const dx = Math.abs(x - this.x);
        const dy = Math.abs(y - this.y);
        this.length += dx + dy;
        if (dx && dy) this.square = false;
      }
      this.x = x;
      this.y = y;
    }
    moveTo(x: number, y: number): void {
      super.moveTo(x, y);
      this.to(x, y, false);
      this.startX = x;
      this.startY = y;
    }
    lineTo(x: number, y: number): void {
      super.lineTo(x, y);
      this.to(x, y);
    }
    bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number): void {
      super.bezierCurveTo(a, b, c, d, x, y);
      this.square = false;
      this.to(a, b);
      this.to(c, d);
      this.to(x, y);
      this.points += 5; // becomes several lines
    }
    quadraticCurveTo(a: number, b: number, x: number, y: number): void {
      super.quadraticCurveTo(a, b, x, y);
      this.square = false;
      this.to(a, b);
      this.to(x, y);
      this.points += 4;
    }
    rect(x: number, y: number, w: number, h: number): void {
      super.rect(x, y, w, h);
      this.to(x, y, false);
      this.to(x + w, y + h, false);
      this.length += 2 * (Math.abs(w) + Math.abs(h));
      this.points += 2;
      this.x = this.startX = x;
      this.y = this.startY = y;
    }
    closePath(): void {
      super.closePath();
      this.to(this.startX, this.startY);
    }
    addPath(path: Path2D, m?: DOMMatrix2DInit): void {
      super.addPath(path, m);
      const o = path as unknown as Outline;
      if (!o.points) return;
      const matrix = [m?.a ?? 1, m?.b ?? 0, m?.c ?? 0, m?.d ?? 1, m?.e ?? 0, m?.f ?? 0];
      const [x0, y0, x1, y1] = moved(o.box, matrix);
      this.to(x0, y0, false);
      this.to(x1, y1, false);
      this.points += o.points;
      this.length += o.length * scaleOf(matrix);
      this.square &&= o.square && isSquare(matrix);
    }
  }

  const surfaces = new WeakMap<object, Surface>();
  const surface = (ctx: Ctx): Surface => {
    const { canvas } = ctx;
    let s = surfaces.get(canvas);
    if (!s) surfaces.set(canvas, s = { clip: { box: [0, 0, canvas.width, canvas.height], rough: false }, saved: [], work: 0, pixels: 0 });
    return s;
  };

  class Canvas extends NativeCanvas {
    constructor(w: number, h: number) {
      super(0, 0);
      this.width = w; // measured below
      this.height = h;
    }
  }
  for (const side of ['width', 'height'] as const) {
    const native = Object.getOwnPropertyDescriptor(NativeCanvas.prototype, side)!;
    Object.defineProperty(NativeCanvas.prototype, side, {
      ...native,
      set(this: OffscreenCanvas, v: number) {
        meter.resize(this, side === 'width' ? v : this.width, side === 'height' ? v : this.height);
        surfaces.delete(this); // a canvas with a new size starts again
        native.set!.call(this, v);
      },
    });
  }

  const read = proto.getImageData;
  const matrixOf = (ctx: Ctx): number[] => {
    const { a, b, c, d, e, f } = ctx.getTransform();
    return [a, b, c, d, e, f];
  };
  /** Before `work` in `ctx`: has the browser paint what waits when that is enough. */
  const charge = (ctx: Ctx, s: Surface, work: number, pixels = 0): void => {
    meter.charge(work);
    if (meter.full(s)) {
      s.work = s.pixels = 0;
      read.call(ctx, 0, 0, 1, 1);
    }
    s.work += work;
    s.pixels += pixels;
  };
  /** What a pixel of this style costs. */
  const shade = (ctx: Ctx, s: Surface, style: unknown): number =>
    ((typeof style === 'string' ? 0 : COST.lookup) + COST.pixel * ((BLEND[ctx.globalCompositeOperation] ?? 18) + (s.clip.rough ? 1 : 0)))
      * (ctx.filter && ctx.filter !== 'none' ? 5 : 1);
  /** The rows and points of an outline. Lines outside of the clip cost at most as much as it is long. */
  const edges = (o: Outline, clip: Box, scale: number, rule?: unknown): number =>
    COST.call + o.points * COST.point + Math.min(o.length * scale, o.points * (width(clip) + height(clip))) * COST.edge * (rule === 'evenodd' ? 5 : 1);

  for (const name of ['fill', 'stroke', 'clip'] as const) {
    const native = proto[name] as (...args: unknown[]) => void;
    proto[name] = function (this: Ctx, ...args: unknown[]): void {
      const o = args[0] instanceof Path ? (args[0] as Outline) : undefined;
      const s = surface(this);
      const { box } = s.clip;
      const m = matrixOf(this);
      const scale = scaleOf(m);
      // Without an outline (pdf.js fills the context's own path only for shadings): all that can be seen.
      let seen = o ? meet(moved(o.box, m), box) : box;
      let work = o ? edges(o, box, scale, args[1]) : COST.call;
      let kept = 0;
      if (name === 'fill') {
        work += area(seen) * shade(this, s, this.fillStyle);
      } else if (name === 'stroke') {
        const line = Math.max(1, this.lineWidth * scale);
        if (o) seen = meet(grown(moved(o.box, m), line), box);
        const thin = line < 1.5;
        work *= thin ? 0.5 : 3; // two sides, joins and caps
        const dash = this.getLineDash();
        if (dash.length && o) {
          const period = dash.reduce((n, d) => n + d, 0) / dash.length;
          const dashes = Math.min(period > 0 ? o.length / period : 0, DASHES_MAX);
          work += dashes * (COST.dash + (thin ? 0 : Math.min(line, height(box)) * COST.edge));
          kept = dashes * 25; // about 100 bytes each
        }
        work += Math.min(area(seen), o ? o.length * scale * line : Infinity) * shade(this, s, this.strokeStyle);
      } else {
        const rough = !(o?.square && o.points <= 6 && isSquare(m));
        if (rough) work += area(seen) * COST.pixel;
        s.clip = { box: seen, rough: s.clip.rough || rough };
      }
      charge(this, s, work, kept);
      native.apply(this, args);
    } as never;
  }

  type Method = 'fillRect' | 'clearRect' | 'drawImage' | 'getImageData' | 'putImageData' | 'createImageData' | 'fillText' | 'strokeText' | 'createPattern' | 'save' | 'restore' | 'reset';
  const before = (name: Method, measure: (ctx: Ctx, s: Surface, ...args: never[]) => void): void => {
    const native = proto[name] as (...args: unknown[]) => unknown;
    proto[name] = function (this: Ctx, ...args: unknown[]): unknown {
      measure(this, surface(this), ...(args as never[]));
      return native.apply(this, args);
    } as never;
  };
  const rect = (ctx: Ctx, s: Surface, x: number, y: number, w: number, h: number): number =>
    area(meet(moved([Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)], matrixOf(ctx)), s.clip.box));
  before('fillRect', (ctx, s, x: number, y: number, w: number, h: number) => charge(ctx, s, COST.call + rect(ctx, s, x, y, w, h) * shade(ctx, s, ctx.fillStyle)));
  before('clearRect', (ctx, s, x: number, y: number, w: number, h: number) => charge(ctx, s, COST.call + rect(ctx, s, x, y, w, h) * COST.pixel));
  before('drawImage', (ctx, s, image: { width: number; height: number }, ...n: number[]) => {
    const [x, y, w, h] = n.length > 4 ? n.slice(4) : [n[0], n[1], n[2] ?? image.width, n[3] ?? image.height];
    const from = n.length > 4 ? Math.abs(n[2] * n[3]) : image.width * image.height; // shrinking looks at all of it
    charge(ctx, s, COST.call + rect(ctx, s, x, y, w, h) * shade(ctx, s, undefined) + from * COST.pixel, image.width * image.height);
  });
  before('getImageData', (ctx, s, _x: number, _y: number, w: number, h: number) => {
    meter.leave(Math.abs(w * h));
    charge(ctx, s, COST.call + Math.abs(w * h) * COST.copy);
  });
  before('putImageData', (ctx, s, image: ImageData) => charge(ctx, s, COST.call + image.width * image.height * COST.copy));
  before('createImageData', (ctx, s, w: number, h: number) => {
    meter.leave(Math.abs(w * h));
    charge(ctx, s, COST.call + Math.abs(w * h) * COST.copy);
  });
  const text = (sides: 1 | 3) => (ctx: Ctx, s: Surface, chars: string): void => {
    const size = Math.max(1, parseFloat(/([\d.e+]+)px/.exec(ctx.font)?.[1] ?? '10') * scaleOf(matrixOf(ctx)));
    charge(ctx, s, chars.length * sides * (COST.call + Math.min(size * size, area(s.clip.box)) * shade(ctx, s, sides > 1 ? ctx.strokeStyle : ctx.fillStyle)));
  };
  before('fillText', text(1));
  before('strokeText', text(3));
  before('createPattern', (_ctx, _s, image: { width: number; height: number }) => meter.leave(image.width * image.height));
  before('save', (_ctx, s) => { s.saved.push(s.clip); });
  before('restore', (_ctx, s) => { s.clip = s.saved.pop() ?? s.clip; });
  before('reset', (ctx) => { surfaces.delete(ctx.canvas); });

  scope.OffscreenCanvas = Canvas;
  scope.Path2D = Path as never;
}

// ---------------------------------------------------------------- boxes

const width = (b: Box): number => Math.max(0, b[2] - b[0]);
const height = (b: Box): number => Math.max(0, b[3] - b[1]);
const area = (b: Box): number => width(b) * height(b);
const meet = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const grown = (b: Box, by: number): Box => [b[0] - by, b[1] - by, b[2] + by, b[3] + by];
const isSquare = (m: number[]): boolean => (!m[1] && !m[2]) || (!m[0] && !m[3]);
const scaleOf = (m: number[]): number => Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3]));
/** The box around a moved box. */
function moved([x0, y0, x1, y1]: Box, [a, b, c, d, e, f]: number[]): Box {
  if (x0 > x1) return [0, 0, 0, 0]; // an empty path
  const xs = [a * x0 + c * y0, a * x1 + c * y0, a * x0 + c * y1, a * x1 + c * y1];
  const ys = [b * x0 + d * y0, b * x1 + d * y0, b * x0 + d * y1, b * x1 + d * y1];
  return [Math.min(...xs) + e, Math.min(...ys) + f, Math.max(...xs) + e, Math.max(...ys) + f];
}
