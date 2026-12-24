import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "./cursor.js";

describe("cursor", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("round-trips valid timestamptz::text and uuid cursors", () => {
    const ts = "2026-12-24 07:09:00.123456+00";
    const token = encodeCursor(ts, id);
    expect(decodeCursor(token)).toEqual({ t: ts, id });
  });

  it("rejects malformed or timezone-less cursors", () => {
    expect(() => decodeCursor("bad")).toThrow(/Invalid cursor/);
    const noTz = Buffer.from(JSON.stringify({ t: "2026-12-24T07:09:00", id })).toString("base64url");
    expect(() => decodeCursor(noTz)).toThrow(/Invalid cursor/);
  });
});
