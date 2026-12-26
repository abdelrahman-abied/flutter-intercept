/**
 * A launch that couldn't be prepared goes on without interception, in both hosts; this is what the user reads about it (for
 * example that a link is planted where the generated entry goes). No vscode.
 */
const MAX_REASON_CHARS = 500;
/** Several apps started together fail for the same reason: the same sentence is shown once. */
const SAME_MS = 10_000;

export function launchProblemText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error: /, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return `Flutter Intercept: this launch runs without interception: ${text.slice(0, MAX_REASON_CHARS).replace(/\.$/, '') || 'unknown problem'}.`;
}

/**
 * Holds the problem of a launch that `events` (PrepareDeps.events) gets as failed until `started`, when a session begins: Dart-Code's
 * launches pass our hook twice, and when the other pass does intercept the launch, there is nothing to tell. The list stays an
 * ordinary array.
 */
export function showLaunchErrors<T extends { result: string; reason?: string }>(events: T[], show: (message: string) => void, now: () => number = Date.now): { events: T[]; started(): void } {
  let last: { text: string; at: number } | undefined;
  let waiting: string | undefined;
  Object.defineProperty(events, 'push', {
    configurable: true,
    value: (...added: T[]) => {
      for (const e of added) {
        if (e.result === 'error') waiting = launchProblemText(e.reason ?? '');
        else if (e.result === 'rewrite') waiting = undefined;
      }
      return Array.prototype.push.apply(events, added);
    },
  });
  return {
    events,
    started() {
      const text = waiting;
      waiting = undefined;
      if (!text || (last?.text === text && Math.abs(now() - last.at) < SAME_MS)) return;
      last = { text, at: now() };
      show(text);
    },
  };
}
