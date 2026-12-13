import { describe, expect, it } from "vitest";
import { DEFAULT_BACKOFF, backoffCeilingMs, decideAfterFailure, errorClassForStatus, failureKindForStatus, isSuccessStatus, nextDelayMs, parseRetryAfterMs } from "./retry.js";
import { redact } from "./redact.js";
import { keyringFromEnv, seal, open } from "./secret-box.js";
import { randomBytes } from "node:crypto";

const P = { baseMs: 1000, capMs: 60_000, minMs: 100 };

describe("backoff", () => {
  it("ceiling doubles per attempt and is capped", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffCeilingMs(n, P))).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  });

  it("does not overflow for absurd attempt counts", () => {
    expect(backoffCeilingMs(10_000, P)).toBe(60_000);
    expect(backoffCeilingMs(0, P)).toBe(1000);
    expect(backoffCeilingMs(-5, P)).toBe(1000);
  });

  it("full jitter stays within [minMs, ceiling] for any random draw", () => {
    for (const r of [0, 0.0001, 0.25, 0.5, 0.9999]) {
      for (const n of [1, 3, 9]) {
        const d = nextDelayMs(n, P, () => r);
        expect(d >= P.minMs && d <= backoffCeilingMs(n, P), `n=${n} r=${r} d=${d}`).toBe(true);
      }
    }
  });

  it("floors a near-zero draw at minMs (no hammering)", () => {
    expect(nextDelayMs(5, P, () => 0)).toBe(P.minMs);
  });

  it("retries are spread out: many draws are not all equal (jitter exists)", () => {
    const draws = new Set(Array.from({ length: 50 }, (_, i) => nextDelayMs(6, P, () => i / 50)));
    expect(draws.size > 25).toBe(true);
  });

  it("never retries earlier than Retry-After, but caps absurd values at capMs", () => {
    expect(nextDelayMs(1, P, () => 0, 5000)).toBe(5000);
    expect(nextDelayMs(1, P, () => 0.99, 200)).toBe(990);
    expect(nextDelayMs(1, P, () => 0, 99_999_999)).toBe(P.capMs);
  });

  it("defaults give a sane schedule for 8 attempts (ceilings 10s .. ~21min)", () => {
    expect(backoffCeilingMs(1, DEFAULT_BACKOFF)).toBe(10_000);
    expect(backoffCeilingMs(8, DEFAULT_BACKOFF)).toBe(1_280_000);
  });
});

describe("Retry-After parsing", () => {
  const now = Date.parse("2026-12-11T10:00:00Z");
  it("handles seconds, HTTP dates, past dates and garbage", () => {
    expect(parseRetryAfterMs("30", now)).toBe(30_000);
    expect(parseRetryAfterMs(" 5 ", now)).toBe(5_000);
    expect(parseRetryAfterMs("Fri, 11 Dec 2026 10:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfterMs("Fri, 11 Dec 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfterMs("soon", now)).toBe(undefined);
    expect(parseRetryAfterMs("-5", now)).toBe(undefined);
    expect(parseRetryAfterMs("1e9", now)).toBe(undefined);
    expect(parseRetryAfterMs("2", now)).toBe(2000); // plain integer is delta-seconds, never a year
    expect(parseRetryAfterMs("2099", now)).toBe(2_099_000);
    expect(parseRetryAfterMs("12/31/2099", now)).toBe(undefined);
    expect(parseRetryAfterMs("Dec 31 2099", now)).toBe(undefined);
    expect(parseRetryAfterMs(undefined, now)).toBe(undefined);
  });
});

describe("failure classification", () => {
  it("2xx is success; 408/425/429/5xx retry; everything else is permanent", () => {
    for (const s of [200, 201, 204, 299]) expect(isSuccessStatus(s)).toBe(true);
    for (const s of [199, 300, 404, 500]) expect(isSuccessStatus(s)).toBe(false);
    for (const s of [408, 425, 429, 500, 502, 503, 504, 599]) expect(failureKindForStatus(s), String(s)).toBe("retryable");
    for (const s of [301, 302, 307, 400, 401, 403, 404, 410, 413, 422, 451]) expect(failureKindForStatus(s), String(s)).toBe("permanent");
  });

  it("assigns stable low-cardinality error classes", () => {
    expect([500, 503, 429, 408, 404, 401, 302].map(errorClassForStatus)).toEqual(["http_5xx", "http_5xx", "http_429", "http_408", "http_4xx", "http_4xx", "http_3xx"]);
  });

  it("dead-letters on permanent failure or when the attempt budget is spent", () => {
    expect(decideAfterFailure("permanent", 1, 8)).toBe("dead");
    expect(decideAfterFailure("retryable", 1, 8)).toBe("retry");
    expect(decideAfterFailure("retryable", 7, 8)).toBe("retry");
    expect(decideAfterFailure("retryable", 8, 8)).toBe("dead");
    expect(decideAfterFailure("retryable", 9, 8)).toBe("dead");
    expect(decideAfterFailure("retryable", 1, 1)).toBe("dead");
  });
});

describe("redact", () => {
  it("removes signing secrets, bearer tokens, key=value credentials, JWTs and long hex", () => {
    const text = [
      "bad secret whsec_AbC123_def-456 sent",
      "Authorization: Bearer abcdefghijklmnop1234",
      'body {"api_key":"sk_live_1234567890abcdef","user":"bob"}',
      "password=hunter2hunter2&x=1",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF_123",
      "hash " + "a1".repeat(32),
    ].join("\n");
    const out = redact(text);
    for (const leaked of ["AbC123_def-456", "abcdefghijklmnop1234", "sk_live_1234567890abcdef", "hunter2hunter2", "eyJzdWIiOiIxMjM0In0", "a1".repeat(32)]) {
      expect(out, leaked).not.toContain(leaked);
    }
    expect(out).toContain('"user":"bob"');
  });

  it("leaves ordinary text alone and is idempotent", () => {
    const plain = "Internal Server Error: upstream timed out after 30s (request 4711)";
    expect(redact(plain)).toBe(plain);
    const once = redact("token=abcdef123456 whsec_zzzzzzzz");
    expect(redact(once)).toBe(once);
  });

  it("truncates and stays fast on hostile input", () => {
    const huge = "a".repeat(5_000_000);
    const t0 = Date.now();
    const out = redact(huge, 2048);
    expect(out.length <= 2048).toBe(true);
    expect(Date.now() - t0 < 1000).toBe(true);
  });
});

describe("keyringFromEnv", () => {
  it("collects SECRETS_KEK_* variables, ignores empty ones and the ACTIVE_ID setting", () => {
    const k1 = randomBytes(32).toString("base64"), k2 = randomBytes(32).toString("base64");
    const ring = keyringFromEnv({ SECRETS_KEK_V1: k1, SECRETS_KEK_V2: k2, SECRETS_KEK_V3: "", SECRETS_KEK_ACTIVE_ID: "v2", OTHER: "x" }, "v2");
    expect(ring.activeKeyId).toBe("v2");
    expect(Array.from(ring.keys.keys()).sort()).toEqual(["v1", "v2"]);
    const sealed = seal(ring, "s", "aad");
    expect(open(ring, sealed, "aad")).toBe("s");
  });

  it("fails clearly when the active key is not configured", () => {
    expect(() => keyringFromEnv({ SECRETS_KEK_V1: "" }, "v1")).toThrow(/Active encryption key/);
  });
});
