import { describe, expect, it } from "vitest";
import { FailOpenLimiter, MemoryFixedWindowLimiter, type AsyncLimiter } from "./limiter.js";

describe("MemoryFixedWindowLimiter", () => {
  it("blocks after max within a window, is per key, and resets", async () => {
    let t = 0;
    const l = new MemoryFixedWindowLimiter(() => t);
    expect((await l.consume("a", 2, 60)).allowed).toBe(true);
    expect((await l.consume("a", 2, 60)).allowed).toBe(true);
    const blocked = await l.consume("a", 2, 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(60);
    expect((await l.consume("b", 2, 60)).allowed).toBe(true);
    t = 61_000;
    expect((await l.consume("a", 2, 60)).allowed).toBe(true);
  });
});

describe("FailOpenLimiter", () => {
  it("passes decisions through when the backend works", async () => {
    const l = new FailOpenLimiter(new MemoryFixedWindowLimiter(), () => undefined);
    expect((await l.consume("k", 1, 60)).allowed).toBe(true);
    expect((await l.consume("k", 1, 60)).allowed).toBe(false);
  });

  it("allows and reports when the backend throws", async () => {
    const errors: unknown[] = [];
    const broken: AsyncLimiter = { consume: () => Promise.reject(new Error("redis down")) };
    const l = new FailOpenLimiter(broken, (e) => errors.push(e));
    expect((await l.consume("k", 1, 60)).allowed).toBe(true);
    expect(errors.length).toBe(1);
  });

  it("allows and reports when the backend hangs (does not stall ingestion)", async () => {
    const errors: unknown[] = [];
    const hanging: AsyncLimiter = { consume: () => new Promise(() => undefined) };
    const l = new FailOpenLimiter(hanging, (e) => errors.push(e), 30);
    const started = Date.now();
    expect((await l.consume("k", 1, 60)).allowed).toBe(true);
    expect(Date.now() - started < 1000).toBe(true);
    expect(errors.length).toBe(1);
  });
});
