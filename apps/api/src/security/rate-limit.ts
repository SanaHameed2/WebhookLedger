export interface LimitResult {
  readonly allowed: boolean;
  readonly retryAfterSec: number;
}

/**
 * Fixed-window counter, in memory. Good enough to blunt online password guessing on a single instance.
 * KNOWN GAP: per-process state. With several API instances the effective limit multiplies; the Redis-backed
 * limiter arrives with ingest in M3 and replaces this.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  consume(key: string): LimitResult {
    const t = this.now();
    if (this.windows.size > 10_000) this.sweep(t);
    let w = this.windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + this.windowMs };
      this.windows.set(key, w);
    }
    w.count += 1;
    return { allowed: w.count <= this.max, retryAfterSec: Math.max(1, Math.ceil((w.resetAt - t) / 1000)) };
  }

  private sweep(t: number): void {
    for (const [k, w] of this.windows) if (w.resetAt <= t) this.windows.delete(k);
  }
}
