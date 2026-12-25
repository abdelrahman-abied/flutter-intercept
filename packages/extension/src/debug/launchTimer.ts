/** Launch times for the log (CONTRACTS §25.7). Pure (no `vscode` import), never throws; nothing leaves the machine. */

/** Whole milliseconds, never negative or NaN (a clock may misbehave; a launch must not notice). */
const whole = (ms: number) => Math.max(0, Math.round(ms) || 0);

/** Where the time of one `prepareLaunch` went. Starts with its construction. */
export class LaunchTimer {
  private readonly started: number;
  private last: number;
  private readonly steps = new Map<string, number>();

  constructor(private readonly now: () => number = () => performance.now()) {
    this.started = this.last = now();
  }

  /**
   * `step` ends now: it gets the time since the previous mark (repeated marks add up). Without a name that time only
   * counts in the total.
   */
  mark(step?: string): void {
    const t = this.now();
    if (step) this.steps.set(step, (this.steps.get(step) ?? 0) + Math.max(0, t - this.last));
    this.last = t;
  }

  /** `launch prepared in 312 ms: proxy 120, ca 2, device 41, lan 0, entry 12, adb 130`; only steps that ran, in order. */
  summary(): string {
    const steps = [...this.steps].map(([step, ms]) => `${step} ${whole(ms)}`).join(', ');
    return `launch prepared in ${whole(this.now() - this.started)} ms${steps ? `: ${steps}` : ''}`;
  }
}

/** Launches still waiting for their first request; older ones are forgotten. */
const MAX_WAITING = 20;

/** `first request 2.4 s after launch`, at most once per launch. Times are epoch ms, like `Exchange.startedAt`. */
export class FirstRequestTimer {
  /** Launch times by session key, oldest first. */
  private readonly waiting = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * A launch starts next to a session that is still running: requests don't say which app sent them, so the first one can't
   * be told (REVIEW-17 #11). Nothing is waited for any more.
   */
  ambiguous(): void {
    this.waiting.clear();
  }

  /** A launch starts now. The same key again starts over. */
  launched(sessionKey = ''): void {
    this.waiting.delete(sessionKey);
    this.waiting.set(sessionKey, this.now());
    if (this.waiting.size > MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value as string);
  }

  /**
   * An app request that started at `startedAt`: the text to log when it is the first one of a launch, else undefined.
   * Without `sessionKey` the request counts for the latest launch before it, and the launches before that one are no
   * longer waited for (their requests could not be told apart).
   */
  request(startedAt: number, sessionKey?: string): string | undefined {
    if (!Number.isFinite(startedAt)) return undefined;
    let launchedAt: number | undefined;
    for (const [key, at] of this.waiting) {
      if ((sessionKey !== undefined && key !== sessionKey) || at > startedAt) continue;
      launchedAt = at;
      this.waiting.delete(key);
    }
    return launchedAt === undefined ? undefined : `first request ${((startedAt - launchedAt) / 1000).toFixed(1)} s after launch`;
  }
}
