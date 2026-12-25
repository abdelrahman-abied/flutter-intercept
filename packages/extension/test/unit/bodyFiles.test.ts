// CONTRACTS §25.3: which bytes, safe names, the save flow and the preview folder. Every input is hostile traffic.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import {
  BODY_GIT_WARNING,
  BODY_SAVE_CONFIRM,
  bodyFileName,
  bodyFileOf,
  MAX_NAME_CHARS,
  NO_PROJECT_FOR_PREVIEW,
  NOT_OPENABLE,
  PREVIEW_DIR,
  PREVIEW_MAX_FILES,
  PreviewFiles,
  safeBaseName,
  saveBytesAs,
  TRUNCATED_NOT_OPENABLE,
} from '../../src/ui/bodyFiles';
import { TIME_SCALE } from './timing';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0xff, 0x00, 0x80])]);
const PDF = Buffer.from('%PDF-1.7\n%\u00e2\u00e3\n', 'latin1');
const HTML = '<html><script>alert(1)</script></html>';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
const posix = process.platform !== 'win32';

const ex = (over: Partial<Exchange> = {}): Exchange => ({
  id: 'e1',
  startedAt: 1,
  method: 'GET',
  url: 'https://api.example.com/files/report?token=secret',
  requestHeaders: {},
  state: 'completed',
  status: 200,
  ...over,
});
const res = (bytes: Buffer | string, contentType?: string, headers: Record<string, string | string[]> = {}, url?: string): Exchange =>
  ex({
    ...(url ? { url } : {}),
    responseHeaders: { ...(contentType ? { 'Content-Type': contentType } : {}), ...headers },
    responseBody: typeof bytes === 'string' ? { text: bytes, encoding: 'utf8' } : { text: bytes.toString('base64'), encoding: 'base64' },
  });

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-body-')));
  tmpDirs.push(d);
  return d;
};
afterAll(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('names', () => {
  it.each([
    ['../../x', 'x'],
    ['..\\..\\x', 'x'],
    ['C:\\x', 'x'],
    ['C:\\Users\\me\\photo.png', 'photo.png'],
    ['/etc/passwd', 'passwd'],
    ['a/b/', 'b'],
    ['....hidden', 'hidden'],
    ['. .x', 'x'],
    ['..', ''],
    ['/', ''],
    ['', ''],
    ['x.png:evil', 'x.png_evil'],
    ['a\u202egnp.exe', 'a_gnp.exe'],
    ['a\0b\nc', 'a_b_c'],
    ['trailing. . ', 'trailing'],
  ])('safeBaseName(%j) → %j', (raw, want) => expect(safeBaseName(raw)).toBe(want));

  it('follows the sniffed type, else the declared one, else the name keeps its own extension', () => {
    expect(bodyFileName(['photo.png'], 'jpeg', 'image/png')).toBe('photo.jpg');
    expect(bodyFileName(['photo.JPEG'], 'jpeg', undefined)).toBe('photo.JPEG');
    expect(bodyFileName(['invoice.exe'], 'pdf', undefined)).toBe('invoice.pdf');
    expect(bodyFileName(['run.command'], undefined, 'text/plain; charset=utf-8')).toBe('run.txt');
    expect(bodyFileName(['me'], undefined, 'application/vnd.api+json')).toBe('me.json');
    expect(bodyFileName(['v1.2'], undefined, 'application/json')).toBe('v1.2.json');
    expect(bodyFileName(['backup.7z'], undefined, 'application/octet-stream')).toBe('backup.7z');
    expect(bodyFileName(['blob'], undefined, 'application/octet-stream')).toBe('blob.bin');
    expect(bodyFileName(['blob'], undefined, undefined, true)).toBe('blob.txt');
    expect(bodyFileName([undefined, '..', '', 'last'], undefined, undefined)).toBe('last.bin');
    expect(bodyFileName([], 'png', undefined)).toBe('body.png');
  });

  it('never gives a Windows device name', () => {
    expect(bodyFileName(['CON.png'], 'png', undefined)).toBe('_CON.png');
    expect(bodyFileName(['con.tar.gz'], undefined, undefined)).toBe('_con.tar.gz');
    expect(bodyFileName(['LPT1'], undefined, 'application/json')).toBe('_LPT1.json');
    expect(bodyFileName(['NUL .txt'], undefined, 'text/plain')).toBe('_NUL.txt');
    expect(bodyFileName(['console.png'], 'png', undefined)).toBe('console.png');
  });

  it('keeps at most 100 characters and the extension; long runs of dots cost nothing', () => {
    const long = bodyFileName([`${'x'.repeat(5000)}.exe`], 'png', undefined);
    expect(long).toHaveLength(MAX_NAME_CHARS);
    expect(long.endsWith('x.png')).toBe(true);
    const t = Date.now();
    expect(bodyFileName([`a${'. '.repeat(100_000)}b`], 'png', undefined).length).toBeLessThanOrEqual(MAX_NAME_CHARS);
    expect(Date.now() - t).toBeLessThan(1000 * TIME_SCALE);
    for (const raw of ['\u202e\u2066'.repeat(3000), '\ud83d\ude00'.repeat(200), `${'../'.repeat(2000)}x`]) {
      expect(bodyFileName([raw], undefined, undefined)).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._ -]{0,99}$/);
    }
  });
});

describe('bodyFileOf', () => {
  it('gives the decoded bytes of a request or response body, named after the URL', () => {
    const e = ex({ requestBody: { text: 'h\u00e9', encoding: 'utf8' }, responseBody: { text: PNG.toString('base64'), encoding: 'base64' } });
    expect(bodyFileOf(e, 'request')).toMatchObject({ name: 'report.txt', truncated: false, incomplete: false });
    expect(bodyFileOf(e, 'request').bytes).toEqual(Buffer.from('h\u00e9', 'utf8'));
    expect(bodyFileOf(e, 'response')).toMatchObject({ name: 'report.png', type: 'png' });
    expect(bodyFileOf(e, 'response').bytes).toEqual(PNG);
  });

  it('never puts the query in the name; a bad escape or URL is no problem', () => {
    expect(bodyFileOf(res('x', 'text/plain', {}, 'https://a.test/d%2F..%2F..%2Fetc%2Fpasswd?k=s3cret'), 'response').name).toBe('passwd.txt');
    expect(bodyFileOf(res('x', 'text/plain', {}, 'https://a.test/100%?k=s3cret'), 'response').name).toBe('100_.txt');
    expect(bodyFileOf(res('x', 'text/plain', {}, 'https://a.test/?k=s3cret'), 'response').name).toBe('body.txt');
    expect(bodyFileOf(res('x', 'text/plain', {}, 'not a url'), 'response').name).toBe('body.txt');
  });

  it('uses the response\u2019s Content-Disposition for the response only, base name only', () => {
    const cd = (v: string | string[]) => bodyFileOf(res(PDF, 'application/pdf', { 'content-disposition': v }), 'response').name;
    expect(cd('attachment; filename="../../invoice 7.pdf"')).toBe('invoice 7.pdf');
    expect(cd('attachment; filename=C:\\x')).toBe('x.pdf');
    expect(cd("attachment; filename=plain.pdf; filename*=UTF-8''r%2Fsum%20e.pdf")).toBe('sum e.pdf');
    expect(cd(['inline; filename=first.pdf', 'inline; filename=second.pdf'])).toBe('first.pdf');
    expect(cd('attachment; filename=".."')).toBe('report.pdf');
    expect(cd('attachment\r\nX: y; filename="z.pdf"')).toBe('z.pdf');
    expect(cd(`attachment; filename="${'n'.repeat(5000)}.pdf"`)).toHaveLength(MAX_NAME_CHARS);
    const e = { ...res(PDF, 'application/pdf', { 'content-disposition': 'attachment; filename=response.pdf' }), requestBody: { text: '{}', encoding: 'utf8' as const } };
    expect(bodyFileOf(e, 'request').name).toBe('report.txt');
  });

  const upload = (filename: string, bytes = PNG, type = 'image/png', tail = '\r\n--B--\r\n') =>
    Buffer.concat([
      Buffer.from(`--B\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--B\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes,
      Buffer.from(tail),
    ]);
  const post = (body: Buffer, truncated = false) =>
    ex({ url: 'https://api.example.com/upload', requestHeaders: { 'content-type': ['multipart/form-data; boundary=B'] }, requestBody: { text: body.toString('base64'), encoding: 'base64', ...(truncated ? { truncated: true } : {}) } });

  it('gives one multipart part by its index', () => {
    expect(bodyFileOf(post(upload('../../avatar.exe')), 'request', 1)).toMatchObject({ name: 'avatar.png', type: 'png', bytes: PNG });
    const text = bodyFileOf(post(upload('a.png')), 'request', 0);
    expect([text.name, text.bytes.toString()]).toEqual(['note.txt', 'hello']);
    expect(bodyFileOf(post(upload('')), 'request', 1).name).toBe('file.png');
  });

  it('a part index out of range, a part of another body and a missing body are readable errors', () => {
    expect(() => bodyFileOf(post(upload('a.png')), 'request', 2)).toThrow("This request's body has no part 3.");
    expect(() => bodyFileOf(post(upload('a.png')), 'request', 999)).toThrow('no part 1000');
    expect(() => bodyFileOf(res(PNG, 'image/png'), 'response', 0)).toThrow('no part 1');
    expect(() => bodyFileOf(res(PNG, 'image/png'), 'request')).toThrow('This request has no body.');
    expect(() => bodyFileOf(ex({ responseBody: { text: '', encoding: 'utf8', truncated: true } }), 'response')).toThrow("Nothing of this response's body was recorded.");
  });

  it('says when the bytes are cut: a part that ends before the cut is complete', () => {
    const e = post(upload('a.png', PNG, 'image/png', ''), true);
    expect(bodyFileOf(e, 'request')).toMatchObject({ truncated: true, incomplete: true });
    expect(bodyFileOf(e, 'request', 0)).toMatchObject({ truncated: true, incomplete: false });
    expect(bodyFileOf(e, 'request', 1)).toMatchObject({ truncated: true, incomplete: true });
  });
});

describe('saveBytesAs', () => {
  let root: string;
  beforeEach(() => (root = tmp()));
  const deps = (over: Partial<Parameters<typeof saveBytesAs>[2]> = {}) => {
    const dialogs: string[] = [];
    const warnings: string[] = [];
    return {
      dialogs,
      warnings,
      d: {
        projectRoot: () => root as string | undefined,
        showSaveDialog: async (p: string): Promise<string | undefined> => (dialogs.push(p), p),
        confirmWarning: async (m: string, b: string) => (warnings.push(`${m}|${b}`), false),
        ...over,
      },
    };
  };

  it('offers the ignored exports folder and writes 0600, also over a file with a wider mode', async () => {
    const { d, dialogs, warnings } = deps();
    const file = path.join(root, '.dart_tool', 'flutter_intercept', 'exports', 'a.png');
    expect(await saveBytesAs('a.png', PNG, d)).toBe(file);
    expect(dialogs).toEqual([file]);
    expect(warnings).toEqual([]);
    expect(fs.readFileSync(file)).toEqual(PNG);
    if (posix) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o644);
    await saveBytesAs('a.png', PDF, d);
    expect(fs.readFileSync(file)).toEqual(PDF);
    if (posix) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('confirms a file git would commit; declined or cancelled = nothing written', async () => {
    fs.mkdirSync(path.join(root, '.git'));
    const target = path.join(root, 'leak.png');
    const { d, warnings } = deps({ showSaveDialog: async () => target });
    expect(await saveBytesAs('a.png', PNG, d)).toBeUndefined();
    expect(warnings).toEqual([`${BODY_GIT_WARNING}|${BODY_SAVE_CONFIRM}`]);
    expect(fs.existsSync(target)).toBe(false);
    expect(await saveBytesAs('a.png', PNG, { ...d, confirmWarning: async () => true })).toBe(target);
    expect(await saveBytesAs('a.png', PNG, { ...d, showSaveDialog: async () => undefined })).toBeUndefined();
  });

  // REVIEW-17 #5
  it.runIf(posix)('replaces a link at the chosen name instead of writing through it', async () => {
    const outside = path.join(tmp(), 'zshrc');
    fs.writeFileSync(outside, 'mine', { mode: 0o644 });
    const { d } = deps();
    const file = path.join(root, '.dart_tool', 'flutter_intercept', 'exports', 'report.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const to of [outside, path.join(root, 'nowhere')]) {
      fs.rmSync(file, { force: true });
      fs.symlinkSync(to, file);
      expect(await saveBytesAs('report.txt', PNG, d)).toBe(file);
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(file)).toEqual(PNG);
    }
    expect(fs.readFileSync(outside, 'utf8')).toBe('mine');
    expect(fs.statSync(outside).mode & 0o777).toBe(0o644);
    expect(fs.existsSync(path.join(root, 'nowhere'))).toBe(false);
  });

  it('works without a project folder, and offers the project folder when the exports folder is a link', async () => {
    const none = deps({ projectRoot: () => undefined, showSaveDialog: async (p) => (none.dialogs.push(p), path.join(root, 'b.png')) });
    expect(await saveBytesAs('a.png', PNG, none.d)).toBe(path.join(root, 'b.png'));
    expect(none.dialogs).toEqual([path.join(os.homedir(), 'a.png')]);
    if (!posix) return;
    fs.symlinkSync(tmp(), path.join(root, '.dart_tool'));
    const linked = deps({ showSaveDialog: async (p) => (linked.dialogs.push(p), undefined) });
    await saveBytesAs('a.png', PNG, linked.d);
    expect(linked.dialogs).toEqual([path.join(root, 'a.png')]);
  });
});

describe('PreviewFiles', () => {
  let root: string;
  let dir: string;
  beforeEach(() => {
    root = tmp();
    dir = path.join(root, PREVIEW_DIR);
  });
  const open = (p: PreviewFiles, e: Exchange) => p.write(bodyFileOf(e, 'response'));
  const png = (n: number) => res(Buffer.concat([PNG, Buffer.from([n])]), 'image/png', {}, `https://a.test/${n}.png`);

  it('writes an image or PDF inside the project, 0600, with the extension of its bytes', async () => {
    const p = new PreviewFiles(() => root);
    const a = await open(p, res(PNG, 'text/html', { 'content-disposition': 'attachment; filename="../../../evil.html"' }));
    expect(a.type).toBe('png');
    expect(path.dirname(a.file)).toBe(dir);
    expect(path.basename(a.file)).toMatch(/^evil-fi[0-9a-f]{16}\.png$/);
    expect(fs.readFileSync(a.file)).toEqual(PNG);
    if (posix) expect(fs.statSync(a.file).mode & 0o777).toBe(0o600);
    expect((await open(p, res(PDF, 'application/pdf'))).file).toMatch(/\.pdf$/);
    // the same body again: the same file
    expect((await open(p, res(PNG, undefined, {}, 'https://a.test/evil'))).file).toBe(a.file);
  });

  it.each([
    ['HTML declared as image/png', res(HTML, 'image/png', { 'content-disposition': 'inline; filename=a.png' })],
    ['HTML declared as application/pdf', res(HTML, 'application/pdf')],
    ['SVG', res(SVG, 'image/svg+xml')],
    ['a script', res('#!/bin/sh\necho hi\n', 'image/gif')],
    ['a zip', res(Buffer.from('PK\x03\x04\xff\xfe', 'latin1'), 'application/zip')],
    ['AVIF', res(Buffer.from('\0\0\0\x18ftypavif\0\0\0\0\xff', 'latin1'), 'image/avif')],
  ])('refuses %s and writes nothing', async (_what, e) => {
    await expect(open(new PreviewFiles(() => root), e)).rejects.toThrow(NOT_OPENABLE);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('refuses a truncated body, also a complete part of it, and any body without a project folder', async () => {
    const cut = res(PNG, 'image/png');
    cut.responseBody!.truncated = true;
    await expect(open(new PreviewFiles(() => root), cut)).rejects.toThrow(TRUNCATED_NOT_OPENABLE);
    await expect(new PreviewFiles(() => root).write({ name: 'a.png', bytes: PNG, type: 'png', truncated: true, incomplete: false })).rejects.toThrow(TRUNCATED_NOT_OPENABLE);
    await expect(open(new PreviewFiles(() => undefined), res(PNG))).rejects.toThrow(NO_PROJECT_FOR_PREVIEW);
  });

  it(`keeps at most ${PREVIEW_MAX_FILES} files, the oldest go first`, async () => {
    const p = new PreviewFiles(() => root);
    const files: string[] = [];
    for (let i = 0; i < PREVIEW_MAX_FILES + 3; i++) {
      const { file } = await open(p, png(i));
      fs.utimesSync(file, 1000 + i, 1000 + i);
      files.push(file);
      expect(fs.readdirSync(dir).filter((n) => n !== '.gitignore').length).toBeLessThanOrEqual(PREVIEW_MAX_FILES);
    }
    expect(files.map((f) => fs.existsSync(f))).toEqual(files.map((_, i) => i >= 3));
  });

  it('is emptied on start, Clear and dispose, but only of its own files', async () => {
    const first = new PreviewFiles(() => root);
    const { file } = await open(first, png(1));
    const mine = path.join(dir, 'notes.txt');
    const similar = path.join(dir, 'photo.png');
    const folder = path.join(dir, 'x-fi0123456789abcdef.png');
    fs.writeFileSync(mine, 'mine');
    fs.writeFileSync(similar, 'mine');
    fs.mkdirSync(folder);
    const second = new PreviewFiles(() => root); // a new start after a crash
    expect(fs.existsSync(file)).toBe(false);
    const b = await open(second, png(2));
    second.clear();
    expect(fs.existsSync(b.file)).toBe(false);
    const c = await open(second, png(3));
    second.dispose();
    expect(fs.existsSync(c.file)).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(['.gitignore', 'notes.txt', 'photo.png', 'x-fi0123456789abcdef.png']);
    expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe('*\n'); // REVIEW-17 #11: not every repo ignores .dart_tool
    await expect(open(second, png(4))).rejects.toThrow('cleared');
    expect(fs.readdirSync(dir)).toHaveLength(4);
  });

  // REVIEW-17 #6. The macOS immutable flag does what a viewer that locks the file does on Windows.
  it.runIf(process.platform === 'darwin')('a preview that cannot be removed stops neither the clean-up nor the next preview', async () => {
    const logs: string[] = [];
    const p = new PreviewFiles(() => root, (m) => logs.push(m));
    const files: string[] = [];
    for (let i = 0; i < 4; i++) files.push((await open(p, png(i))).file);
    const locked = files[3];
    const lock = (on: boolean) => execFileSync('/usr/bin/chflags', [on ? 'uchg' : 'nouchg', locked]);
    lock(true);
    try {
      p.clear();
      expect(files.map((f) => fs.existsSync(f))).toEqual([false, false, false, true]);
      expect(logs).toEqual(['1 preview file could not be removed (still open?); tried again later']);
      expect(fs.existsSync((await open(p, png(9))).file)).toBe(true);
      expect((await open(p, png(3))).file).toBe(locked); // the same body: the file that is still there
      lock(false);
      fs.writeFileSync(locked, 'something else');
      lock(true);
      const failed = await open(p, png(3)).then(() => '', (e: Error) => e.message);
      expect(failed).toContain('(EPERM)');
      expect(failed).not.toContain(root);
    } finally {
      lock(false);
    }
    p.clear();
    expect(fs.readdirSync(dir)).toEqual(['.gitignore']);
  });

  it('a Clear while a file is being written leaves nothing behind', async () => {
    const p = new PreviewFiles(() => root);
    const writing = open(p, png(1));
    p.clear();
    await expect(writing).rejects.toThrow('cleared');
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
  });

  it('also empties a project folder that is no longer open', async () => {
    let current = root;
    const p = new PreviewFiles(() => current);
    const { file } = await open(p, png(1));
    current = tmp();
    p.clear();
    expect(fs.existsSync(file)).toBe(false);
  });

  it.runIf(posix)('never writes or removes through a symbolic link', async () => {
    const outside = tmp();
    const victim = path.join(outside, 'x-fi0123456789abcdef.png');
    fs.writeFileSync(victim, 'keep');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(outside, dir);
    const p = new PreviewFiles(() => root);
    await expect(open(p, png(1))).rejects.toThrow(/symbolic link/);
    p.dispose();
    expect(fs.readdirSync(outside)).toEqual(['x-fi0123456789abcdef.png']);
    // a link inside the real folder, named like one of ours
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    const link = path.join(dir, 'y-fi0123456789abcdef.png');
    fs.symlinkSync(victim, link);
    new PreviewFiles(() => root).dispose();
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
  });
});
