/**
 * CONTRACTS §27.3: hot restart. Only the IDE's plugin can do it (`restartApp`, one session at a time); the resilience check
 * ("Restart the app between tests") and the agent tool `hot_restart` ask for it here. Same answers as the VS Code launcher
 * (packages/extension/src/agent/launch.ts).
 */
import { AgentToolError } from '../../extension/src/agent/types';
import { createCheckRestart } from '../../extension/src/ui/apps';

/** The plugin answers within 90 s; this is for one that doesn't. */
export const CHECK_RESTART_LIMIT_MS = 95_000;
/** MCP clients give up on a call after 60 s by default: with more, the agent never got our explanation. */
export const AGENT_RESTART_LIMIT_MS = 45_000;
const MAX_REASON = 300;

export interface RestarterDeps {
  /** `init.capabilities.restart`. */
  available: boolean;
  /** For texts: the IDE's name. */
  ide(): string;
  sessions(): { id: string; mode: string }[];
  /** CONTRACTS §27.2: the app (process) of a session, when it is known. */
  appOf(sessionId: string): string | undefined;
  /** The plugin's `restartApp`: resolves when the app has restarted, rejects with a readable sentence. */
  request(sessionId: string): Promise<unknown>;
}

export interface Restarter {
  /** A debug session (of `app`) runs, and the plugin can restart it. */
  canRestart(app?: string): boolean;
  /** For the check: every app in debug mode, or `app` alone; rejects when one of them didn't restart. */
  restartAll(app?: string): Promise<void>;
  /** The agent tool `hot_restart`: one session, or all of them. */
  hotRestart(sessionId?: string): Promise<{ restarted: number; errors?: string[] }>;
}

const oneLine = (e: unknown): string => {
  const text = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim();
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON)}…` : text || 'the IDE gave no reason';
};

export function createRestarter(deps: RestarterDeps): Restarter {
  function restart(sessionId: string, limitMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer from the IDE after ${Math.round(limitMs / 1000)} s (the app may still have restarted: check its requests)`)), limitMs);
      deps.request(sessionId).then(
        () => (clearTimeout(timer), resolve()),
        (e: unknown) => (clearTimeout(timer), reject(new Error(oneLine(e)))),
      );
    });
  }

  const check = createCheckRestart({
    sessions: () => (deps.available ? deps.sessions() : []),
    restart: (id) => restart(id, CHECK_RESTART_LIMIT_MS),
    appOf: (id) => deps.appOf(id),
  });

  return {
    canRestart: check.canRestart,
    restartAll: check.restart,

    async hotRestart(sessionId) {
      const ide = deps.ide() || 'this IDE';
      if (!deps.available) {
        throw new AgentToolError(`hot_restart is not available in ${ide}: its Flutter plugin offers no restart that Flutter Intercept knows. Use the IDE's Hot Restart button.`, 'state');
      }
      const all = deps.sessions();
      const list = sessionId === undefined ? all : all.filter((s) => s.id === sessionId);
      if (!list.length) {
        if (sessionId !== undefined) throw new AgentToolError(`No running intercepted session ${sessionId.slice(0, 100)} (see get_status).`, 'not_found');
        throw new AgentToolError("No running intercepted session to hot restart: the user starts the app with the IDE's Run or Debug button first.", 'state');
      }
      // All at once: one that doesn't answer must not use up the time of the others.
      const results = await Promise.all(
        list.map(async (s): Promise<string | undefined> => {
          if (s.mode !== 'debug') return `${s.id}: hot restart needs a debug-mode Flutter session (this one is ${s.mode})`;
          try {
            await restart(s.id, AGENT_RESTART_LIMIT_MS);
            return undefined;
          } catch (e) {
            return `${s.id}: ${oneLine(e)}`;
          }
        }),
      );
      const errors = results.filter((x) => x !== undefined);
      const restarted = results.length - errors.length;
      if (!restarted) throw new AgentToolError(`Hot restart failed: ${errors.join('; ')}`, 'state');
      return errors.length ? { restarted, errors } : { restarted };
    },
  };
}
