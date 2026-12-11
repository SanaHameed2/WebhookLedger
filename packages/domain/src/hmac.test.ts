import { describe, expect, it } from "vitest";
import { MAX_SIGNATURES, checkTimestamp, computeSignature, isTimestampShape, parseSignatureHeader, signRequest, verifySignature } from "./hmac.js";
import { exceedsJsonDepth } from "./json-limits.js";

const SECRET = "whsec_test_secret";
const TS = "1700000000";
const KEY = "evt-123";
const BODY = Buffer.from('{"type":"invoice.paid","data":{"id":1}}');
// Produced independently with: openssl dgst -sha256 -hmac whsec_test_secret over "1700000000.evt-123.<body>"
const VECTOR = "9eef060c97ae2732745610fa22911a5bc84fd66c878754763bee8642b35c7a42";
const header = (secret = SECRET, ts = TS, key = KEY, body: Uint8Array = BODY) => "v1=" + computeSignature(secret, ts, key, body);

describe("computeSignature", () => {
  it("matches an independently generated (openssl) vector", () => {
    expect(computeSignature(SECRET, TS, KEY, BODY)).toBe(VECTOR);
  });

  it("signRequest produces the documented headers", () => {
    expect(signRequest(SECRET, TS, KEY, BODY)).toEqual({
      "x-ledger-timestamp": TS,
      "idempotency-key": KEY,
      "x-ledger-signature": "v1=" + VECTOR,
    });
  });
});

describe("verifySignature", () => {
  it("accepts a correct signature", () => {
    expect(verifySignature([SECRET], TS, KEY, BODY, header())).toBe(true);
  });

  it("rejects when ANY signed component changes: secret, timestamp, key, body", () => {
    expect(verifySignature(["whsec_other"], TS, KEY, BODY, header())).toBe(false);
    expect(verifySignature([SECRET], "1700000001", KEY, BODY, header())).toBe(false);
    expect(verifySignature([SECRET], TS, "evt-124", BODY, header())).toBe(false);
    expect(verifySignature([SECRET], TS, KEY, Buffer.from(BODY.toString() + " "), header())).toBe(false);
  });

  it("closes the field-boundary ambiguity: dots are not allowed in idempotency keys", () => {
    // (key "a.b", body "c") and (key "a", body "b.c") would otherwise sign the same bytes.
    expect(() => computeSignature(SECRET, TS, "a.b", Buffer.from("c"))).toThrow(RangeError);
    const sigForShifted = "v1=" + computeSignature(SECRET, TS, "a", Buffer.from("b.c"));
    expect(verifySignature([SECRET], TS, "a.b", Buffer.from("c"), sigForShifted)).toBe(false);
  });

  it("rejects keys and timestamps outside the protocol alphabet, even with a matching signature", () => {
    for (const key of ["", "a b", "a.b", "k\n", "x".repeat(256), "caf\u00e9"]) {
      expect(verifySignature([SECRET], TS, key, BODY, header()), JSON.stringify(key)).toBe(false);
    }
    expect(verifySignature([SECRET], "17.5", KEY, BODY, header())).toBe(false);
  });

  it("supports rotation: either the new or the previous secret validates", () => {
    const oldSecret = "whsec_old", newSecret = "whsec_new";
    expect(verifySignature([newSecret, oldSecret], TS, KEY, BODY, header(oldSecret))).toBe(true);
    expect(verifySignature([newSecret, oldSecret], TS, KEY, BODY, header(newSecret))).toBe(true);
    expect(verifySignature([newSecret], TS, KEY, BODY, header(oldSecret))).toBe(false); // old revoked
  });

  it("accepts a header carrying several signatures if one is valid (sender-side rotation)", () => {
    const h = header("whsec_wrong") + ", " + header();
    expect(verifySignature([SECRET], TS, KEY, BODY, h)).toBe(true);
  });

  it("rejects malformed, unknown-version, wrong-length and empty headers", () => {
    const good = VECTOR;
    for (const bad of [undefined, "", "v1=", "v1=zz" + good.slice(2), "v1=" + good.slice(2), "v2=" + good, good, "v1:" + good, "V1=" + good, "v1=" + good + "00"]) {
      expect(verifySignature([SECRET], TS, KEY, BODY, bad), String(bad)).toBe(false);
    }
  });

  it("rejects when there are no candidate secrets", () => {
    expect(verifySignature([], TS, KEY, BODY, header())).toBe(false);
  });

  it("only considers the first MAX_SIGNATURES values (no unbounded work)", () => {
    const junk = Array.from({ length: MAX_SIGNATURES }, () => header("whsec_junk")).join(",");
    expect(verifySignature([SECRET], TS, KEY, BODY, junk + "," + header())).toBe(false);
  });

  it("is case-sensitive for hex (canonical lowercase only)", () => {
    expect(verifySignature([SECRET], TS, KEY, BODY, "v1=" + VECTOR.toUpperCase())).toBe(false);
  });
});

describe("parseSignatureHeader", () => {
  it("ignores garbage and caps the count", () => {
    expect(parseSignatureHeader(undefined)).toEqual([]);
    expect(parseSignatureHeader("x".repeat(2000))).toEqual([]);
    expect(parseSignatureHeader(Array.from({ length: 10 }, () => "v1=" + VECTOR).join(",")).length).toBe(MAX_SIGNATURES);
  });
});

describe("checkTimestamp", () => {
  const now = 1_700_000_000;
  it("accepts within tolerance, both directions, inclusive boundary", () => {
    expect(checkTimestamp(String(now), now, 300)).toBe(now);
    expect(checkTimestamp(String(now - 300), now, 300)).toBe(now - 300);
    expect(checkTimestamp(String(now + 300), now, 300)).toBe(now + 300);
  });
  it("rejects stale and future timestamps beyond tolerance (replay window)", () => {
    expect(checkTimestamp(String(now - 301), now, 300)).toBeNull();
    expect(checkTimestamp(String(now + 301), now, 300)).toBeNull();
  });
  it("rejects non-integer, negative, empty, huge and padded values", () => {
    for (const bad of [undefined, "", "abc", "1.5", "-1", "1e9", " 1700000000", "1700000000 ", "9999999999999", "0x10"]) {
      expect(checkTimestamp(bad, now, 300), String(bad)).toBeNull();
    }
  });
  it("isTimestampShape validates format only", () => {
    expect(isTimestampShape("1700000000")).toBe(true);
    expect(isTimestampShape("17.5")).toBe(false);
  });
});

describe("exceedsJsonDepth", () => {
  const nest = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
  it("accepts shallow values and rejects deep ones", () => {
    expect(exceedsJsonDepth({ a: { b: [1, 2, { c: 3 }] } }, 32)).toBe(false);
    expect(exceedsJsonDepth(nest(31), 32)).toBe(false);
    expect(exceedsJsonDepth(nest(33), 32)).toBe(true);
  });
  it("handles hostile depth without overflowing the stack", () => {
    expect(exceedsJsonDepth(nest(100_000), 32)).toBe(true);
  });
  it("treats scalars as depth 1", () => {
    expect(exceedsJsonDepth("x", 1)).toBe(false);
    expect(exceedsJsonDepth(null, 1)).toBe(false);
  });
});
