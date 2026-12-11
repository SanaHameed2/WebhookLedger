import { Redis } from "ioredis";
import type { AsyncLimiter, LimitDecision } from "./limiter.js";

/**
 * Shared across API instances. Fixed window: allows up to 2x `max` across a window boundary (documented
 * trade-off; a sliding window costs a Lua script or sorted sets for little practical gain here).
 * INCR and EXPIRE are sent in one MULTI so a key can never be left without a TTL.
 */
export class RedisFixedWindowLimiter implements AsyncLimiter {
  private readonly redis: Redis;
  private readonly now: () => number;

  constructor(redis: Redis, now: () => number = Date.now) {
    this.redis = redis;
    this.now = now;
  }

  async consume(key: string, max: number, windowSec: number): Promise<LimitDecision> {
    const nowMs = this.now();
    const windowMs = windowSec * 1000;
    const bucket = Math.floor(nowMs / windowMs);
    const redisKey = `wl:rl:${key}:${bucket}`;
    const reply = await this.redis.multi().incr(redisKey).expire(redisKey, windowSec * 2).exec();
    const count = Number(reply?.[0]?.[1]);
    if (!Number.isFinite(count)) throw new Error("unexpected Redis reply");
    const retryAfterSec = Math.max(1, Math.ceil(((bucket + 1) * windowMs - nowMs) / 1000));
    return { allowed: count <= max, retryAfterSec };
  }
}

/** Connects with a short timeout and no retries. Returns null when Redis is unreachable (used by tests and probes). */
export async function connectRedisOrNull(url: string, timeoutMs = 750): Promise<Redis | null> {
  const redis = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    connectTimeout: timeoutMs,
    enableOfflineQueue: false,
  });
  redis.on("error", () => undefined);
  try {
    await redis.connect();
    await redis.ping();
    return redis;
  } catch {
    redis.disconnect();
    return null;
  }
}
