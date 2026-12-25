import type { Redis } from "ioredis";
import type { AsyncLimiter } from "@wl/queue";

/** Storage for breaker counters. Redis in production; an in-memory fake in unit tests. */
export interface BreakerStore {
  /** INCR the key and (re)set its TTL in one round trip. Returns the new count. */
  incrWithTtl(key: string, ttlMs: number): Promise<number>;
  /** Remaining milliseconds on the key, or 0 when absent. */
  pttl(key: string): Promise<number>;
  setWithTtl(key: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
}

export interface BreakerOptions {
  /** Retryable failures within `windowMs` that open the breaker. */
  readonly threshold: number;
  readonly windowMs: number;
  /** How long the destination is left alone once open (plus jitter). */
  readonly openMs: number;
  readonly jitterMs: number;
  readonly random: () => number;
}

const failKey = (key: string): string => `wl:cb:fail:${key}`;
const openKey = (key: string): string => `wl:cb:open:${key}`;

/** Per-destination circuit breaker. Keys are `tenantId:host`, so one bad endpoint never blocks other tenants. */
export class DestinationBreaker {
  private readonly store: BreakerStore;
  private readonly opts: BreakerOptions;

  constructor(store: BreakerStore, opts: BreakerOptions) {
    this.store = store;
    this.opts = opts;
  }

  /** Milliseconds the breaker stays open for this destination; 0 means closed. */
  async openForMs(key: string): Promise<number> {
    return this.store.pttl(openKey(key));
  }

  async recordFailure(key: string): Promise<void> {
    const failures = await this.store.incrWithTtl(failKey(key), this.opts.windowMs);
    if (failures >= this.opts.threshold) {
      const jitter = Math.floor(this.opts.random() * this.opts.jitterMs);
      await this.store.setWithTtl(openKey(key), this.opts.openMs + jitter);
      await this.store.del(failKey(key));
    }
  }

  async recordSuccess(key: string): Promise<void> {
    await this.store.del(failKey(key));
  }
}

export type Admission = { readonly admitted: true } | { readonly admitted: false; readonly delayMs: number };

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("gate timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });

/**
 * Decides whether a destination may be contacted right now.
 *  - Open breaker: deferred for the remaining open time.
 *  - Over the per-destination rate: deferred until the next window.
 * Any error or timeout from Redis ALLOWS the attempt (fail open) and is reported through onError.
 */
export class DestinationGate {
  private readonly breaker: DestinationBreaker;
  private readonly limiter: AsyncLimiter;
  private readonly ratePerMin: number;
  private readonly timeoutMs: number;
  private readonly onError: (err: unknown) => void;

  constructor(breaker: DestinationBreaker, limiter: AsyncLimiter, ratePerMin: number, onError: (err: unknown) => void, timeoutMs = 250) {
    this.breaker = breaker;
    this.limiter = limiter;
    this.ratePerMin = ratePerMin;
    this.onError = onError;
    this.timeoutMs = timeoutMs;
  }

  async admit(key: string): Promise<Admission> {
    try {
      const open = await withTimeout(this.breaker.openForMs(key), this.timeoutMs);
      if (open > 0) return { admitted: false, delayMs: open };
      const decision = await withTimeout(this.limiter.consume(`dest:${key}`, this.ratePerMin, 60), this.timeoutMs);
      if (!decision.allowed) return { admitted: false, delayMs: Math.max(1, decision.retryAfterSec) * 1000 };
      return { admitted: true };
    } catch (err) {
      this.onError(err);
      return { admitted: true };
    }
  }

  /** Never throws: a failing breaker must not fail the delivery. */
  async report(key: string, outcome: "success" | "retryable"): Promise<void> {
    try {
      if (outcome === "success") await withTimeout(this.breaker.recordSuccess(key), this.timeoutMs);
      else await withTimeout(this.breaker.recordFailure(key), this.timeoutMs);
    } catch (err) {
      this.onError(err);
    }
  }
}

/** Redis-backed breaker store. Keys are `wl:cb:fail:*` and `wl:cb:open:*`. */
export class RedisBreakerStore implements BreakerStore {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  async incrWithTtl(key: string, ttlMs: number): Promise<number> {
    // INCR and PEXPIRE in one MULTI: a counter can never be left without a TTL.
    const reply = await this.redis.multi().incr(key).pexpire(key, ttlMs).exec();
    const n = Number(reply?.[0]?.[1]);
    if (!Number.isFinite(n)) throw new Error("unexpected Redis reply");
    return n;
  }

  async pttl(key: string): Promise<number> {
    return Math.max(0, await this.redis.pttl(key));
  }

  async setWithTtl(key: string, ttlMs: number): Promise<void> {
    await this.redis.set(key, "1", "PX", ttlMs);
  }

  async del(key: string): Promise<void> {
    await this.redis.del(key);
  }
}