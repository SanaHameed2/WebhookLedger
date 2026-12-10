import type { FastifyInstance } from "fastify";
import { withTenant, withUser } from "@wl/db";
import { AddMemberBody, CreateTenantBody, UpdateMemberBody, UpdateTenantBody } from "@wl/shared";
import { audit } from "../audit.js";
import { authOf, requireAuth, requireTenant, tenantOf } from "../auth/guards.js";
import { ApiError, notFound, pgCode } from "../errors.js";
import type { Services } from "../services.js";
import { parse, uuidParam } from "../validate.js";

export function tenantRoutes(app: FastifyInstance, s: Services): void {
  const authed = requireAuth(s);

  // ---------- workspaces ----------
  app.get("/tenants", { preHandler: authed }, async (req) => {
    const auth = authOf(req);
    const r = await withUser(s.pool, auth.userId, (c) =>
      c.query(
        "SELECT t.id, t.name, t.slug, m.role, t.created_at FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id " +
          "WHERE m.user_id = $1 AND t.deleted_at IS NULL ORDER BY t.name",
        [auth.userId],
      ),
    );
    return { data: r.rows };
  });

  app.post("/tenants", { preHandler: authed }, async (req, reply) => {
    const auth = authOf(req);
    const body = parse(CreateTenantBody, req.body);
    try {
      const created = await withUser(s.pool, auth.userId, async (c) => {
        // Tenant row + first admin membership are created atomically by a SECURITY DEFINER function.
        const r = await c.query<{ id: string }>("SELECT create_tenant($1, $2, $3) AS id", [body.name, body.slug, auth.userId]);
        const tenantId = r.rows[0]?.id ?? "";
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        await audit(c, { tenantId, actorId: auth.userId, action: "tenant.create", resourceType: "tenant", resourceId: tenantId, metadata: { slug: body.slug }, requestId: req.id, ip: req.ip });
        return tenantId;
      });
      return reply.code(201).send({ data: { id: created, name: body.name, slug: body.slug, role: "admin" } });
    } catch (e) {
      if (pgCode(e) === "23505") throw new ApiError(409, "conflict", "This workspace slug is already taken");
      throw e;
    }
  });

  app.get("/tenants/:tid", { preHandler: [authed, requireTenant(s, "tenant.read")] }, async (req) => {
    const { tenantId, role } = tenantOf(req);
    const auth = authOf(req);
    const r = await withTenant(s.pool, { tenantId, userId: auth.userId }, (c) =>
      c.query("SELECT id, name, slug, payload_retention_days, created_at FROM tenants WHERE id = $1 AND deleted_at IS NULL", [tenantId]),
    );
    const t = r.rows[0];
    if (!t) throw notFound("Workspace");
    return { data: { ...t, role } };
  });

  app.patch("/tenants/:tid", { preHandler: [authed, requireTenant(s, "tenant.update")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const body = parse(UpdateTenantBody, req.body);
    const r = await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
      const out = await c.query(
        "UPDATE tenants SET name = COALESCE($2, name), payload_retention_days = COALESCE($3, payload_retention_days) " +
          "WHERE id = $1 AND deleted_at IS NULL RETURNING id, name, slug, payload_retention_days",
        [tenantId, body.name ?? null, body.payload_retention_days ?? null],
      );
      await audit(c, {
        tenantId, actorId: auth.userId, action: "tenant.update", resourceType: "tenant", resourceId: tenantId,
        metadata: { fields: Object.keys(body).join(",") }, requestId: req.id, ip: req.ip,
      });
      return out;
    });
    if (!r.rows[0]) throw notFound("Workspace");
    return { data: r.rows[0] };
  });

  // ---------- members ----------
  app.get("/tenants/:tid/members", { preHandler: [authed, requireTenant(s, "member.read")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const r = await withTenant(s.pool, { tenantId, userId: auth.userId }, (c) =>
      c.query(
        "SELECT m.user_id, u.email, u.display_name, m.role, m.created_at FROM tenant_memberships m " +
          "JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1 ORDER BY m.created_at, m.user_id",
        [tenantId],
      ),
    );
    return { data: r.rows };
  });

  app.post("/tenants/:tid/members", { preHandler: [authed, requireTenant(s, "member.manage")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const body = parse(AddMemberBody, req.body);
    // Existing users only (email invitations are out of scope for v1). The lookup returns an id and nothing else.
    const found = await s.pool.query<{ id: string | null }>("SELECT find_user_id_by_email($1) AS id", [body.email]);
    const userId = found.rows[0]?.id;
    if (!userId) throw notFound("User with that email");
    try {
      await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
        await c.query("INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)", [tenantId, userId, body.role]);
        await audit(c, { tenantId, actorId: auth.userId, action: "member.add", resourceType: "user", resourceId: userId, metadata: { role: body.role }, requestId: req.id, ip: req.ip });
      });
    } catch (e) {
      if (pgCode(e) === "23505") throw new ApiError(409, "conflict", "User is already a member");
      throw e;
    }
    return reply.code(201).send({ data: { user_id: userId, email: body.email, role: body.role } });
  });

  app.patch("/tenants/:tid/members/:uid", { preHandler: [authed, requireTenant(s, "member.manage")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const targetId = uuidParam((req.params as Record<string, string>)["uid"], "Member");
    const body = parse(UpdateMemberBody, req.body);
    try {
      const r = await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
        const out = await c.query("UPDATE tenant_memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2 RETURNING user_id, role", [tenantId, targetId, body.role]);
        if (out.rowCount === 0) throw notFound("Member");
        await audit(c, { tenantId, actorId: auth.userId, action: "member.role_change", resourceType: "user", resourceId: targetId, metadata: { role: body.role }, requestId: req.id, ip: req.ip });
        return out;
      });
      return { data: r.rows[0] };
    } catch (e) {
      if (pgCode(e) === "23514") throw new ApiError(409, "conflict", "A workspace must keep at least one admin");
      throw e;
    }
  });

  app.delete("/tenants/:tid/members/:uid", { preHandler: [authed, requireTenant(s, "member.manage")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const targetId = uuidParam((req.params as Record<string, string>)["uid"], "Member");
    try {
      await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
        const out = await c.query("DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenantId, targetId]);
        if (out.rowCount === 0) throw notFound("Member");
        await audit(c, { tenantId, actorId: auth.userId, action: "member.remove", resourceType: "user", resourceId: targetId, requestId: req.id, ip: req.ip });
      });
    } catch (e) {
      if (pgCode(e) === "23514") throw new ApiError(409, "conflict", "A workspace must keep at least one admin");
      throw e;
    }
    return reply.code(204).send();
  });
}
