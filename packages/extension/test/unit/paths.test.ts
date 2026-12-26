// CONTRACTS §28.5: one place, several spellings. The Windows cases run on every system: `path.win32` and made-up real paths.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scrubAbsolutePaths } from '../../src/grpc/service';
import { createFileInside, insidePath, isInside, isUncPath, pathKey, realPath, realPathSync, realPathWith, samePath } from '../../src/source/paths';
import { checkSourcePath } from '../../src/source/resolve';
import { editorPath, removeDir, tempRoot } from './platform';

const win = path.win32;
const posix = path.posix;

describe('isInside, samePath, insidePath', () => {
  it.each([
    ['the folder itself', 'D:\\ws\\app', 'D:\\ws\\app', ''],
    ['a file in it', 'D:\\ws\\app\\lib\\a.dart', 'D:\\ws\\app', 'lib/a.dart'],
    ["VS Code's small drive letter", 'D:\\ws\\app\\lib\\a.dart', 'd:\\ws\\app', 'lib/a.dart'],
    ['another case of a folder', 'D:\\WS\\App\\lib\\a.dart', 'd:\\ws\\app', 'lib/a.dart'],
    ["the IDE's slashes", 'D:/ws/app/lib/a.dart', 'D:\\ws\\app', 'lib/a.dart'],
    ['a whole drive as the project', 'D:\\lib\\a.dart', 'D:\\', 'lib/a.dart'],
    ['a name that begins with two dots', 'D:\\ws\\app\\..gen\\a.dart', 'D:\\ws\\app', '..gen/a.dart'],
  ])('Windows: %s', (_what, child, parent, rel) => {
    expect(isInside(child, parent, win)).toBe(true);
    expect(insidePath(child, parent, win)).toBe(rel);
    expect(samePath(child, parent, win)).toBe(rel === '');
  });

  it.each([
    ['a folder with the same beginning', 'D:\\ws\\app-old\\a.dart', 'D:\\ws\\app'],
    ['the parent', 'D:\\ws', 'D:\\ws\\app'],
    ['a step up', 'D:\\ws\\app\\..\\x', 'D:\\ws\\app'],
    ['another drive', 'C:\\ws\\app\\a.dart', 'D:\\ws\\app'],
    ['a share', '\\\\server\\ws\\app\\a.dart', 'D:\\ws\\app'],
    ['the long form of a drive', '\\\\?\\D:\\ws\\other', 'D:\\ws\\app'],
  ])('Windows: not %s', (_what, child, parent) => {
    expect(isInside(child, parent, win)).toBe(false);
    expect(insidePath(child, parent, win)).toBeUndefined();
    expect(samePath(child, parent, win)).toBe(false);
  });

  it('elsewhere case counts, and a backslash is a character of a name', () => {
    expect(isInside('/ws/app/a.dart', '/ws/app', posix)).toBe(true);
    expect(isInside('/WS/app/a.dart', '/ws/app', posix)).toBe(false);
    expect(samePath('/ws/App', '/ws/app', posix)).toBe(false);
    expect(insidePath('/ws/app/a\\b', '/ws/app', posix)).toBe('a\\b');
    expect(isInside('/ws/app-old', '/ws/app', posix)).toBe(false);
    expect(isInside('/ws/app/..gen', '/ws/app', posix)).toBe(true);
  });

  it('a key for a Map: one per place on Windows, the path itself elsewhere', () => {
    expect(new Set(['D:\\ws\\app\\A.json', 'd:\\ws\\app\\a.json', 'D:/ws/app/x/../a.json'].map((p) => pathKey(p, true))).size).toBe(1);
    expect(pathKey('/ws/App/x/../a', false)).toBe(path.resolve('/ws/App/a'));
    expect(pathKey('/ws/App', false)).not.toBe(pathKey('/ws/app', false));
  });
});

describe('real paths', () => {
  it('a mapped network drive keeps its letter; a link to a share stays one; everything else is the system\'s path', () => {
    const native: Record<string, string> = {
      'c:\\app': 'C:\\app', // the drive letter
      'C:\\Users\\RUNNER~1\\app': 'C:\\Users\\runneradmin\\app', // a short name
      'S:\\app': 'C:\\src\\app', // subst
      'C:\\junction': 'D:\\elsewhere',
      'Z:\\app': '\\\\server\\share\\app',
      'C:\\app\\link': '\\\\evil\\share',
    };
    const plain: Record<string, string> = { 'Z:\\app': 'Z:\\app', 'C:\\app\\link': '\\\\evil\\share' };
    const real = realPathWith((p) => native[p], (p) => plain[p]);
    for (const p of ['c:\\app', 'C:\\Users\\RUNNER~1\\app', 'S:\\app', 'C:\\junction']) expect(real(p)).toBe(native[p]);
    expect(real('Z:\\app')).toBe('Z:\\app');
    expect(isUncPath(real('C:\\app\\link'))).toBe(true);
  });

  it('with these, a file is inside exactly when it really is', () => {
    // as every check does it: both sides through the same real path, then isInside
    const links: [string, string][] = [['S:\\', 'D:\\ws'], ['C:\\linked', 'D:\\ws\\app'], ['D:\\ws\\app\\out', 'C:\\secret']];
    const real = (p: string): string => {
      let abs = win.resolve(p).replace(/^[a-z]:/, (d) => d.toUpperCase());
      for (const [from, to] of links) if (isInside(abs, from, win)) abs = win.join(to, win.relative(from, abs));
      return abs;
    };
    const inside = (file: string, root: string) => isInside(real(file), real(root), win);
    for (const root of ['d:\\ws\\app', 'C:\\linked', 's:\\app']) {
      expect(inside('D:\\ws\\app\\lib\\a.dart', root), root).toBe(true);
      expect(inside(`${root}\\lib\\a.dart`, root), root).toBe(true);
      expect(inside(`${root}\\out\\key.pem`, root), root).toBe(false); // a junction that leaves the project
    }
  });
});

describe('on this disk', () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = tempRoot('fi-paths-');
    root = path.join(base, 'app');
    fs.mkdirSync(root);
  });
  afterEach(() => removeDir(base));

  it('the two real paths agree, and nothing has none', async () => {
    fs.symlinkSync(root, path.join(base, 'link'), 'junction');
    expect(realPathSync(path.join(base, 'link'))).toBe(root);
    expect(await realPath(path.join(base, 'link'))).toBe(root);
    expect(realPathSync(editorPath(root))).toBe(root); // `d:\\…` is `D:\\…`, as from the async one
    expect(await realPath(editorPath(root))).toBe(root);
    expect(() => realPathSync(path.join(base, 'gone'))).toThrow();
    await expect(realPath(path.join(base, 'gone'))).rejects.toThrow();
  });

  it('a project opened through a link: files in it are allowed, links out of it are not', () => {
    fs.symlinkSync(root, path.join(base, 'link'), 'junction');
    fs.writeFileSync(path.join(root, 'a.dart'), '');
    fs.mkdirSync(path.join(base, 'app-old'));
    fs.writeFileSync(path.join(base, 'app-old', 'b.dart'), '');
    fs.symlinkSync(path.join(base, 'app-old'), path.join(root, 'out'), 'junction');
    const linked = path.join(base, 'link');
    expect(checkSourcePath(path.join(linked, 'a.dart'), [linked])).toBe(path.join(root, 'a.dart'));
    expect(checkSourcePath(path.join(root, 'a.dart'), [linked])).toBe(path.join(root, 'a.dart'));
    expect(() => checkSourcePath(path.join(linked, 'out', 'b.dart'), [linked])).toThrow();
    expect(() => checkSourcePath(path.join(base, 'app-old', 'b.dart'), [root])).toThrow();
  });

  it('createFileInside: makes the folders, also in a linked project, and never overwrites or goes through a link', () => {
    const create = (file: string, folders = [root]) => createFileInside(file, folders, '{}', 'body file', 'workspace');
    create(path.join(root, '.vscode', 'mocks', 'a.json'));
    expect(fs.readFileSync(path.join(root, '.vscode', 'mocks', 'a.json'), 'utf8')).toBe('{}');
    expect(() => create(path.join(root, '.vscode', 'mocks', 'a.json'))).toThrow(/EEXIST/);

    const linked = path.join(base, 'link');
    fs.symlinkSync(root, linked, 'junction');
    create(path.join(linked, 'new', 'b.json'), [linked]);
    expect(fs.existsSync(path.join(root, 'new', 'b.json'))).toBe(true);

    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, 'out'), 'junction');
    expect(() => create(path.join(root, 'out', 'c.json'))).toThrow('Refusing to create the body file through out (not a plain folder).');
    expect(() => create(path.join(root, '..', 'outside', 'c.json'))).toThrow('The body file must be inside the workspace.');
    expect(() => create(path.join(base, 'app-old', 'c.json'))).toThrow('must be inside the workspace');
    expect(() => create(root)).toThrow('must be inside the workspace');
    fs.writeFileSync(path.join(root, 'plain'), '');
    expect(() => create(path.join(root, 'plain', 'c.json'))).toThrow('(not a plain folder)');
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('texts without absolute paths', () => {
  it('a Windows path is found whole, as a path and as a URL', () => {
    const name = (p: string) => p.split(/[\\/]/).pop()!;
    for (const [text, abs] of [
      ['C:\\Users\\alice\\app\\a.pb.dart', 'C:\\Users\\alice\\app\\a.pb.dart'],
      ['file:///C:/Users/alice/app/a.pb.dart', 'C:/Users/alice/app/a.pb.dart'],
      ['/Users/alice/app/a.pb.dart', '/Users/alice/app/a.pb.dart'],
    ]) {
      const seen: string[] = [];
      expect(scrubAbsolutePaths(`could not read ${text}: x`, (p) => (seen.push(p), name(p)))).toBe('could not read a.pb.dart: x');
      expect(seen).toEqual([abs]); // no `/C:/…`, which is no path
    }
  });
});
