// CONTRACTS §25.2: the multipart parser and type sniffer shared by the webview and the extension host.
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { MULTIPART_LIMITS, multipartBoundary, parseMultipart, sniffType, type MultipartResult } from '../src/multipart';

const CT = 'multipart/form-data; boundary=b';
const bytes = (s: string) => Buffer.from(s, 'latin1');
const utf8 = (s: string) => Buffer.from(s, 'utf8');
const parse = (s: string, ct = CT) => parseMultipart(bytes(s), ct);
/** Each part's content, read through its byte range. */
const contents = (s: string, r: MultipartResult) => r.parts.map((p) => bytes(s).subarray(p.start, p.end).toString('latin1'));
/** One part with this Content-Disposition. */
const disposition = (value: string | Buffer) =>
  parseMultipart(Buffer.concat([bytes('--b\r\nContent-Disposition: '), Buffer.from(value), bytes('\r\n\r\nx\r\n--b--\r\n')]), CT).parts[0];

describe('the module', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

  it('has no imports and uses no Node API (a browser bundles it)', () => {
    const code = read('src/multipart.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(code).not.toMatch(/\bimport\b|\brequire\b|\bBuffer\b|\bprocess\b/);
  });

  it('is exported like its neighbours', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.exports['./multipart']).toEqual({ types: './dist/multipart.d.ts', default: './dist/multipart.js' });
    expect(pkg.typesVersions['*'].multipart).toEqual(['dist/multipart.d.ts']);
  });

  it('has the limits of the contract', () => {
    expect(MULTIPART_LIMITS).toEqual({ bytes: 5 * 1024 * 1024, parts: 1000, headerBytes: 16 * 1024, headers: 100 });
  });
});

describe('multipartBoundary', () => {
  it.each([
    ['multipart/form-data; boundary=abc', 'abc'],
    ['Multipart/Mixed;BOUNDARY = abc ; charset=utf-8', 'abc'],
    ['multipart/form-data; boundary="a b;c=d"', 'a b;c=d'],
    ['multipart/form-data; charset="x; boundary=no"; boundary=yes', 'yes'],
    ['multipart/form-data; boundary=----WebKitFormBoundary7MA4YWxkTrZu0gW', '----WebKitFormBoundary7MA4YWxkTrZu0gW'],
    [`multipart/form-data; boundary=${'x'.repeat(70)}`, 'x'.repeat(70)],
  ])('%s', (ct, want) => expect(multipartBoundary(ct)).toBe(want));

  it.each([
    [undefined],
    [''],
    ['multipart/form-data'],
    ['multipart/form-data; boundary'],
    ['multipart/form-data; boundary='],
    ['multipart/form-data; boundary=""'],
    ['multipart/form-data; boundary=a b'],
    ['multipart/form-data; boundary="a\r\nb"'],
    ['multipart/form-data; boundary=\u0416'],
    [`multipart/form-data; boundary=${'x'.repeat(71)}`],
    ['multipart/form-data; xboundary=abc'],
    ['text/plain; boundary=abc'],
    [42 as unknown as string],
  ])('none in %j', (ct) => expect(multipartBoundary(ct)).toBeUndefined());
});

describe('parseMultipart', () => {
  it('a normal form: names, file names, types, headers and exact byte ranges', () => {
    const s =
      '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nHello\r\n' +
      '--b\r\ncontent-disposition: form-data; name="photo"; filename="cat.PNG"\r\nContent-Type: Image/PNG; x=1\r\nX-Extra:  1 \r\n\r\nPNGDATA\r\n' +
      '--b--\r\n';
    const r = parse(s);
    expect(r).toEqual({
      parts: [
        { index: 0, name: 'title', headers: [['Content-Disposition', 'form-data; name="title"']], start: s.indexOf('Hello'), end: s.indexOf('Hello') + 5 },
        {
          index: 1,
          name: 'photo',
          filename: 'cat.PNG',
          contentType: 'image/png',
          headers: [
            ['content-disposition', 'form-data; name="photo"; filename="cat.PNG"'],
            ['Content-Type', 'Image/PNG; x=1'],
            ['X-Extra', '1'],
          ],
          start: s.indexOf('PNGDATA'),
          end: s.indexOf('PNGDATA') + 7,
        },
      ],
    });
    expect('filename' in r.parts[0] || 'contentType' in r.parts[0] || 'problem' in r).toBe(false);
  });

  it('works the same on a plain Uint8Array and on a view into a larger buffer', () => {
    const s = 'zz--b\r\n\r\nabc\r\n--b--zz';
    const view = new Uint8Array(Uint8Array.from(bytes(s)).buffer, 2, s.length - 4);
    const r = parseMultipart(view, CT);
    expect(r.problem).toBeUndefined();
    expect(Buffer.from(view.subarray(r.parts[0].start, r.parts[0].end)).toString()).toBe('abc');
  });

  it('binary content keeps every byte', () => {
    const all = Buffer.from(Array.from({ length: 512 }, (_, i) => i & 0xff));
    const body = Buffer.concat([bytes('--b\r\nContent-Type: application/octet-stream\r\n\r\n'), all, bytes('\r\n--b--')]);
    const r = parseMultipart(body, CT);
    expect(r.problem).toBeUndefined();
    expect(body.subarray(r.parts[0].start, r.parts[0].end).equals(all)).toBe(true);
  });

  it('line breaks, blank lines and dashes inside a part are content', () => {
    const inner = '\r\na\r\n\r\nb\n\r\n--\r\n-b\r\n --b\r\n--B\r\nx--b\r\n';
    const s = `--b\r\n\r\n${inner}\r\n--b--`;
    const r = parse(s);
    expect(r.problem).toBeUndefined();
    expect(contents(s, r)).toEqual([inner]);
  });

  it('a quoted boundary with spaces and special characters', () => {
    const s = '--a b;c=.*(\r\n\r\none\r\n--a b;c=.*(--\r\n';
    const r = parse(s, 'multipart/mixed; boundary="a b;c=.*("');
    expect(r.problem).toBeUndefined();
    expect(contents(s, r)).toEqual(['one']);
  });

  it('a boundary that is the start of another one (nested multipart) does not split the part', () => {
    const inner = '--bb\r\n\r\ninner\r\n--bb--\r\n--b-\r\n--b--x\r\n--b x';
    const s = `--b\r\nContent-Type: multipart/mixed; boundary=bb\r\n\r\n${inner}\r\n--b--`;
    const r = parse(s);
    expect(r.problem).toBeUndefined();
    expect(contents(s, r)).toEqual([inner]);
    const [p] = r.parts;
    const nested = parseMultipart(bytes(s).subarray(p.start, p.end), p.headers[0][1]);
    expect(nested.parts).toHaveLength(1);
  });

  it('preamble, epilogue and padding after the boundary are ignored', () => {
    const s = 'This is a preamble --b\r\n--b \t\r\n\r\none\r\n--b--  \r\nepilogue\r\n--b\r\n\r\nnot a part\r\n--b--';
    const r = parse(s);
    expect(r.problem).toBeUndefined();
    expect(contents(s, r)).toEqual(['one']);
  });

  it('LF line breaks', () => {
    const s = '--b\nContent-Disposition: form-data; name=a\n\none\n--b\n\ntwo\n--b--\n';
    const r = parse(s);
    expect(r.problem).toBeUndefined();
    expect(contents(s, r)).toEqual(['one', 'two']);
    expect(r.parts[0].name).toBe('a');
  });

  it('empty parts, with and without their own line break, and an empty form', () => {
    const s = '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n\r\n--b\r\nContent-Disposition: form-data; name="b"\r\n\r\n--b\r\n\r\n\r\n--b--';
    const r = parse(s);
    expect(r.problem).toBeUndefined();
    expect(r.parts.map((p) => p.name)).toEqual(['a', 'b', undefined]);
    for (const p of r.parts) expect(p.end).toBe(p.start);
    expect(contents(s, r)).toEqual(['', '', '']);
    expect(parse('--b--\r\n')).toEqual({ parts: [] });
  });

  it('without the final boundary the last part runs to the end', () => {
    const s = '--b\r\n\r\none\r\n--b\r\n\r\ntwo\r\n';
    const r = parse(s);
    expect(r.problem).toBe('malformed');
    expect(contents(s, r)).toEqual(['one', 'two\r\n']);
    const cut = '--b\r\n\r\none\r\n--b\r\n';
    expect(parse(cut).problem).toBe('malformed');
    expect(contents(cut, parse(cut))).toEqual(['one']);
  });

  it('a part whose headers do not end is all content, the next parts are still read', () => {
    const s = '--b\r\nContent-Disposition: form-data; name="a"\r\nvalue\r\n--b\r\n\r\ntwo\r\n--b--';
    const r = parse(s);
    expect(r.problem).toBe('malformed');
    expect(contents(s, r)).toEqual(['Content-Disposition: form-data; name="a"\r\nvalue', 'two']);
    expect(r.parts[0].headers).toEqual([]);
    expect(r.parts[0].name).toBeUndefined();
  });

  it('headers: folded lines are joined, a line that is no header is left out', () => {
    const r = parse('--b\r\nContent-Disposition: form-data;\r\n\tname="a"\r\n\r\nx\r\n--b--');
    expect(r.problem).toBeUndefined();
    expect(r.parts[0].headers).toEqual([['Content-Disposition', 'form-data; name="a"']]);
    expect(r.parts[0].name).toBe('a');
    const bad = parse('--b\r\nno colon\r\n: no name\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--');
    expect(bad.problem).toBe('malformed');
    expect(bad.parts[0].headers).toEqual([['Content-Type', 'text/plain']]);
  });

  it('keeps at most 100 headers of a part, and still finds its content', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `x${i}: ${i}\r\n`).join('');
    const read = (n: number) => parseMultipart(Buffer.from(`--b\r\n${lines(n)}\r\nv\r\n--b--`), 'multipart/form-data; boundary=b');
    expect(read(100).problem).toBeUndefined();
    expect(read(100).parts[0].headers).toHaveLength(100);
    const over = read(101);
    expect(over.problem).toBe('malformed');
    expect(over.parts[0].headers).toHaveLength(MULTIPART_LIMITS.headers);
    expect(over.parts[0].end - over.parts[0].start).toBe(1);
  });

  it('headers over headerBytes are not read', () => {
    const header = (n: number) => `X: ${'x'.repeat(n - 5)}\r\n`; // n bytes with its line break
    const at = `--b\r\n${header(MULTIPART_LIMITS.headerBytes)}\r\nv\r\n--b--`;
    expect(parse(at).problem).toBeUndefined();
    expect(contents(at, parse(at))).toEqual(['v']);
    const over = `--b\r\n${header(MULTIPART_LIMITS.headerBytes + 1)}\r\nv\r\n--b\r\n\r\ntwo\r\n--b--`;
    const r = parse(over);
    expect(r.problem).toBe('malformed');
    expect(r.parts.map((p) => p.headers)).toEqual([[], []]);
    expect(contents(over, r)[1]).toBe('two');
  });

  it('problems without parts', () => {
    expect(parse('--b\r\n\r\nx\r\n--b--', 'multipart/form-data')).toEqual({ parts: [], problem: 'no-boundary' });
    expect(parse('--b\r\n\r\nx\r\n--b--', 'application/json')).toEqual({ parts: [], problem: 'no-boundary' });
    expect(parseMultipart(bytes('--b'), undefined)).toEqual({ parts: [], problem: 'no-boundary' });
    for (const s of ['', 'x', '--', '--c\r\n\r\nx\r\n--c--', '{"a":1}', 'x--b\r\n', '--b', '--b\r\n']) {
      expect(parse(s), JSON.stringify(s)).toEqual({ parts: [], problem: 'malformed' });
    }
  });

  it('never throws on input that is not a byte array', () => {
    for (const v of [undefined, null, 'text', 7, {}, [45, 45, 98]]) {
      expect(parseMultipart(v as unknown as Uint8Array, CT)).toEqual({ parts: [], problem: 'malformed' });
      expect(sniffType(v as unknown as Uint8Array)).toBeUndefined();
    }
  });

  it('at most 1000 parts', () => {
    const body = (n: number) => `${Array.from({ length: n }, (_, i) => `--b\r\nContent-Disposition: form-data; name="f${i}"\r\n\r\n${i}\r\n`).join('')}--b--`;
    const full = parse(body(1000));
    expect(full.problem).toBeUndefined();
    expect(full.parts).toHaveLength(1000);
    const s = body(1001);
    const r = parse(s);
    expect(r.problem).toBe('too-many-parts');
    expect(r.parts).toHaveLength(1000);
    expect(r.parts.every((p, i) => p.index === i && p.name === `f${i}`)).toBe(true);
    expect(contents(s, r)[999]).toBe('999');
  });

  it('at most 5 MB', () => {
    const head = '--b\r\n\r\n';
    const tail = '\r\n--b--';
    const body = (size: number) => Buffer.concat([bytes(head), Buffer.alloc(size - head.length - tail.length, 0x61), bytes(tail)]);
    const at = parseMultipart(body(MULTIPART_LIMITS.bytes), CT);
    expect(at.problem).toBeUndefined();
    expect(at.parts[0]).toMatchObject({ start: head.length, end: MULTIPART_LIMITS.bytes - tail.length });
    expect(parseMultipart(body(MULTIPART_LIMITS.bytes + 1), CT)).toEqual({ parts: [], problem: 'too-large' });
  });

  it('random parts come back byte for byte', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 0x7fffffff) % n;
    const pieces = ['\r\n', '\n', '\r', '-', '--', '--b-', '--bb', 'b', '\r\n--', 'x', '\0', '\xff', ': ', '\r\n\r\n'];
    for (let round = 0; round < 500; round++) {
      const parts = Array.from({ length: rnd(5) + 1 }, () => Array.from({ length: rnd(12) }, () => pieces[rnd(pieces.length)]).join('')).filter(
        (p) => !/(^|\n)--b(--)?[ \t]*\r?(\n|$)/.test(p), // would be a delimiter line
      );
      const s = `${parts.map((p, i) => `--b\r\nX-I: ${i}\r\n\r\n${p}\r\n`).join('')}--b--`;
      const r = parse(s);
      expect(r.problem, JSON.stringify(s)).toBeUndefined();
      expect(contents(s, r), JSON.stringify(s)).toEqual(parts);
    }
  });
});

describe('names (hostile input)', () => {
  it('filename* (RFC 5987) wins over filename, wherever it stands', () => {
    expect(disposition(`form-data; name="f"; filename="a.png"; filename*=UTF-8''%D9%82%D8%B7%20%E2%82%AC.png`).filename).toBe('\u0642\u0637 \u20ac.png');
    expect(disposition(`attachment; FileName*=utf-8'en'na%C3%AFve.txt; filename=plain.txt`).filename).toBe('na\u00efve.txt');
    expect(disposition(`attachment; filename*="UTF-8''a%20b.txt"`).filename).toBe('a b.txt');
  });

  it('a bad escape, another charset or no charset falls back to filename', () => {
    for (const ext of [`UTF-8''%ZZ.png`, `UTF-8''%`, `UTF-8''%FF.png`, `UTF-8''%C3`, `iso-8859-1''%E9.png`, `plain.png`, `UTF-8'x`, '']) {
      expect(disposition(`form-data; filename="ok.png"; filename*=${ext}`).filename, ext).toBe('ok.png');
      expect(disposition(`form-data; filename*=${ext}`).filename, ext).toBeUndefined();
    }
  });

  it('control and bidi-override characters are removed, the rest stays', () => {
    expect(disposition(`form-data; filename*=UTF-8''a%00b%0D%0Ac%7F%C2%85.png`).filename).toBe('abc.png');
    expect(disposition(`form-data; filename*=UTF-8''cat%E2%80%AEgnp.exe%E2%81%A6`).filename).toBe('catgnp.exe');
    expect(disposition(utf8('form-data; name="n\u202e\u0007"; filename="x\u2067\t\u200fy"'))).toMatchObject({ name: 'n', filename: 'xy' });
    expect(disposition(`form-data; filename="../../etc/passwd"`).filename).toBe('../../etc/passwd');
    expect(disposition(`form-data; filename*=UTF-8''..%2F..%5Cx`).filename).toBe('../..\\x');
  });

  it('a name that nobody could see is empty; joiners that a script needs stay (REVIEW-17 #10)', () => {
    for (const s of ['\u200b', '\u3164\u115f\u2800', ' \u00a0\u2003', '\ufeff\u2060\u00ad', '\u200d\u200c\ufe0f', '\u{e0041}\u{e007f}']) {
      expect(disposition(utf8(`form-data; name="${s}"; filename="${s}"`)), JSON.stringify(s)).toMatchObject({ name: '', filename: '' });
    }
    const kept = '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f.png';
    expect(disposition(utf8(`form-data; filename="${kept}"`)).filename).toBe(kept);
    expect(disposition(utf8('form-data; filename="pay\u200b\u00adpal\u2060.txt"')).filename).toBe('paypal.txt');
  });

  it('quoted values: ; and = inside, escaped quotes, plain backslashes, no closing quote', () => {
    expect(disposition(`form-data; name="a; filename=no"; filename="b=c;d.txt"`)).toMatchObject({ name: 'a; filename=no', filename: 'b=c;d.txt' });
    expect(disposition(String.raw`form-data; filename="a\"b\\c.txt"`).filename).toBe(String.raw`a"b\c.txt`);
    expect(disposition(String.raw`form-data; filename="C:\Users\me\a.txt"`).filename).toBe(String.raw`C:\Users\me\a.txt`);
    expect(disposition(`form-data; filename="open; x=1`).filename).toBe('open; x=1');
  });

  it('an empty file name is kept (a file field without a file); the first of two counts', () => {
    expect(disposition(`form-data; name="f"; filename=""`)).toMatchObject({ name: 'f', filename: '' });
    expect(disposition(`form-data; name=one; name=two; filename=a; filename=b`)).toMatchObject({ name: 'one', filename: 'a' });
    expect(disposition(`form-data; __proto__=x; constructor=y`).name).toBeUndefined();
  });

  it('header text is UTF-8 when valid, else one character per byte', () => {
    expect(disposition(utf8('form-data; name="\u0635\u0648\u0631\u0629"')).name).toBe('\u0635\u0648\u0631\u0629');
    expect(disposition(bytes('form-data; name="caf\xe9"')).name).toBe('caf\xe9');
  });

  it('contentType has no control characters', () => {
    expect(parse('--b\r\nContent-Type: IMAGE/\0PNG ;x\r\n\r\n\r\n--b--').parts[0].contentType).toBe('image/png');
    expect(parse('--b\r\nContent-Type: ;x\r\n\r\n\r\n--b--').parts[0]).not.toHaveProperty('contentType');
  });
});

describe('5 MB of hostile input is read in linear time', () => {
  const long = `${'-'.repeat(69)}x`;
  // Measured 1–50 ms each (many headers: 300–500 ms); anything quadratic takes minutes.
  it.each<[string, string, string, string?]>([
    ['line breaks', '--b\r\n\r\n', '\n'],
    ['delimiters that go on', '--b\r\n\r\n', '\r\n--bX'],
    ['the longest boundary, almost', `--${long}\r\n\r\n`, `\n--${'-'.repeat(69)}`, long],
    ['padding without a line break', '--b\r\n\r\n\n--b', ' '],
    ['padded lines that are no delimiter', '--b\r\n\r\n', `\n--b${' '.repeat(50)}x`],
    ['a header line without an end', '--b\r\n', 'x'],
    ['headers without an end', '--b\r\n', 'a:\n'],
    ['parts full of headers, not UTF-8', '--b\n\n', `\n--b\n${'\xff:\n'.repeat(1740)}\n`],
    ['parts full of parameters', '--b\n\n', `\n--b\nContent-Disposition: a${';a=b'.repeat(1300)}\n\n`],
    ['parts full of escaped quotes', '--b\n\n', `\n--b\nContent-Disposition: a;name="${'\\"'.repeat(2500)}\n\n`],
    ['parts full of folded lines', '--b\n\n', `\n--b\nA: b${'\n c'.repeat(1700)}\n\n`],
    ['tiny parts', '--b\n\n', '\n--b\n\n'],
    ['no delimiter at all', '', '\n--c'],
  ])('%s', (_name, head, unit, boundary = 'b') => {
    const body = Buffer.alloc(MULTIPART_LIMITS.bytes, bytes(unit));
    bytes(head).copy(body);
    const t0 = performance.now();
    const r = parseMultipart(body, `multipart/form-data; boundary=${boundary}`);
    const ms = performance.now() - t0;
    expect(r.parts.length).toBeLessThanOrEqual(MULTIPART_LIMITS.parts);
    expect(r.problem).toMatch(/^(malformed|too-many-parts)$/);
    expect(ms).toBeLessThan(3000);
  });
});

describe('sniffType', () => {
  const bmp = (headerSize: number) => {
    const b = Buffer.alloc(54);
    b.write('BM', 'latin1');
    b.writeUInt32LE(headerSize, 14);
    return b;
  };
  const ico = (type: number, count: number, offset: number) => {
    const b = Buffer.alloc(40);
    b.writeUInt16LE(type, 2);
    b.writeUInt16LE(count, 4);
    b.writeUInt32LE(offset, 18);
    return b;
  };
  const ftyp = (major: string, compatible: string[] = [], size = 16 + 4 * compatible.length) => {
    const b = Buffer.alloc(16 + 4 * compatible.length + 8);
    b.writeUInt32BE(size, 0);
    b.write(`ftyp${major}\0\0\0\0${compatible.join('')}`, 4, 'latin1');
    return b;
  };

  it.each<[string, string, Buffer]>([
    ['png', 'PNG', bytes('\x89PNG\r\n\x1a\n\0\0\0\rIHDR')],
    ['jpeg', 'JFIF', bytes('\xff\xd8\xff\xe0\0\x10JFIF')],
    ['jpeg', 'Exif', bytes('\xff\xd8\xff\xe1\0\x10Exif')],
    ['gif', 'GIF87a', bytes('GIF87a\x01\0')],
    ['gif', 'GIF89a', bytes('GIF89a\x01\0')],
    ['webp', 'WebP', bytes('RIFF\x24\0\0\0WEBPVP8 ')],
    ['pdf', 'PDF', bytes('%PDF-1.7\n')],
    ['bmp', 'BITMAPINFOHEADER', bmp(40)],
    ['bmp', 'BITMAPV5HEADER', bmp(124)],
    ['ico', 'one icon', ico(1, 1, 22)],
    ['avif', 'avif', ftyp('avif', ['mif1', 'miaf'])],
    ['avif', 'avis (sequence)', ftyp('avis')],
    ['avif', 'compatible brand', ftyp('mif1', ['miaf', 'avif'])],
  ])('%s: %s', (type, _name, b) => {
    expect(sniffType(b)).toBe(type);
    expect(sniffType(new Uint8Array(b))).toBe(type);
  });

  it.each<[string, Buffer]>([
    ['nothing', Buffer.alloc(0)],
    ['zeros', Buffer.alloc(64)],
    ['a cut PNG signature', bytes('\x89PNG\r\n\x1a')],
    ['a PNG broken by a text transfer', bytes('\x89PNG\n\x1a\n\0\0\0\rIHDR')],
    ['two JPEG bytes', bytes('\xff\xd8')],
    ['GIF88a', bytes('GIF88a\x01\0')],
    ['RIFF WAVE', bytes('RIFF\x24\0\0\0WAVEfmt ')],
    ['a PDF header later on', bytes('\n%PDF-1.7')],
    ['%PDF without a version', bytes('%PDF is a format')],
    ['text that starts with BM', bytes('BMW is a car maker from Munich')],
    ['a cursor', ico(2, 1, 22)],
    ['an icon directory without icons', ico(1, 0, 22)],
    ['an icon inside its own directory', ico(1, 2, 22)],
    ['a TrueType font', Buffer.concat([bytes('\0\x01\0\0'), Buffer.alloc(40)])],
    ['HEIC', ftyp('heic', ['mif1', 'heic'])],
    ['MP4', ftyp('isom', ['iso2', 'mp41'])],
    ['avif after the ftyp box', ftyp('mif1', ['miaf', 'avif'], 20)],
    ['HTML', bytes('<!DOCTYPE html><script>')],
    ['SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['a ZIP', bytes('PK\x03\x04\x14\0')],
    ['a script', bytes('#!/bin/sh\n')],
  ])('not a known type: %s', (_name, b) => expect(sniffType(b)).toBeUndefined());
});
