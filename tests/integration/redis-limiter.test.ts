import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { RedisFixedWindowLimiter, connectRedisOrNull } from "../../apps/api/src/security/redis-limiter.js";

// Runs only when a Redis is reachable (CI service container, Memurai/WSL locally). Skips otherwise, loudly.
const redis = await connectRedisOrNull(process.env["REDIS_URL"] ?? "redis://localhost:6379");
if (!redis) process.stderr.write("[redis-limiter.test] Redis not reachable: skipping Redis-backed limiter tests\n");
afterAll(async () => { await redis?.quit(); });

describe.skipIf(!redis)("RedisFixedWindowLimiter (real Redis)", () => {
  const key = () => `test:${randomBytes(6).toString("hex")}`;

  it("counts per key, blocks after max, and reports Retry-After", async () => {
    const t = 1_700_000_000_000;
    const l = new RedisFixedWindowLimiter(redis!, () => t);
    const k = key();
    expect((await l.consume(k, 2, 60)).allowed).toBe(true);
    expect((await l.consume(k, 2, 60)).allowed).toBe(true);
    const blocked = await l.consume(k, 2, 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(blocked.retryAfterSec <= 60).toBe(true);
    expect((await l.consume(key(), 2, 60)).allowed).toBe(true); // other key unaffected
  });

  it("starts a fresh window when the time bucket changes", async () => {
    let t = 1_700_000_000_000;
    const l = new RedisFixedWindowLimiter(redis!, () => t);
    const k = key();
    expect((await l.consume(k, 1, 60)).allowed).toBe(true);
    expect((await l.consume(k, 1, 60)).allowed).toBe(false);
    t += 61_000;
    expect((await l.consume(k, 1, 60)).allowed).toBe(true);
  });

  it("is atomic under concurrency: exactly `max` of N parallel callers pass", async () => {
    const l = new RedisFixedWindowLimiter(redis!, () => 1_700_000_000_000);
    const k = key();
    const results = await Promise.all(Array.from({ length: 50 }, () => l.consume(k, 10, 60)));
    expect(results.filter((r) => r.allowed).length).toBe(10);
  });

  it("never leaves a counter without an expiry", async () => {
    const l = new RedisFixedWindowLimiter(redis!, () => 1_700_000_000_000);
    const k = key();
    await l.consume(k, 5, 60);
    const bucket = Math.floor(1_700_000_000_000 / 60_000);
    const ttl = await redis!.ttl(`wl:rl:${k}:${bucket}`);
    expect(ttl > 0 && ttl <= 120).toBe(true);
  });
});
