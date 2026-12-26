// What the tests need to check the same on macOS, Linux and Windows (CONTRACTS §28.5).
import { spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { expect } from 'vitest';

export const WINDOWS = process.platform === 'win32';

/** A new temp folder by its real path, as the product names it: macOS links /var, Windows has short names (`RUNNER~1`) that only the native call resolves. */
export function tempRoot(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Windows has no POSIX modes (Node reports 0666 for every writable file): the user's own folders are private there by their ACL. */
export function expectMode(p: string, mode: number): void {
  const { mode: got } = fs.statSync(p); // the file must be there on every system
  if (!WINDOWS) expect(got & 0o777, p).toBe(mode);
}

/** The absolute path a test writes as `/pub/x`, as a URL: with a drive on Windows, which a `file:` URL needs there. */
export function fileUri(p: string): string {
  return pathToFileURL(path.resolve(p)).href;
}

/** Windows keeps a folder busy for a moment after the process that ran in it was killed. */
export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

/** A path as VS Code's `Uri.fsPath` has it: with a small drive letter on Windows. */
export function editorPath(p: string): string {
  return path.resolve(p).replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
}

/** Ends a program with the ones it started: `dart run` runs the program in a second process on Windows, which would live on in the test's folder. */
export function killTree(child: ChildProcess | undefined): void {
  if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (WINDOWS) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
  child.kill('SIGKILL');
}
