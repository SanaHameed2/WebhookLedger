/**
 * Central permission matrix. Routes declare the permission they need; nothing else
 * decides authorization. Deny by default: an unknown role or permission is never allowed.
 */
export const ROLES = ["admin", "operator", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "tenant.read",
  "tenant.update",
  "member.read",
  "member.manage",
  "source.read",
  "source.manage",
  "secret.rotate",
  "event.read",
  "event.replay",
  "audit.read",
  "apikey.manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const VIEWER: readonly Permission[] = ["tenant.read", "member.read", "source.read", "event.read"];
const OPERATOR: readonly Permission[] = [...VIEWER, "event.replay", "audit.read"];
const ADMIN: readonly Permission[] = [...OPERATOR, "tenant.update", "member.manage", "source.manage", "secret.rotate", "apikey.manage"];

const MATRIX: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  viewer: new Set(VIEWER),
  operator: new Set(OPERATOR),
  admin: new Set(ADMIN),
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function can(role: unknown, permission: Permission): boolean {
  return isRole(role) && MATRIX[role].has(permission);
}

export function permissionsFor(role: Role): readonly Permission[] {
  return PERMISSIONS.filter((p) => MATRIX[role].has(p));
}
