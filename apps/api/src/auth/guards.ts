import type { FastifyRequest } from "fastify";
import { withUser } from "@wl/db";
import { can, isRole, type Permission, type Role } from "@wl/domain";
import { ApiError, forbidden, notFound, unauthenticated } from "../errors.js";
import { csrfFor, safeEqual, sha256 } from "../security/tokens.js";
import type { Services } from "../services.js";
import { uuidParam } from "../validate.js";
import { cookieName } from "./session.js";

export interface AuthContext {
  readonly userId: string;
  readonly sessionId: Buffer;
}
export interface TenantContext {
  readonly tenantId: string;
  readonly role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    authn: AuthContext | null;
    tenantCtx: TenantContext | null;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Rejects cross-site browser requests. Skipped when no allow-list is configured or no Origin is sent (non-browser clients). */
export function checkOrigin(s: Services, req: FastifyRequest): void {
  const origin = req.headers.origin;
  if (origin && s.settings.allowedOrigins.length > 0 && !s.settings.allowedOrigins.includes(origin)) {
    throw new ApiError(403, "forbidden", "Origin not allowed");
  }
}

/** Session cookie + (for mutating methods) Origin and CSRF header checks. */
export function requireAuth(s: Services) {
  return async (req: FastifyRequest): Promise<void> => {
    const token = req.cookies[cookieName(s)];
    if (!token) throw unauthenticated();
    const id = sha256(token);

    const r = await s.pool.query<{ user_id: string }>(
      "SELECT user_id FROM sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()",
      [id],
    );
    const userId = r.rows[0]?.user_id;
    if (!userId) throw unauthenticated();

    const u = await withUser(s.pool, userId, (c) =>
      c.query<{ disabled_at: Date | null }>("SELECT disabled_at FROM users WHERE id = $1", [userId]),
    );
    const user = u.rows[0];
    if (!user || user.disabled_at !== null) throw unauthenticated();

    if (!SAFE_METHODS.has(req.method)) {
      checkOrigin(s, req);
      const header = req.headers["x-csrf-token"];
      if (typeof header !== "string" || !safeEqual(Buffer.from(header), Buffer.from(csrfFor(id)))) {
        throw new ApiError(403, "forbidden", "Missing or invalid CSRF token");
      }
    }
    req.authn = { userId, sessionId: id };
    req.log = req.log.child({ user_id: userId });
  };
}

/**
 * Resolves :tid, verifies the caller is a member, and enforces the declared permission.
 * Non-members get 404 (not 403) so workspace ids cannot be probed.
 */
export function requireTenant(s: Services, permission: Permission) {
  return async (req: FastifyRequest): Promise<void> => {
    const auth = req.authn;
    if (!auth) throw unauthenticated();
    const tenantId = uuidParam((req.params as Record<string, string | undefined>)["tid"], "Workspace");

    const r = await withUser(s.pool, auth.userId, (c) =>
      c.query<{ role: string }>("SELECT role FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenantId, auth.userId]),
    );
    const role = r.rows[0]?.role;
    if (!isRole(role)) throw notFound("Workspace");
    if (!can(role, permission)) throw forbidden();

    req.tenantCtx = { tenantId, role };
    req.log = req.log.child({ tenant_id: tenantId });
  };
}

export function authOf(req: FastifyRequest): AuthContext {
  if (!req.authn) throw unauthenticated();
  return req.authn;
}
export function tenantOf(req: FastifyRequest): TenantContext {
  if (!req.tenantCtx) throw unauthenticated();
  return req.tenantCtx;
}
