/**
 * Opens two texts side by side in VS Code's diff editor: recordings (CONTRACTS §12.5) and requests (§25.5). They are
 * served from read-only virtual documents (no temp files holding traffic on disk).
 */
import * as vscode from 'vscode';
import { diffText } from './diff';
import type { Recording } from './types';

export const RECORDING_DIFF_SCHEME = 'flutter-intercept-recording';
const MAX_DOCS = 20;

const docs = new Map<string, string>(); // uri path + query → text
let registration: vscode.Disposable | undefined;
let seq = 0;

function ensureProvider(): void {
  if (registration) return;
  const provider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: (uri) => docs.get(`${uri.path}?${uri.query}`) ?? '',
  };
  registration = vscode.workspace.registerTextDocumentContentProvider(RECORDING_DIFF_SCHEME, provider);
}

function put(name: string, query: string, text: string): vscode.Uri {
  const label = name.replace(/[\\/:*?"<>|#%\0-\x1f]+/g, '-').slice(0, 80) || query;
  const uri = vscode.Uri.from({ scheme: RECORDING_DIFF_SCHEME, path: `/${label}.txt`, query });
  docs.set(`${uri.path}?${uri.query}`, text);
  while (docs.size > MAX_DOCS) docs.delete(docs.keys().next().value as string);
  return uri;
}

/** Opens `vscode.diff` with recording `a` on the left and `b` on the right. */
export async function openRecordingDiff(a: Recording, b: Recording): Promise<void> {
  ensureProvider();
  const n = ++seq;
  const left = put(a.name, `${a.id}-${n}`, diffText(a));
  const right = put(b.name, `${b.id}-${n}`, diffText(b));
  await vscode.commands.executeCommand('vscode.diff', left, right, `Recordings: ${a.name} ↔ ${b.name}`, { preview: true });
}

/** CONTRACTS §25.5: any two texts (already redacted: editors expose open documents to other tools). */
export async function openTextDiff(title: string, left: { name: string; content: string }, right: { name: string; content: string }): Promise<void> {
  ensureProvider();
  const n = ++seq;
  const uris = [left, right].map((d, i) => put(d.name.replace(/\.txt$/, ''), `${n}-${i + 1}`, d.content));
  await vscode.commands.executeCommand('vscode.diff', uris[0], uris[1], title, { preview: true });
}

/** Unregisters the content provider (extension deactivate); safe to call more than once. */
export function disposeRecordingDiffs(): void {
  registration?.dispose();
  registration = undefined;
  docs.clear();
}
