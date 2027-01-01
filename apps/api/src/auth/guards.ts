import type { FastifyRequest } from "fastify";
import { withUser } from "@wl/db";
import { can, isRole, type Permission, type Role } from "@wl/domain";
import { ApiError, forbidden, notFound, unauthenticated } from "../errors.js";
import { parseApiKey, sha256Of } from "../security/api-keys.js";
import { csrfFor, safeEqual, sha256 } from "../security/tokens.js";
import type { Services } from "../services.js";
import { uuidParam } from "../validate.js";
import { cookieName } from "./session.js";

export interface AuthContext {
  readonly userId: string;
  readonly sessionId: Buffer;
}
/** A workspace API key. Has no user: routes that need an acting user (audit, replay) reject it via authOf. */
export interface ApiKeyContext {
  readonly keyId: string;
  readonly tenantId: string;
  readonly role: Role;
}
export interface TenantContext {
  readonly tenantId: string;
  readonly role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    authn: AuthContext | null;
    apiKey: ApiKeyContext | null;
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

/**
 * Looks the key up by its public prefix (SECURITY DEFINER function, no tenant context needed), then compares
 * the SHA-256 of the full key. Revoked and expired keys are filtered out by the function itself.
 */
async function authenticateApiKey(s: Services, raw: string): Promise<ApiKeyContext> {
  const parsed = parseApiKey(raw);
  if (!parsed) throw unauthenticated();
  const r = await s.pool.query<{ r_id: string; r_tenant_id: string; r_key_hash: Buffer; r_role: string }>(
    "SELECT r_id, r_tenant_id, r_key_hash, r_role FROM resolve_api_key($1)",
    [parsed.prefix],
  );
  const row = r.rows[0];
  if (!row || !isRole(row.r_role) || !safeEqual(Buffer.from(row.r_key_hash), sha256Of(raw))) throw unauthenticated();
  return { keyId: row.r_id, tenantId: row.r_tenant_id, role: row.r_role };
}

/**
 * Authenticates either a bearer API key (`Authorization: Bearer wlk_...`) or the session cookie.
 * A bearer request carries no cookie, so CSRF does not apply to it.
 */
export function requireAuth(s: Services) {
  return async (req: FastifyRequest): Promise<void> => {
    const header = req.headers.authorization;
    const bearer = typeof header === "string" ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (bearer) {
      req.apiKey = await authenticateApiKey(s, bearer[1] as string);
      // SECURITY DEFINER function: the API role cannot update api_keys without a tenant context.
      await s.pool.query("SELECT touch_api_key($1)", [req.apiKey.keyId]);
      req.log = req.log.child({ api_key_id: req.apiKey.keyId });
      return;
    }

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
      const csrf = req.headers["x-csrf-token"];
      if (typeof csrf !== "string" || !safeEqual(Buffer.from(csrf), Buffer.from(csrfFor(id)))) {
        throw new ApiError(403, "forbidden", "Missing or invalid CSRF token");
      }
    }
    req.authn = { userId, sessionId: id };
    req.log = req.log.child({ user_id: userId });
  };
}

/**
 * Resolves :tid and enforces the declared permission.
 * - Session user: must be a member, otherwise 404 (not 403) so workspace ids cannot be probed.
 * - API key: must belong to this workspace (otherwise 404), and its role must grant the permission.
 */
export function requireTenant(s: Services, permission: Permission) {
  return async (req: FastifyRequest): Promise<void> => {
    if (!req.authn && !req.apiKey) throw unauthenticated();
    const tenantId = uuidParam((req.params as Record<string, string | undefined>)["tid"], "Workspace");

    if (req.apiKey) {
      if (req.apiKey.tenantId !== tenantId) throw notFound("Workspace");
      if (!can(req.apiKey.role, permission)) throw forbidden();
      req.tenantCtx = { tenantId, role: req.apiKey.role };
      req.log = req.log.child({ tenant_id: tenantId });
      return;
    }

    const auth = req.authn as AuthContext;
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

/** Acting principal for audit: the user, or the API key. Used by routes that also accept keys (replay). */
export function actorOf(req: FastifyRequest): { type: "user" | "api_key"; id: string } {
  if (req.authn) return { type: "user", id: req.authn.userId };
  if (req.apiKey) return { type: "api_key", id: req.apiKey.keyId };
  throw unauthenticated();
}

/** Acting user. Bearer keys have none, so routes that need one (audit, replay) refuse them here. */
export function authOf(req: FastifyRequest): AuthContext {
  if (!req.authn) throw unauthenticated();
  return req.authn;
}
export function tenantOf(req: FastifyRequest): TenantContext {
  if (!req.tenantCtx) throw unauthenticated();
  return req.tenantCtx;
}
