// CONTRACTS §28.1, `restart-app`: the same launch, through our hook again.
import { describe, expect, it, vi } from 'vitest';
import { launchOf, startAgain, type StartAgainVscode } from '../../src/debug/startAgain';

function fake(o: { stop?: () => Promise<void>; starts?: boolean } = {}) {
  const calls: unknown[][] = [];
  const listeners = new Set<(s: { id: string }) => void>();
  const end = (id: string) => [...listeners].forEach((l) => l({ id }));
  const debug: StartAgainVscode = {
    startDebugging: async (...a) => (calls.push(['start', ...a]), o.starts ?? true),
    stopDebugging: async (s) => {
      calls.push(['stop', (s as { id: string }).id]);
      await (o.stop ?? (async () => end(s.id)))();
    },
    onDidTerminateDebugSession: (l) => (listeners.add(l), { dispose: () => listeners.delete(l) }),
  };
  return { debug, calls, end, listeners };
}
const folder = { name: 'demo' } as never;
const session = (configuration: object) => ({ id: 's1', workspaceFolder: folder, configuration: { type: 'dart', name: 'x', request: 'launch', ...configuration } }) as never;

describe('stop and start again', () => {
  it('waits for the end of this session, then starts the launch as the user wrote it', async () => {
    const f = fake({ stop: async () => undefined });
    const done = startAgain(f.debug, session({ program: '/app/.dart_tool/flutter_intercept/entry_1.dart', flutterInterceptOriginalProgram: '/app/lib/main.dart', flutterInterceptPort: 9123, __sessionId: 'q', toolArgs: ['--flavor', 'dev'] }));
    await vi.waitFor(() => expect(f.calls).toEqual([['stop', 's1']]));
    f.end('another');
    await new Promise((r) => setTimeout(r, 5));
    expect(f.calls).toHaveLength(1);
    f.end('s1');
    await done;
    expect(f.calls[1]).toEqual(['start', folder, { type: 'dart', name: 'x', request: 'launch', program: '/app/lib/main.dart', toolArgs: ['--flavor', 'dev'] }]);
    expect(f.listeners.size).toBe(0);
  });

  it('a session that was never ours stays as it is, and is not changed', () => {
    const configuration = { type: 'dart', name: 'x', request: 'launch', program: '/app/lib/main.dart', __restart: true };
    expect(launchOf({ configuration })).toEqual({ type: 'dart', name: 'x', request: 'launch', program: '/app/lib/main.dart' });
    expect(configuration.__restart).toBe(true);
  });

  it('"Canceled" of a session that ended is no failure', async () => {
    const f = fake();
    f.debug.stopDebugging = async () => (f.end('s1'), Promise.reject(new Error('Canceled')));
    await startAgain(f.debug, session({}));
    expect(f.calls.map((c) => c[0])).toEqual(['start']);
  });

  it('an app that does not stop is not started twice', async () => {
    const f = fake({ stop: async () => undefined });
    await expect(startAgain(f.debug, session({}), 20)).rejects.toThrow('did not stop');
    expect(f.calls.map((c) => c[0])).toEqual(['stop']);
    expect(f.listeners.size).toBe(0);
  });

  it('a launch that is refused is told', async () => {
    await expect(startAgain(fake({ starts: false }).debug, session({}))).rejects.toThrow('could not be started again');
  });
});
