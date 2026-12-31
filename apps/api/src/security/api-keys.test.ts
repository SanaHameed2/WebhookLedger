import { describe, expect, it } from "vitest";
import { createApiKey, parseApiKey, sha256Of } from "./api-keys.js";

describe("API keys", () => {
  it("creates keys in the wlk_<prefix>_<secret> format", () => {
    const { key, prefix } = createApiKey();
    expect(key.startsWith(`wlk_${prefix}_`)).toBe(true);
    expect(parseApiKey(key)?.prefix).toBe(prefix);
  });

  it("stores only the SHA-256 of the full key", () => {
    const { key, hash } = createApiKey();
    expect(hash.equals(sha256Of(key))).toBe(true);
    expect(hash.toString("utf8")).not.toContain(key);
  });

  it("generates different keys each time", () => {
    const a = createApiKey();
    const b = createApiKey();
    expect(a.key).not.toBe(b.key);
    expect(a.prefix).not.toBe(b.prefix);
  });

  it("rejects malformed keys", () => {
    expect(parseApiKey("")).toBeNull();
    expect(parseApiKey("wlk_short_x")).toBeNull();
    expect(parseApiKey("Bearer something")).toBeNull();
  });
});
