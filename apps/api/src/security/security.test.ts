import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rate-limit.js";
import { csrfFor, newToken, safeEqual, sha256 } from "./tokens.js";

describe("RateLimiter", () => {
  it("allows up to max then blocks, per key", () => {
    const t = 0;
    const l = new RateLimiter(3, 1000, () => t);
    expect([1, 2, 3].map(() => l.consume("a").allowed)).toEqual([true, true, true]);
    expect(l.consume("a").allowed).toBe(false);
    expect(l.consume("b").allowed).toBe(true);
  });

  it("resets after the window and reports retry-after", () => {
    let t = 0;
    const l = new RateLimiter(1, 10_000, () => t);
    l.consume("k");
    t = 4_000;
    const blocked = l.consume("k");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(6);
    t = 10_001;
    expect(l.consume("k").allowed).toBe(true);
  });
});

describe("tokens", () => {
  it("generates unique url-safe tokens with 256 bits of entropy", () => {
    const a = newToken(), b = newToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a === b).toBe(false);
  });

  it("sha256 is deterministic and 32 bytes", () => {
    expect(sha256("x").equals(sha256("x"))).toBe(true);
    expect(sha256("x").length).toBe(32);
    expect(sha256("x").equals(sha256("y"))).toBe(false);
  });

  it("csrf token is stable per session and differs between sessions", () => {
    const s1 = sha256("session-1"), s2 = sha256("session-2");
    expect(csrfFor(s1)).toBe(csrfFor(s1));
    expect(csrfFor(s1) === csrfFor(s2)).toBe(false);
    expect(csrfFor(s1)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("safeEqual handles different lengths without throwing", () => {
    expect(safeEqual(Buffer.from("ab"), Buffer.from("abc"))).toBe(false);
    expect(safeEqual(Buffer.from("abc"), Buffer.from("abc"))).toBe(true);
  });
});