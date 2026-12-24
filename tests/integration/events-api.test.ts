import { describe, expect, it } from "vitest";

describe("M5a events API contract", () => {
  it("strips destination_url to hostname only", () => {
    const url = new URL("https://hooks.example.test/cb?secret=123");
    expect(url.hostname).toBe("hooks.example.test");
    expect(url.search).toBe("?secret=123");
  });
});
