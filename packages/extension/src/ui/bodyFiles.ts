/**
 * Saving and opening a recorded body (CONTRACTS §25.3). No `vscode` import; both hosts use it.
 *
 * Everything here comes from traffic and is hostile: file names are reduced to a plain base name, the type is what the
 * first bytes say (`sniffType`), and only images and PDF ever reach a viewer. Previews are written by this module only,
 * inside the project's `.dart_tool/flutter_intercept/preview/`, and only files it wrote there are ever removed.
 */
import { isUtf8 } from 'buffer';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Exchange } from '@flutter-intercept/proxy';
import { parseMultipart, sniffType } from '@flutter-intercept/proxy/multipart';
import { ensureDirInside, EXPORT_DIR } from '../agent/har';
import { ownHeaderEntries } from '../agent/redact';
import { gitIgnoreStatus, type GitignoreFs } from '../recordings/gitignore';
import { realPath, realPathSync, samePath } from '../source/paths';

export type SniffedType = NonNullable<ReturnType<typeof sniffType>>;
export type PreviewType = Exclude<SniffedType, 'avif'>;

/** One body or multipart part of an exchange; `side` and `part` as in the `saveBody` / `openBody` messages. */
export interface BodyTarget {
  id: string;
  side: 'request' | 'response';
  part?: number;
}

export interface BodyFile {
  /** Safe base name: `[A-Za-z0-9._ -]`, at most MAX_NAME_CHARS. */
  name: string;
  bytes: Buffer;
  /** What the first bytes are (never the declared type). */
  type?: SniffedType;
  /** The recorded body was cut at the size limit. */
  truncated: boolean;
  /** …and these bytes are not all of it (a part that ends before the cut is complete). */
  incomplete: boolean;
}

export const MAX_NAME_CHARS = 100;
export const PREVIEW_DIR = path.join('.dart_tool', 'flutter_intercept', 'preview');
export const PREVIEW_MAX_FILES = 20;

export const NO_PROJECT_FOR_PREVIEW = 'Open the Flutter project folder to preview files.';
export const NOT_OPENABLE = "Only images (PNG, JPEG, GIF, WebP, BMP, ICO) and PDF files can be opened, and this body's content is none of them. Save it instead.";
export const TRUNCATED_NOT_OPENABLE = 'This body was cut at the recording limit, so it can only be saved, not opened.';

// ------------------------------------------------------------------ which bytes

/** The first value of a header, any case. */
function headerOf(headers: Exchange['responseHeaders'], name: string): string | undefined {
  for (const [k, v] of ownHeaderEntries(headers)) if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
  return undefined;
}

/** The decoded bytes of a body or of one of its parts, and the name to save them under. Throws a readable Error. */
export function bodyFileOf(e: Exchange, side: BodyTarget['side'], part?: number): BodyFile {
  const body = side === 'request' ? e.requestBody : e.responseBody;
  const headers = side === 'request' ? e.requestHeaders : e.responseHeaders;
  const all = body && typeof body.text === 'string' ? Buffer.from(body.text, body.encoding === 'base64' ? 'base64' : 'utf8') : undefined;
  if (!body || !all?.length) throw new Error(body?.truncated ? `Nothing of this ${side}'s body was recorded.` : `This ${side} has no body.`);
  const truncated = body.truncated === true;
  const contentType = headerOf(headers, 'content-type');
  // CONTRACTS §25.3: the part's file or field name, the response's Content-Disposition, the last URL segment
  const names = [...(side === 'response' ? [dispositionName(headerOf(headers, 'content-disposition'))] : []), lastSegment(e.url)];
  if (part === undefined) {
    const type = sniffType(all);
    return { name: bodyFileName(names, type, contentType, isUtf8(all)), bytes: all, type, truncated, incomplete: truncated };
  }
  const p = parseMultipart(all, contentType).parts[part];
  if (!p) throw new Error(`This ${side}'s body has no part ${part + 1}.`);
  const bytes = all.subarray(p.start, p.end);
  const type = sniffType(bytes);
  return {
    name: bodyFileName([p.filename, p.name, ...names], type, p.contentType, isUtf8(bytes)),
    bytes,
    type,
    truncated,
    incomplete: truncated && p.end >= all.length,
  };
}

// ------------------------------------------------------------------ names

/** `filename` / `filename*` of a Content-Disposition value, read by the multipart parser (one parser for both). */
function dispositionName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const line = `Content-Disposition: ${value.replace(/[\r\n]+/g, ' ')}`;
  return parseMultipart(Buffer.from(`--x\r\n${line}\r\n\r\n\r\n--x--`), 'multipart/form-data; boundary=x').parts[0]?.filename;
}

function lastSegment(url: string): string | undefined {
  let last: string | undefined;
  try {
    last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last && decodeURIComponent(last);
  } catch {
    return last; // a bad escape: as it is
  }
}

/** Extensions per type, the usual one first; the others are kept when the name already has them. */
const SNIFFED_EXT: Record<SniffedType, string[]> = {
  png: ['.png'], jpeg: ['.jpg', '.jpeg', '.jpe', '.jfif'], gif: ['.gif'], webp: ['.webp'], bmp: ['.bmp', '.dib'], ico: ['.ico', '.cur'], avif: ['.avif'], pdf: ['.pdf'],
};
const DECLARED_EXT = new Map<string, string[]>([
  ['image/png', SNIFFED_EXT.png], ['image/jpeg', SNIFFED_EXT.jpeg], ['image/gif', SNIFFED_EXT.gif], ['image/webp', SNIFFED_EXT.webp],
  ['image/bmp', SNIFFED_EXT.bmp], ['image/x-icon', SNIFFED_EXT.ico], ['image/vnd.microsoft.icon', SNIFFED_EXT.ico], ['image/avif', SNIFFED_EXT.avif],
  ['image/svg+xml', ['.svg']], ['image/heic', ['.heic']], ['image/tiff', ['.tiff', '.tif']], ['application/pdf', SNIFFED_EXT.pdf],
  ['application/json', ['.json', '.geojson', '.map']], ['text/json', ['.json']], ['application/x-ndjson', ['.ndjson', '.jsonl']],
  ['text/html', ['.html', '.htm']], ['application/xhtml+xml', ['.xhtml', '.html']], ['application/xml', ['.xml']], ['text/xml', ['.xml']],
  ['text/plain', ['.txt', '.log', '.md', '.csv']], ['text/csv', ['.csv']], ['text/markdown', ['.md']], ['text/css', ['.css']],
  ['text/javascript', ['.js', '.mjs']], ['application/javascript', ['.js', '.mjs']], ['application/x-www-form-urlencoded', ['.txt']],
  ['application/zip', ['.zip']], ['application/gzip', ['.gz', '.tgz']], ['application/x-gzip', ['.gz', '.tgz']],
  ['application/x-protobuf', ['.pb', '.bin']], ['application/protobuf', ['.pb', '.bin']],
  ['audio/mpeg', ['.mp3']], ['audio/mp4', ['.m4a', '.mp4']], ['audio/aac', ['.aac']], ['audio/wav', ['.wav']], ['audio/x-wav', ['.wav']], ['audio/ogg', ['.ogg']],
  ['video/mp4', ['.mp4', '.m4v']], ['video/webm', ['.webm']], ['video/quicktime', ['.mov']],
  ['font/woff', ['.woff']], ['font/woff2', ['.woff2']], ['font/ttf', ['.ttf']], ['font/otf', ['.otf']],
]);

function declaredExt(contentType: string | undefined): string[] | undefined {
  const ct = (contentType ?? '').split(';', 1)[0].trim().toLowerCase();
  return DECLARED_EXT.get(ct) ?? (ct.endsWith('+json') ? ['.json'] : ct.endsWith('+xml') ? ['.xml'] : undefined);
}

const DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)\s*(?:\.|$)/i;

/** The base name of `raw` with safe characters only and without leading dots; '' when nothing is left. */
export function safeBaseName(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const base = (raw.split(/[\\/]+/).filter((s) => s.trim()).pop() ?? '').replace(/[^A-Za-z0-9._ -]/g, '_');
  let from = 0;
  let to = base.length;
  while (from < to && (base[from] === '.' || base[from] === ' ')) from++;
  while (to > from && (base[to - 1] === '.' || base[to - 1] === ' ')) to--; // Windows drops them
  return base.slice(from, to);
}

/** The first usable name of `candidates` with the extension of the sniffed type, else of the declared one, else its own. */
export function bodyFileName(candidates: readonly (string | undefined)[], type: SniffedType | undefined, contentType: string | undefined, text = false): string {
  let base = '';
  for (const c of candidates) if ((base = safeBaseName(c))) break;
  // An extension has a letter: the ".2" of "v1.2" belongs to the name.
  const own = /^(.+)(\.(?=\d*[a-z])[a-z0-9]{1,10})$/i.exec(base);
  let ext = own?.[2] ?? '';
  const wanted = type ? SNIFFED_EXT[type] : declaredExt(contentType);
  if (wanted && !wanted.includes(ext.toLowerCase())) ext = wanted[0];
  else if (!ext) ext = text ? '.txt' : '.bin';
  return withStem(own?.[1] ?? base, ext, MAX_NAME_CHARS);
}

/** `stem` + `ext` in at most `max` characters; never a Windows device name. */
function withStem(stem: string, ext: string, max: number): string {
  const s = DEVICE_NAME.test(stem) ? `_${stem}` : stem;
  return `${s.slice(0, max - ext.length).replace(/[. ]+$/, '') || 'body'}${ext}`;
}

// ------------------------------------------------------------------ saving

export const nodeGitFs: GitignoreFs = {
  async kind(p) {
    try {
      const st = await fs.promises.lstat(p);
      return st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
    } catch {
      return undefined;
    }
  },
  readFile: (p) => fs.promises.readFile(p, 'utf8'),
};

/** The real path of `file` (it need not exist yet): its folder's real path + its name. */
export async function realTarget(file: string): Promise<string> {
  try {
    return path.join(await realPath(path.dirname(file)), path.basename(file));
  } catch {
    return path.resolve(file);
  }
}

/**
 * REVIEW-17 #5: a link at the chosen name is replaced, never followed: a cloned repo can hold one that leads out of the
 * project, and the git check looks at the name that was chosen. Then open the file with NO_FOLLOW.
 */
export async function dropLink(file: string): Promise<void> {
  const st = await fs.promises.lstat(file).catch(() => undefined);
  if (st?.isSymbolicLink()) await fs.promises.unlink(file);
}

/** Flags of `'w'`, but a link that appeared meanwhile is an error (Windows has no such flag). */
export const WRITE_NO_FOLLOW = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);

/** REVIEW-7 #9 for a body: asked when it would land in a file git would commit. */
export const BODY_GIT_WARNING = "This file would be committed: it is inside a git repository and not ignored, and it holds data from your app's traffic. Save it there anyway?";
export const BODY_CUT_WARNING = 'This body was cut at the recording limit, so the saved file will be incomplete. Save it anyway?';
export const BODY_SAVE_CONFIRM = 'Save Anyway';

export interface SaveBytesDeps {
  /** The editor's save dialog starting at `defaultPath` (absolute); resolves the chosen absolute path. */
  showSaveDialog(defaultPath: string): Promise<string | undefined>;
  /** A modal warning with one confirming button; resolves true when it was clicked. */
  confirmWarning(message: string, button: string): Promise<boolean>;
  projectRoot?(): string | undefined;
  /** Reads for the "would git commit this file?" check (default: the real file system). */
  gitFs?: GitignoreFs;
  log?(msg: string): void;
}

/**
 * The controller's `saveBytes` for both hosts: always asks where (default: the project's ignored exports folder, as for
 * exports with live values), confirms a file git would commit, writes it 0600. Resolves the path; undefined = cancelled.
 */
export async function saveBytesAs(name: string, bytes: Uint8Array, d: SaveBytesDeps): Promise<string | undefined> {
  const root = d.projectRoot?.();
  let folder = root ?? os.homedir();
  if (root) {
    try {
      folder = await ensureDirInside(root, EXPORT_DIR);
    } catch (e) {
      d.log?.(`export folder unavailable, offering the project folder: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const file = await d.showSaveDialog(path.join(folder, name));
  if (!file) return undefined;
  if ((await gitIgnoreStatus(await realTarget(file), d.gitFs ?? nodeGitFs)) === 'not-ignored' && !(await d.confirmWarning(BODY_GIT_WARNING, BODY_SAVE_CONFIRM))) return undefined;
  await dropLink(file);
  const h = await fs.promises.open(file, WRITE_NO_FOLLOW, 0o600);
  try {
    await h.chmod(0o600); // `mode` only applies to a new file; before the content goes in
    await h.writeFile(bytes);
  } finally {
    await h.close();
  }
  return file;
}

// ------------------------------------------------------------------ previews

/** The files `PreviewFiles` writes: `<name>-fi<hash>.<ext>`. Anything else in the folder is left alone. */
const OUR_FILE = /-fi[0-9a-f]{16}\.(?:png|jpg|gif|webp|bmp|ico|pdf)$/;

/** The preview folder when it is there and every step to it is a real folder; never creates it. */
function existingPreviewDir(root: string): string | undefined {
  try {
    let cur = realPathSync(root);
    for (const seg of PREVIEW_DIR.split(path.sep)) {
      cur = path.join(cur, seg);
      if (!fs.lstatSync(cur).isDirectory()) return undefined; // a symlink isn't one
    }
    return samePath(realPathSync(cur), cur) ? cur : undefined;
  } catch {
    return undefined;
  }
}

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? 'error';

/**
 * Removes our files in the preview folder except the `keep` newest. Regular files only. Never throws: a file that can't
 * be removed (open in a viewer that locks it) is left for the next time (REVIEW-17 #6). Returns how many were left.
 */
function sweep(root: string, keep: number): number {
  const dir = existingPreviewDir(root);
  if (!dir) return 0;
  const ours: { file: string; at: bigint }[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // gone meanwhile
  }
  for (const name of names) {
    if (!OUR_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file, { bigint: true });
      if (st.isFile()) ours.push({ file, at: st.mtimeNs });
    } catch {
      // gone meanwhile
    }
  }
  ours.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  let left = 0;
  for (const { file } of ours.slice(keep)) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      left++;
    }
  }
  return left;
}

/** Whether `file` is a regular file with exactly these bytes. */
function holds(file: string, bytes: Buffer): boolean {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && st.size === bytes.length && fs.readFileSync(file).equals(bytes);
  } catch {
    return false;
  }
}

/** The files `openBody` hands to a viewer: at most PREVIEW_MAX_FILES, emptied on start, Clear and dispose. */
export class PreviewFiles {
  /** The project folders used in this session (the open project can change). */
  private readonly roots = new Set<string>();
  /** Bumped by `clear`: a write that was under way leaves nothing behind. */
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly projectRoot: () => string | undefined,
    private readonly log: (msg: string) => void = () => {},
  ) {
    this.clear(); // what a crashed session left
  }

  /** Checks that `f` may be opened (CONTRACTS §25.3), writes it (0600) and resolves its path. Throws a readable Error. */
  async write(f: BodyFile): Promise<{ file: string; type: PreviewType }> {
    if (f.truncated) throw new Error(TRUNCATED_NOT_OPENABLE);
    const type = sniffType(f.bytes);
    if (!type || type === 'avif') throw new Error(NOT_OPENABLE);
    const root = this.projectRoot();
    if (!root) throw new Error(NO_PROJECT_FOR_PREVIEW);
    const started = this.generation;
    const dir = await ensureDirInside(root, PREVIEW_DIR);
    if (this.disposed || started !== this.generation) throw new Error('The traffic was cleared before the file was opened.');
    // No `await` from here on: nothing (Clear, another write) comes in between.
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best effort: the files are 0600
    }
    this.report(sweep(root, this.roots.has(root) ? PREVIEW_MAX_FILES - 1 : 0));
    this.roots.add(root);
    try {
      fs.writeFileSync(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' }); // REVIEW-17 #11: not every repo ignores .dart_tool
    } catch {
      // there already
    }
    // The same body has the same name, so opening it again shows the same tab.
    const ext = SNIFFED_EXT[type][0];
    const hash = crypto.createHash('sha256').update(f.bytes).digest('hex').slice(0, 16);
    const file = path.join(dir, withStem(f.name.replace(/\.[^.]*$/, ''), `-fi${hash}${ext}`, MAX_NAME_CHARS));
    try {
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.rmSync(file);
      fs.writeFileSync(file, f.bytes, { flag: 'wx', mode: 0o600 }); // `wx`: never follows or replaces what is there
    } catch (e) {
      // the same body, still open in a viewer that locks it: show that file again
      if (!holds(file, f.bytes)) throw new Error(`The preview file could not be written (${codeOf(e)}). Save the body instead.`);
    }
    return { file, type };
  }

  /** Removes every preview this module wrote. Synchronous, so it also completes while the host shuts down. */
  clear(): void {
    this.generation++;
    const roots = new Set(this.roots);
    try {
      const root = this.projectRoot();
      if (root) roots.add(root);
    } catch {
      // no project now: the folders used before are still emptied
    }
    let left = 0;
    for (const r of roots) left += sweep(r, 0);
    this.report(left);
  }

  private report(left: number): void {
    if (left) this.log(`${left} preview file${left === 1 ? '' : 's'} could not be removed (still open?); tried again later`);
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
