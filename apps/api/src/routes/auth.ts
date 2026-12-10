import type { FastifyInstance } from "fastify";
import { withUser } from "@wl/db";
import { LoginBody, RegisterBody } from "@wl/shared";
import { audit } from "../audit.js";
import { authOf, checkOrigin, requireAuth } from "../auth/guards.js";
import { clearSessionCookie, insertSession, setSessionCookie } from "../auth/session.js";
import { ApiError, pgCode } from "../errors.js";
import { hashPassword, verifyPassword } from "../security/password.js";
import { csrfFor } from "../security/tokens.js";
import type { Services } from "../services.js";
import { parse } from "../validate.js";

interface UserRow {
  id: string;
  email: string;
  display_name: string | null;
}

export function authRoutes(app: FastifyInstance, s: Services): void {
  app.post("/auth/register", async (req, reply) => {
    checkOrigin(s, req);
    const body = parse(RegisterBody, req.body);
    const limit = s.limiters.registerPerIp.consume(req.ip);
    if (!limit.allowed) throw new ApiError(429, "rate_limited", "Too many sign-up attempts", undefined, limit.retryAfterSec);

    const passwordHash = await hashPassword(body.password);
    let userId: string;
    try {
      const r = await s.pool.query<{ id: string }>("SELECT register_user($1, $2, $3) AS id", [body.email, passwordHash, body.display_name ?? null]);
      userId = r.rows[0]?.id ?? "";
    } catch (e) {
      if (pgCode(e) === "23505") throw new ApiError(409, "conflict", "This email is already registered");
      throw e;
    }

    const session = await withUser(s.pool, userId, async (c) => {
      const created = await insertSession(c, s, userId, req);
      await audit(c, { tenantId: null, actorId: userId, action: "user.register", resourceType: "user", resourceId: userId, requestId: req.id, ip: req.ip });
      return created;
    });
    setSessionCookie(reply, s, session.token);
    return reply.code(201).send({
      data: { user: { id: userId, email: body.email, display_name: body.display_name ?? null }, csrf_token: session.csrf },
    });
  });

  app.post("/auth/login", async (req, reply) => {
    checkOrigin(s, req);
    const body = parse(LoginBody, req.body);
    const byAccount = s.limiters.loginPerAccount.consume(`${req.ip}|${body.email}`);
    const byIp = s.limiters.loginPerIp.consume(req.ip);
    if (!byAccount.allowed || !byIp.allowed) {
      throw new ApiError(429, "rate_limited", "Too many attempts. Try again later.", undefined, Math.max(byAccount.retryAfterSec, byIp.retryAfterSec));
    }

    const creds = await s.pool.query<{ r_user_id: string; r_password_hash: string; r_disabled: boolean }>(
      "SELECT r_user_id, r_password_hash, r_disabled FROM get_login_credentials($1)",
      [body.email],
    );
    const row = creds.rows[0];
    const ok = await verifyPassword(row?.r_password_hash ?? null, body.password);
    // One message for unknown email, wrong password and disabled account.
    if (!row || !ok || row.r_disabled) throw new ApiError(401, "unauthenticated", "Invalid email or password");

    const result = await withUser(s.pool, row.r_user_id, async (c) => {
      const created = await insertSession(c, s, row.r_user_id, req);
      await audit(c, { tenantId: null, actorId: row.r_user_id, action: "user.login", resourceType: "user", resourceId: row.r_user_id, requestId: req.id, ip: req.ip });
      const u = await c.query<UserRow>("SELECT id, email, display_name FROM users WHERE id = $1", [row.r_user_id]);
      return { created, user: u.rows[0] };
    });
    setSessionCookie(reply, s, result.created.token);
    return { data: { user: result.user, csrf_token: result.created.csrf } };
  });

  app.post("/auth/logout", { preHandler: requireAuth(s) }, async (req, reply) => {
    const auth = authOf(req);
    await withUser(s.pool, auth.userId, async (c) => {
      await c.query("UPDATE sessions SET revoked_at = now() WHERE id = $1", [auth.sessionId]);
      await audit(c, { tenantId: null, actorId: auth.userId, action: "user.logout", resourceType: "user", resourceId: auth.userId, requestId: req.id, ip: req.ip });
    });
    clearSessionCookie(reply, s);
    return reply.code(204).send();
  });

  app.get("/auth/me", { preHandler: requireAuth(s) }, async (req) => {
    const auth = authOf(req);
    const out = await withUser(s.pool, auth.userId, async (c) => {
      const u = await c.query<UserRow>("SELECT id, email, display_name FROM users WHERE id = $1", [auth.userId]);
      const m = await c.query(
        "SELECT t.id, t.name, t.slug, m.role FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id " +
          "WHERE m.user_id = $1 AND t.deleted_at IS NULL ORDER BY t.name",
        [auth.userId],
      );
      return { user: u.rows[0], workspaces: m.rows };
    });
    return { data: { ...out, csrf_token: csrfFor(auth.sessionId) } };
  });
}
