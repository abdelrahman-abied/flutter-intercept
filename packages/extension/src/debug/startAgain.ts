/**
 * CONTRACTS §28.1, `restart-app`: stops a debug session and starts the same launch again, so that it passes our hook. The debugger's
 * own "Restart" is only a hot restart: the app keeps the entry it was built with. `vscode` is injected.
 */
import type * as vscodeTypes from 'vscode';
import { withoutInterception, type DebugConfig } from './rewrite';

type Session = Pick<vscodeTypes.DebugSession, 'id' | 'configuration' | 'workspaceFolder'>;

export interface StartAgainVscode {
  startDebugging(folder: vscodeTypes.WorkspaceFolder | undefined, config: vscodeTypes.DebugConfiguration): Thenable<boolean>;
  stopDebugging(session: vscodeTypes.DebugSession): Thenable<void>;
  onDidTerminateDebugSession(l: (s: { id: string }) => void): { dispose(): unknown };
}

const STOP_MS = 15_000;

/** The launch of a session as it was before anybody touched it; Dart-Code's own "Rerun" passes its result on in the same way. */
export function launchOf(session: Pick<Session, 'configuration'>): vscodeTypes.DebugConfiguration {
  const config = withoutInterception(session.configuration as DebugConfig);
  for (const k of Object.keys(config)) if (k.startsWith('__')) delete config[k]; // VS Code's own notes about the running session
  return config as vscodeTypes.DebugConfiguration;
}

export async function startAgain(debug: StartAgainVscode, session: Session, stopMs = STOP_MS): Promise<void> {
  const config = launchOf(session);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended: { dispose(): unknown } | undefined;
  try {
    const over = new Promise<boolean>((resolve) => {
      ended = debug.onDidTerminateDebugSession((s) => s.id === session.id && resolve(true));
      timer = setTimeout(() => resolve(false), stopMs);
    });
    // It can be refused with "Canceled" when the session ends by itself meanwhile: what counts is whether it ended.
    await Promise.resolve(debug.stopDebugging(session as vscodeTypes.DebugSession)).catch(() => undefined);
    if (!(await over)) throw new Error('The app did not stop. Stop it yourself, then start it again.');
  } finally {
    clearTimeout(timer);
    ended?.dispose();
  }
  if (!(await debug.startDebugging(session.workspaceFolder, config))) throw new Error('The app was stopped but could not be started again. Start it yourself.');
}
