export interface LimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSec: number;
}

/** Fixed-window counter keyed by an arbitrary string. Implementations: in-memory (dev/tests) and Redis. */
export interface AsyncLimiter {
  consume(key: string, max: number, windowSec: number): Promise<LimitDecision>;
}

/** Per-process limiter. Fine for a single instance and for tests; use the Redis limiter when running several. */
export class MemoryFixedWindowLimiter implements AsyncLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  consume(key: string, max: number, windowSec: number): Promise<LimitDecision> {
    const t = this.now();
    if (this.windows.size > 10_000) for (const [k, w] of this.windows) if (w.resetAt <= t) this.windows.delete(k);
    let w = this.windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + windowSec * 1000 };
      this.windows.set(key, w);
    }
    w.count += 1;
    return Promise.resolve({ allowed: w.count <= max, retryAfterSec: Math.max(1, Math.ceil((w.resetAt - t) / 1000)) });
  }
}

/**
 * Availability over strictness: if the limiter backend is slow or down, requests are ALLOWED (and the error
 * is reported). Events are still durably stored and bounded by the outbox backpressure check, so a Redis
 * outage degrades rate limiting, not ingestion.
 */
export class FailOpenLimiter implements AsyncLimiter {
  private readonly inner: AsyncLimiter;
  private readonly onError: (err: unknown) => void;
  private readonly timeoutMs: number;

  constructor(inner: AsyncLimiter, onError: (err: unknown) => void, timeoutMs = 250) {
    this.inner = inner;
    this.onError = onError;
    this.timeoutMs = timeoutMs;
  }

  async consume(key: string, max: number, windowSec: number): Promise<LimitDecision> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("limiter timeout")), this.timeoutMs);
      });
      return await Promise.race([this.inner.consume(key, max, windowSec), timeout]);
    } catch (err) {
      this.onError(err);
      return { allowed: true, retryAfterSec: 0 };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
