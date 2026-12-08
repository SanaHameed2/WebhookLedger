import { describe, expect, it } from "vitest";
import { EVENT_STATUSES, InvalidTransitionError, assertTransition, canTransition } from "./event-state.js";

describe("event state machine", () => {
  it("allows the happy path", () => {
    expect(canTransition("received", "queued")).toBe(true);
    expect(canTransition("queued", "processing")).toBe(true);
    expect(canTransition("processing", "delivered")).toBe(true);
  });

  it("allows retry loop and dead-lettering", () => {
    expect(canTransition("processing", "retrying")).toBe(true);
    expect(canTransition("retrying", "processing")).toBe(true);
    expect(canTransition("retrying", "dead")).toBe(true);
  });

  it("allows replay only from terminal states", () => {
    expect(canTransition("dead", "queued")).toBe(true);
    expect(canTransition("delivered", "queued")).toBe(true);
    expect(canTransition("retrying", "queued")).toBe(false);
  });

  it("rejects skipping states", () => {
    expect(canTransition("received", "delivered")).toBe(false);
    expect(canTransition("queued", "delivered")).toBe(false);
    expect(canTransition("dead", "processing")).toBe(false);
  });

  it("never allows self transitions", () => {
    for (const s of EVENT_STATUSES) expect(canTransition(s, s)).toBe(false);
  });

  it("assertTransition throws a typed error", () => {
    expect(() => assertTransition("dead", "delivered")).toThrow(InvalidTransitionError);
  });
});
