// What a body can be shown as (CONTRACTS §25.2): kinds, limits, names and multipart parts.
import { describe, expect, it } from 'vitest';
import { parseMultipart } from '@flutter-intercept/proxy/multipart';
import {
  bodyBytes, bodyName, canOpen, imageSrc, multipartProblem, PART_TEXT_MAX_BYTES, partView, previewOf, sniffBody, SVG_MAX_BYTES, svgBudget, svgSrc, toBase64, type SniffedType,
} from '../src/preview';
import type { Body } from '../src/protocol';

const utf8 = (text: string, over: Partial<Body> = {}): Body => ({ text, encoding: 'utf8', ...over });
const bin = (bytes: number[] | Uint8Array | string, over: Partial<Body> = {}): Body => ({ text: Buffer.from(bytes as Uint8Array).toString('base64'), encoding: 'base64', ...over });
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d];
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

describe('previewOf', () => {
  it('goes by the first bytes, then by the declared type', () => {
    expect(previewOf(bin(PNG), 'image/png')).toEqual({ kind: 'image', type: 'png', mime: 'image/png' });
    expect(previewOf(bin(PNG), 'application/octet-stream')).toMatchObject({ kind: 'image', type: 'png' });
    expect(previewOf(bin(PNG), undefined)).toMatchObject({ kind: 'image', type: 'png' });
    expect(previewOf(bin([0xff, 0xd8, 0xff, 0xe0, 0, 0]), 'image/png')).toMatchObject({ kind: 'image', type: 'jpeg', mime: 'image/jpeg' });
    expect(previewOf(utf8('%PDF-1.4\n%%EOF'), 'application/pdf')).toEqual({ kind: 'pdf', type: 'pdf' });
    expect(previewOf(bin('%PDF-1.4\n'), 'text/plain')).toMatchObject({ kind: 'pdf' });
    expect(previewOf(utf8(SVG), 'Image/SVG+XML; charset=utf-8')).toEqual({ kind: 'svg' });
    expect(previewOf(utf8('--x--'), 'multipart/form-data; boundary=x')).toEqual({ kind: 'multipart' });
    expect(previewOf(bin([1, 2, 3]), 'image/webp')).toEqual({ kind: 'image', mime: 'image/webp' });
  });

  it('leaves text, JSON and unknown bytes alone', () => {
    for (const [b, ct] of [
      [undefined, 'image/png'], [utf8(''), 'image/png'], [utf8('{"a":1}'), 'application/json'], [utf8(SVG), 'application/xml'], [utf8(SVG), undefined],
      [utf8('GIF89a is a file signature'), 'text/plain'], [bin([1, 2, 3]), 'application/octet-stream'], [bin([1, 2, 3]), 'image/x-unknown'],
      [bin([1, 2, 3]), 'image/svg+xml-evil'], [utf8('BM'), undefined],
    ] as const) expect(previewOf(b, ct), String(ct)).toBeUndefined();
  });

  it('never previews a cut body, and says why', () => {
    for (const [b, ct] of [[bin(PNG, { truncated: true }), 'image/png'], [utf8(SVG, { truncated: true }), 'image/svg+xml'],
      [utf8('%PDF-1.4', { truncated: true }), 'application/pdf'], [utf8('--x', { truncated: true }), 'multipart/form-data; boundary=x']] as const) {
      expect(previewOf(b, ct)!.blocked, ct).toBe('No preview: the body was cut at 5 MB.');
    }
  });

  it('draws an SVG up to 2 MB, in bytes', () => {
    const pad = (n: number, c = ' ') => `<svg>${c.repeat(n - 11)}</svg>`;
    expect(previewOf(utf8(pad(SVG_MAX_BYTES)), 'image/svg+xml')!.blocked).toBeUndefined();
    expect(previewOf(utf8(pad(SVG_MAX_BYTES + 1)), 'image/svg+xml')!.blocked).toBe('No preview: SVG images are drawn up to 2 MB.');
    expect(previewOf(utf8(pad(SVG_MAX_BYTES / 2 + 100, 'é')), 'image/svg+xml')!.blocked).toMatch(/2 MB/);
    expect(previewOf(bin(pad(SVG_MAX_BYTES + 1)), 'image/svg+xml')!.blocked).toMatch(/2 MB/);
  });

  it('does not throw on damaged base64', () => {
    const broken: Body = { text: '!!!not base64!!!', encoding: 'base64' };
    expect(bodyBytes(broken)).toBeUndefined();
    expect(sniffBody(broken)).toBeUndefined();
    expect(previewOf(broken, 'application/pdf')).toBeUndefined();
    expect(previewOf(broken, 'multipart/form-data; boundary=x')).toEqual({ kind: 'multipart' });
  });
});

describe('bytes and data URLs', () => {
  it('an SVG only becomes a base64 data URL of an image', () => {
    const src = svgSrc(utf8('<svg>é"\'<script/></svg>'));
    expect(src).toMatch(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/);
    expect(Buffer.from(src.split(',')[1], 'base64').toString('utf8')).toBe('<svg>é"\'<script/></svg>');
    expect(svgSrc(bin(SVG))).toBe(svgSrc(utf8(SVG)));
    expect(imageSrc('image/png', 'AAAA')).toBe('data:image/png;base64,AAAA');
  });

  it('toBase64 handles more bytes than fit in one call', () => {
    const big = Uint8Array.from({ length: 300_000 }, (_, i) => i % 256);
    expect(toBase64(big)).toBe(Buffer.from(big).toString('base64'));
    expect(bodyBytes({ text: toBase64(big), encoding: 'base64' })).toEqual(big);
  });

  it('opens exactly the types the host accepts (§25.3)', () => {
    const all: SniffedType[] = ['png', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'pdf'];
    expect(all.filter(canOpen)).toEqual(['png', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'pdf']);
    expect(canOpen(undefined)).toBe(false);
  });
});

describe('bodyName', () => {
  const name = (cd: string | undefined, url = 'https://api.example.com/files/report%202026.pdf?x=/y.pdf#z') => bodyName(url, cd === undefined ? {} : { 'Content-Disposition': cd }, 'document.pdf');
  it('takes the declared name, else the end of the URL, else the fallback', () => {
    expect(name('attachment; filename="Invoice 1.pdf"')).toBe('Invoice 1.pdf');
    expect(name("attachment; filename=x.pdf; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf")).toBe('résumé.pdf');
    expect(name(undefined)).toBe('report 2026.pdf');
    expect(name('inline')).toBe('report 2026.pdf');
    expect(name(undefined, 'https://api.example.com/')).toBe('document.pdf');
    expect(name(undefined, 'https://api.example.com/a/%E0%A4%A')).toBe('%E0%A4%A');
  });
  it('shows no characters that turn a name around or hide it, from the header or the URL (REVIEW-17 #10)', () => {
    expect(name(undefined, 'https://api.example.com/files/invoice%E2%80%AEfdp.exe')).toBe('invoicefdp.exe');
    expect(name(undefined, 'https://api.example.com/files/%E2%80%8B%E3%85%A4')).toBe('document.pdf');
    expect(name("attachment; filename*=UTF-8''%E2%80%AEfdp.exe")).toBe('fdp.exe');
  });
  it('shows no folders and no line breaks from the header', () => {
    expect(name('attachment; filename="../../etc/passwd"')).toBe('passwd');
    expect(name('attachment; filename="C:\\\\temp\\\\a.pdf"')).toBe('a.pdf');
    expect(name(undefined, 'https://api.example.com/a%2F..%2Fsecret.pdf')).toBe('secret.pdf');
    expect(name('attachment; filename="a\r\n\r\n--x\r\nevil.pdf"')).not.toMatch(/[\r\n]/);
  });
});

describe('partView', () => {
  const view = (bytes: number[] | string, contentType?: string) => {
    const b = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : Uint8Array.from(bytes);
    const body = new Uint8Array(b.length + 4);
    body.set(b, 2);
    return partView(body, { start: 2, end: 2 + b.length, contentType });
  };
  it('text, images, SVG, files and empty parts', () => {
    expect(view('')).toEqual({ kind: 'empty' });
    expect(view('Ada\nLovelace')).toEqual({ kind: 'text', text: 'Ada\nLovelace' });
    expect(view('{"a":1}', 'application/json')).toEqual({ kind: 'text', text: '{"a":1}' });
    expect(view(PNG, 'image/png')).toEqual({ kind: 'image', type: 'png', src: `data:image/png;base64,${toBase64(Uint8Array.from(PNG))}` });
    expect(view(PNG, 'application/octet-stream')).toMatchObject({ kind: 'image', type: 'png' });
    expect(view('%PDF-1.7', 'application/pdf')).toEqual({ kind: 'file', type: 'pdf' });
    expect(view(SVG, 'image/svg+xml')).toMatchObject({ kind: 'svg', text: SVG, src: svgSrc(utf8(SVG)) });
    expect(view([0, 1, 2, 3])).toEqual({ kind: 'file' });
    expect(view([0xff, 0xfe, 0x41], 'text/plain')).toEqual({ kind: 'file' });
    expect(view('GIF89a is a signature', 'text/plain')).toEqual({ kind: 'text', text: 'GIF89a is a signature' });
  });
  it('text up to 64 KB, SVG up to 2 MB', () => {
    expect(view('x'.repeat(PART_TEXT_MAX_BYTES)).kind).toBe('text');
    expect(view('x'.repeat(PART_TEXT_MAX_BYTES + 1)).kind).toBe('long-text');
    expect(view('x'.repeat(PART_TEXT_MAX_BYTES + 1), 'application/vnd.api+json').kind).toBe('long-text');
    expect(view('x'.repeat(PART_TEXT_MAX_BYTES + 1), 'application/octet-stream')).toEqual({ kind: 'file' });
    expect(view(`<svg>${' '.repeat(SVG_MAX_BYTES)}</svg>`, 'image/svg+xml')).toEqual({ kind: 'file', note: expect.stringMatching(/2 MB/) });
  });
});

describe('pictures that would take too much (REVIEW-17 #1, 11d)', () => {
  const bomb = `<svg>${'<rect id="u0"/>'}${[1, 2, 3, 4, 5, 6].map((i) => `<g id="u${i}">${`<use href="#u${i - 1}"/>`.repeat(10)}</g>`).join('')}</svg>`;
  const bytes = (s: string) => new TextEncoder().encode(s);
  it('an SVG that repeats itself is not drawn, as a body or as a part; its text stays', () => {
    expect(previewOf(utf8(bomb), 'image/svg+xml')!.blocked).toMatch(/repeats its own parts/);
    expect(previewOf(bin(bomb), 'image/svg+xml')!.blocked).toMatch(/repeats its own parts/);
    const b = bytes(bomb);
    expect(partView(b, { start: 0, end: b.length, contentType: 'image/svg+xml' })).toEqual({ kind: 'text', text: bomb, note: expect.stringMatching(/repeats its own parts/) });
  });
  it('the SVG parts of one body share one budget', () => {
    const one = `<svg><g id="a">${'<path/>'.repeat(99)}</g>${'<use href="#a"/>'.repeat(90)}</svg>`; // 9 000 copies
    const b = bytes(one);
    const budget = svgBudget();
    const kinds = [1, 2, 3].map(() => partView(b, { start: 0, end: b.length, contentType: 'image/svg+xml' }, budget).kind);
    expect(kinds).toEqual(['svg', 'svg', 'text']);
  });
  it('an image of more than 100 megapixels is named, not decoded', () => {
    const be = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const png = (w: number, h: number) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be(w), ...be(h), 8, 2, 0, 0, 0];
    expect(previewOf(bin(png(20_000, 20_000)), 'image/png')!.blocked).toBe('No preview: the image is very large (20,000 × 20,000 px).');
    expect(previewOf(bin(png(10_000, 10_000)), 'image/png')!.blocked).toBeUndefined();
    const part = Uint8Array.from(png(4_000_000_000, 4_000_000_000));
    expect(partView(part, { start: 0, end: part.length, contentType: 'image/png' })).toMatchObject({ kind: 'file', type: 'png', note: expect.stringMatching(/very large/) });
    const riff = (chunk: string, ...rest: number[]) => [...bytes('RIFF'), 0, 0, 0, 0, ...bytes(`WEBP${chunk}`), 0, 0, 0, 0, ...rest, ...Array(12).fill(0)];
    const size = (b: number[]) => previewOf(bin(b), 'image/webp')!.blocked;
    expect(size(riff('VP8X', 0, 0, 0, 0, 0xff, 0x3f, 0, 0xfe, 0x3f, 0))).toMatch(/16,384 × 16,383 px/);
    expect(size(riff('VP8L', 0x2f, 0xff, 0xff, 0xff, 0x0f))).toMatch(/16,384 × 16,384 px/);
    expect(size(riff('VP8 ', 0, 0, 0, 0x9d, 1, 0x2a, 0xff, 0x3f, 0xff, 0x3f))).toMatch(/16,383 × 16,383 px/);
    expect(size(riff('VP8 ', 0, 0, 0, 0x9d, 1, 0x2a, 0x80, 2, 0xe0, 1))).toBeUndefined();
    expect(previewOf(bin([...bytes('GIF89a'), 0xff, 0xff, 0xff, 0xff, ...Array(20).fill(0)]), 'image/gif')!.blocked).toMatch(/65,535 × 65,535 px/);
  });
});

it('every multipart problem has words', () => {
  const parse = (body: string, ct: string) => parseMultipart(new TextEncoder().encode(body), ct);
  expect(multipartProblem(parse('--x--', 'multipart/form-data').problem!, 0)).toMatch(/no usable boundary/);
  expect(multipartProblem(parse('nothing here', 'multipart/form-data; boundary=x').problem!, 0)).toBe('Not a valid multipart body.');
  expect(multipartProblem('malformed', 2)).toMatch(/what could be read/);
  expect(multipartProblem('too-large', 0)).toMatch(/at most 5 MB/);
  expect(multipartProblem('too-many-parts', 1000)).toMatch(/first 1,000 parts/);
});
