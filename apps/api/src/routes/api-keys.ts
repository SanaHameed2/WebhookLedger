import type { FastifyInstance } from "fastify";
import { withTenant } from "@wl/db";
import { TenantRole } from "@wl/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { authOf, requireAuth, requireTenant, tenantOf } from "../auth/guards.js";
import { notFound } from "../errors.js";
import { createApiKey } from "../security/api-keys.js";
import type { Services } from "../services.js";
import { parse, uuidParam } from "../validate.js";

const ApiKeyBody = z.object({ name: z.string().trim().min(1).max(120), role: TenantRole }).strict();

/** Admin-only (apikey.manage). The secret is returned once, on creation; the list never includes it. */
export function apiKeyRoutes(app: FastifyInstance, s: Services): void {
  const authed = requireAuth(s);

  app.get("/tenants/:tid/api-keys", { preHandler: [authed, requireTenant(s, "apikey.manage")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const r = await withTenant(s.pool, { tenantId, userId: auth.userId }, (c) =>
      c.query(
        "SELECT id, name, prefix, role, created_at, last_used_at, expires_at, revoked_at FROM api_keys " +
          "WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC",
        [tenantId],
      ),
    );
    return { data: r.rows };
  });

  app.post("/tenants/:tid/api-keys", { preHandler: [authed, requireTenant(s, "apikey.manage")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const body = parse(ApiKeyBody, req.body);
    const created = createApiKey();
    const row = await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
      const ins = await c.query<{ id: string; created_at: string }>(
        "INSERT INTO api_keys (tenant_id, name, prefix, key_hash, role, created_by) VALUES ($1, $2, $3, $4, $5, $6) " +
          "RETURNING id, created_at",
        [tenantId, body.name, created.prefix, created.hash, body.role, auth.userId],
      );
      const inserted = ins.rows[0];
      if (!inserted) throw notFound("API key");
      await audit(c, {
        tenantId, actorId: auth.userId, action: "apikey.create", resourceType: "api_key", resourceId: inserted.id,
        metadata: { role: body.role }, requestId: req.id, ip: req.ip,
      });
      return inserted;
    });
    return reply.code(201).send({
      data: { id: row.id, name: body.name, role: body.role, prefix: created.prefix, created_at: row.created_at, api_key: created.key },
    });
  });

  app.delete("/tenants/:tid/api-keys/:kid", { preHandler: [authed, requireTenant(s, "apikey.manage")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const keyId = uuidParam((req.params as Record<string, string>)["kid"], "API key");
    await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
      const out = await c.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id", [keyId]);
      if (out.rowCount === 0) throw notFound("API key");
      await audit(c, {
        tenantId, actorId: auth.userId, action: "apikey.revoke", resourceType: "api_key", resourceId: keyId,
        requestId: req.id, ip: req.ip,
      });
    });
    return reply.code(204).send();
  });
}
