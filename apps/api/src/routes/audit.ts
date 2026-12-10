import type { FastifyInstance } from "fastify";
import { withTenant } from "@wl/db";
import { AuditQuery } from "@wl/shared";
import { authOf, requireAuth, requireTenant, tenantOf } from "../auth/guards.js";
import { ApiError } from "../errors.js";
import type { Services } from "../services.js";
import { parse } from "../validate.js";

interface Cursor {
  t: string;
  id: string;
}

function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Cursor>;
    if (typeof c.t === "string" && typeof c.id === "string") return { t: c.t, id: c.id };
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "validation_error", "Invalid cursor");
}

export function auditRoutes(app: FastifyInstance, s: Services): void {
  app.get("/tenants/:tid/audit-logs", { preHandler: [requireAuth(s), requireTenant(s, "audit.read")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const q = parse(AuditQuery, req.query);
    const cursor = q.cursor ? decodeCursor(q.cursor) : null;

    const r = await withTenant(s.pool, { tenantId, userId: authOf(req).userId }, (c) =>
      // created_at is compared via its exact text form: JS Dates would truncate Postgres microseconds and skip rows.
      c.query<Record<string, unknown> & { created_at_raw: string; id: string }>(
        "SELECT id, actor_type, actor_id, action, resource_type, resource_id, metadata, request_id, created_at, created_at::text AS created_at_raw " +
          "FROM audit_logs WHERE tenant_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid)) " +
          "ORDER BY created_at DESC, id DESC LIMIT $4",
        [tenantId, cursor?.t ?? null, cursor?.id ?? null, q.limit + 1],
      ),
    );
    const hasMore = r.rows.length > q.limit;
    const page = r.rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const next = hasMore && last ? Buffer.from(JSON.stringify({ t: last.created_at_raw, id: last.id })).toString("base64url") : null;
    return { data: page.map(({ created_at_raw: _raw, ...row }) => row), meta: { next_cursor: next } };
  });
}
