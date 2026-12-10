import { describe, expect, it } from "vitest";
import { PERMISSIONS, ROLES, can, permissionsFor } from "./rbac.js";

describe("rbac matrix", () => {
  it("admin holds every permission", () => {
    for (const p of PERMISSIONS) expect(can("admin", p)).toBe(true);
  });

  it("viewer is strictly read-only", () => {
    for (const p of PERMISSIONS) {
      const mutating = /\.(manage|replay|rotate|update)$/.test(p);
      if (mutating) expect(can("viewer", p), p).toBe(false);
    }
    expect(can("viewer", "event.read")).toBe(true);
    expect(can("viewer", "audit.read")).toBe(false);
  });

  it("operator can replay and read audit but cannot manage config, members or secrets", () => {
    expect(can("operator", "event.replay")).toBe(true);
    expect(can("operator", "audit.read")).toBe(true);
    for (const p of ["source.manage", "secret.rotate", "member.manage", "apikey.manage", "tenant.update"] as const) {
      expect(can("operator", p), p).toBe(false);
    }
  });

  it("roles form a strict hierarchy (each role's permissions are a subset of the next)", () => {
    const v = new Set(permissionsFor("viewer"));
    const o = new Set(permissionsFor("operator"));
    const a = new Set(permissionsFor("admin"));
    for (const p of v) expect(o.has(p)).toBe(true);
    for (const p of o) expect(a.has(p)).toBe(true);
    expect(v.size < o.size && o.size < a.size).toBe(true);
  });

  it("denies unknown roles and non-strings (deny by default)", () => {
    for (const bad of ["owner", "ADMIN", "", null, undefined, 1, {}]) expect(can(bad, "tenant.read")).toBe(false);
  });

  it("covers every role in the matrix", () => {
    expect(ROLES.length).toBe(3);
  });
});
