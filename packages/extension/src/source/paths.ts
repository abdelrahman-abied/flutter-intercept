/**
 * Files that must stay inside the project (CONTRACTS §28.5). On Windows one place has several spellings: the editor says `c:\app`, the system's
 * real path `C:\app`, and a junction, a `subst` drive or a short name (`RUNNER~1`) differs more. So a check takes both sides through the same
 * `realPath` and compares with `isInside` / `samePath`, never with `===` or `startsWith`. Case counts, except on Windows (`path.win32` ignores it).
 */
import * as fs from 'fs';
import * as path from 'path';

/** What the comparisons need of `path`: tests pass `path.win32`. */
type Paths = Pick<path.PlatformPath, 'relative' | 'isAbsolute' | 'sep'>;

/** `\\host\share\…`, `//host/share/…` or a Windows device path (`\\?\…`, `\\.\…`). */
export function isUncPath(p: string): boolean {
  return /^[\\/]{2}/.test(p);
}

/** `child` is `parent` or below it, as they are written: resolve links first where it is a security check. */
export function isInside(child: string, parent: string, p: Paths = path): boolean {
  const rel = p.relative(parent, child);
  return rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel); // absolute: another drive
}

export function samePath(a: string, b: string, p: Paths = path): boolean {
  return p.relative(a, b) === '';
}

/** For a Map or a Set of paths: what `samePath` calls the same has the same key. */
export function pathKey(p: string, windows = process.platform === 'win32'): string {
  const abs = (windows ? path.win32 : path).resolve(p);
  return windows ? abs.toLowerCase() : abs;
}

/** `child` relative to `parent` with `/` on every system ('' for `parent` itself); undefined when it isn't inside. */
export function insidePath(child: string, parent: string, p: Paths = path): string | undefined {
  return isInside(child, parent, p) ? p.relative(parent, child).split(p.sep).join('/') : undefined;
}

/**
 * A folder on a mapped network drive (`Z:\app`) is `\\server\share\app` for the system, and network paths are refused everywhere here. For those
 * Node's own resolution counts: it follows links too, but keeps the drive. A link to a network path stays one.
 */
export function realPathWith(native: (p: string) => string, plain: (p: string) => string): (p: string) => string {
  return (p) => {
    const real = native(p);
    return isUncPath(real) && !isUncPath(p) ? plain(p) : real;
  };
}

/** The real path, links resolved. Throws when there is nothing at `p`. */
export const realPathSync = realPathWith(
  (p) => fs.realpathSync.native(p),
  (p) => fs.realpathSync(p),
);

/** The same; `fs.promises.realpath` is the system's too. */
export async function realPath(p: string): Promise<string> {
  const real = await fs.promises.realpath(p);
  return isUncPath(real) && !isUncPath(p) ? fs.realpathSync(p) : real;
}

/**
 * Creates the new file `file`, which must be in one of `folders` (all as the host spells them), for both hosts (REVIEW-6 #7): folders on the way are
 * made one by one, never through a link, and nothing is overwritten. `what` and `where` are for the error texts.
 */
export function createFileInside(file: string, folders: readonly string[], content: string, what: string, where: string): void {
  const folder = folders.find((f) => isInside(file, f) && !samePath(file, f));
  if (folder === undefined) throw new Error(`The ${what} must be inside the ${where}.`);
  const root = realPathSync(folder);
  let dir = root;
  for (const seg of path.relative(folder, path.dirname(file)).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, seg);
    if (fs.existsSync(dir)) {
      if (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory()) throw new Error(`Refusing to create the ${what} through ${path.relative(root, dir)} (not a plain folder).`);
    } else fs.mkdirSync(dir);
  }
  fs.writeFileSync(path.join(dir, path.basename(file)), content, { flag: 'wx' });
}

/** CONTRACTS §28.5: the project may be open through a link or with a small drive letter, while a service names files by their real path. */
export function realRoot(root: string): string {
  try {
    return realPathSync(root);
  } catch {
    return root;
  }
}
