import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SecretBoxError, createKeyring, generateSigningSecret, open, seal, secretAad } from "./secret-box.js";

const k = () => randomBytes(32).toString("base64");
const AAD = secretAad("t1", "s1", 1);

describe("secret box (AES-256-GCM)", () => {
  it("round-trips", () => {
    const ring = createKeyring("v1", { v1: k() });
    const sealed = seal(ring, "whsec_hello", AAD);
    expect(open(ring, sealed, AAD)).toBe("whsec_hello");
  });

  it("does not store plaintext and uses a fresh nonce each time", () => {
    const ring = createKeyring("v1", { v1: k() });
    const a = seal(ring, "same", AAD);
    const b = seal(ring, "same", AAD);
    expect(a.ciphertext.toString("utf8")).not.toContain("same");
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    expect(a.nonce.length).toBe(12);
  });

  it("rejects a different AAD (ciphertext cannot be moved to another row)", () => {
    const ring = createKeyring("v1", { v1: k() });
    const sealed = seal(ring, "secret", AAD);
    expect(() => open(ring, sealed, secretAad("t1", "s2", 1))).toThrow(SecretBoxError);
    expect(() => open(ring, sealed, secretAad("t1", "s1", 2))).toThrow(SecretBoxError);
  });

  it("rejects tampered ciphertext, tag and nonce", () => {
    const ring = createKeyring("v1", { v1: k() });
    const s = seal(ring, "secret", AAD);
    const flip = (b: Buffer, i: number) => { const c = Buffer.from(b); c[i] = (c[i] ?? 0) ^ 1; return c; };
    expect(() => open(ring, { ...s, ciphertext: flip(s.ciphertext, 0) }, AAD)).toThrow(SecretBoxError);
    expect(() => open(ring, { ...s, ciphertext: flip(s.ciphertext, s.ciphertext.length - 1) }, AAD)).toThrow(SecretBoxError);
    expect(() => open(ring, { ...s, nonce: flip(s.nonce, 0) }, AAD)).toThrow(SecretBoxError);
  });

  it("supports key rotation: old rows stay readable after the active key changes", () => {
    const k1 = k(), k2 = k();
    const sealedOld = seal(createKeyring("v1", { v1: k1 }), "old", AAD);
    const ring2 = createKeyring("v2", { v1: k1, v2: k2 });
    expect(open(ring2, sealedOld, AAD)).toBe("old");
    expect(seal(ring2, "new", AAD).keyId).toBe("v2");
  });

  it("fails for unknown key ids and wrong keys", () => {
    const sealed = seal(createKeyring("v1", { v1: k() }), "x", AAD);
    expect(() => open(createKeyring("v9", { v9: k() }), sealed, AAD)).toThrow(SecretBoxError);
    expect(() => open(createKeyring("v1", { v1: k() }), sealed, AAD)).toThrow(SecretBoxError);
  });

  it("validates keys strictly and never echoes them", () => {
    const short = randomBytes(16).toString("base64");
    expect(() => createKeyring("v1", { v1: short })).toThrow(SecretBoxError);
    expect(() => createKeyring("v1", { v1: "not-base64!!" })).toThrow(SecretBoxError);
    expect(() => createKeyring("v2", { v1: k() })).toThrow(/Active encryption key/);
    try { createKeyring("v1", { v1: short }); } catch (e) { expect(String(e)).not.toContain(short); }
  });

  it("generates high-entropy, well-formed signing secrets", () => {
    const a = generateSigningSecret(), b = generateSigningSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(a === b).toBe(false);
  });
});
