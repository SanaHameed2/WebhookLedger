import { describe, expect, it } from "vitest";
import { DestinationBreaker, DestinationGate, type BreakerStore } from "./gate.js";

/** In-memory store with TTLs driven by a fake clock. */
class MemoryStore implements BreakerStore {
  private readonly values = new Map<string, { v: number; expiresAt: number }>();
  private readonly clock: { t: number };

  constructor(clock: { t: number }) {
    this.clock = clock;
  }

  private live(key: string): { v: number; expiresAt: number } | undefined {
    const e = this.values.get(key);
    if (!e || e.expiresAt <= this.clock.t) {
      this.values.delete(key);
      return undefined;
    }
    return e;
  }

  incrWithTtl(key: string, ttlMs: number): Promise<number> {
    const cur = this.live(key);
    const v = (cur?.v ?? 0) + 1;
    this.values.set(key, { v, expiresAt: this.clock.t + ttlMs });
    return Promise.resolve(v);
  }

  pttl(key: string): Promise<number> {
    const e = this.live(key);
    return Promise.resolve(e ? e.expiresAt - this.clock.t : 0);
  }

  setWithTtl(key: string, ttlMs: number): Promise<void> {
    this.values.set(key, { v: 1, expiresAt: this.clock.t + ttlMs });
    return Promise.resolve();
  }

  del(key: string): Promise<void> {
    this.values.delete(key);
    return Promise.resolve();
  }
}

const OPTS = { threshold: 5, windowMs: 60_000, openMs: 30_000, jitterMs: 0, random: () => 0 };

describe("destination breaker", () => {
  it("opens at the threshold and recovers after the open period", async () => {
    const clock = { t: 0 };
    const breaker = new DestinationBreaker(new MemoryStore(clock), OPTS);
    for (let i = 0; i < 4; i++) await breaker.recordFailure("t1:h");
    expect(await breaker.openForMs("t1:h")).toBe(0);
    await breaker.recordFailure("t1:h");
    expect(await breaker.openForMs("t1:h")).toBe(30_000);
    clock.t += 30_001;
    expect(await breaker.openForMs("t1:h")).toBe(0);
  });

  it("a success clears the failure counter", async () => {
    const clock = { t: 0 };
    const breaker = new DestinationBreaker(new MemoryStore(clock), OPTS);
    for (let i = 0; i < 4; i++) await breaker.recordFailure("t1:h");
    await breaker.recordSuccess("t1:h");
    for (let i = 0; i < 4; i++) await breaker.recordFailure("t1:h");
    expect(await breaker.openForMs("t1:h")).toBe(0);
  });

  it("failures outside the window do not accumulate", async () => {
    const clock = { t: 0 };
    const breaker = new DestinationBreaker(new MemoryStore(clock), OPTS);
    for (let i = 0; i < 4; i++) await breaker.recordFailure("t1:h");
    clock.t += 60_001;
    await breaker.recordFailure("t1:h");
    expect(await breaker.openForMs("t1:h")).toBe(0);
  });

  it("breakers are isolated per tenant and host", async () => {
    const clock = { t: 0 };
    const breaker = new DestinationBreaker(new MemoryStore(clock), OPTS);
    for (let i = 0; i < 5; i++) await breaker.recordFailure("t1:bad.example");
    expect(await breaker.openForMs("t1:bad.example")).toBeGreaterThan(0);
    expect(await breaker.openForMs("t2:bad.example")).toBe(0);
    expect(await breaker.openForMs("t1:good.example")).toBe(0);
  });
});

describe("destination gate", () => {
  const closedBreaker = (): DestinationBreaker => new DestinationBreaker(new MemoryStore({ t: 0 }), OPTS);

  it("defers without consulting the limiter while the breaker is open", async () => {
    const clock = { t: 0 };
    const breaker = new DestinationBreaker(new MemoryStore(clock), OPTS);
    for (let i = 0; i < 5; i++) await breaker.recordFailure("k");
    let limiterCalls = 0;
    const gate = new DestinationGate(breaker, { consume: async () => { limiterCalls++; return { allowed: true, retryAfterSec: 0 }; } }, 600, () => undefined);
    const a = await gate.admit("k");
    expect(a).toEqual({ admitted: false, delayMs: 30_000 });
    expect(limiterCalls).toBe(0);
  });

  it("defers until the next window when the per-destination rate is exceeded", async () => {
    const gate = new DestinationGate(closedBreaker(), { consume: async () => ({ allowed: false, retryAfterSec: 7 }) }, 600, () => undefined);
    expect(await gate.admit("k")).toEqual({ admitted: false, delayMs: 7_000 });
  });

  it("admits when closed and under the rate", async () => {
    const gate = new DestinationGate(closedBreaker(), { consume: async () => ({ allowed: true, retryAfterSec: 1 }) }, 600, () => undefined);
    expect(await gate.admit("k")).toEqual({ admitted: true });
  });

  it("fails open when the limiter throws, and reports the error", async () => {
    const errors: unknown[] = [];
    const gate = new DestinationGate(closedBreaker(), { consume: async () => { throw new Error("redis down"); } }, 600, (e) => errors.push(e));
    expect(await gate.admit("k")).toEqual({ admitted: true });
    expect(errors).toHaveLength(1);
  });

  it("fails open when the limiter hangs past the timeout", async () => {
    const gate = new DestinationGate(
      closedBreaker(),
      { consume: () => new Promise<never>(() => undefined) },
      600,
      () => undefined,
      20,
    );
    expect(await gate.admit("k")).toEqual({ admitted: true });
  });

  it("report never throws, even if the breaker store fails", async () => {
    const failing: BreakerStore = {
      incrWithTtl: () => Promise.reject(new Error("boom")),
      pttl: () => Promise.resolve(0),
      setWithTtl: () => Promise.resolve(),
      del: () => Promise.resolve(),
    };
    const errors: unknown[] = [];
    const gate = new DestinationGate(new DestinationBreaker(failing, OPTS), { consume: async () => ({ allowed: true, retryAfterSec: 1 }) }, 600, (e) => errors.push(e));
    await expect(gate.report("k", "retryable")).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});