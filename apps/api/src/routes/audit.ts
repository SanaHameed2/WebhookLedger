import type { FastifyInstance } from "fastify";
import { withTenant } from "@wl/db";
import { AuditQuery } from "@wl/shared";
import { requireAuth, requireTenant, tenantOf } from "../auth/guards.js";
import { decodeCursor, encodeCursor } from "../cursor.js";
import type { Services } from "../services.js";
import { parse } from "../validate.js";

interface AuditRow {
  id: string;
  actor_type: string;
  actor_id: string | null;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  metadata: unknown;
  created_at: string;
}

export function auditRoutes(app: FastifyInstance, s: Services): void {
  app.get(
    "/tenants/:tid/audit-logs",
    { preHandler: [requireAuth(s), requireTenant(s, "audit.read")] },
    async (req) => {
      const tenant = tenantOf(req);
      const q = parse(AuditQuery, req.query);
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;

      const clauses: string[] = ["tenant_id = $1"];
      const params: unknown[] = [tenant.tenantId];
      if (q.action) {
        params.push(q.action);
        clauses.push(`action = $${params.length}`);
      }
      if (q.resource_id) {
        params.push(q.resource_id);
        clauses.push(`resource_id = $${params.length}`);
      }
      if (cursor) {
        params.push(cursor.t, cursor.id);
        clauses.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
      }
      params.push(q.limit + 1);
      const limitIdx = params.length;

      const sql =
        "SELECT id, actor_type, actor_id, action, resource_type, resource_id, metadata, " +
        "created_at::text AS created_at FROM audit_logs WHERE " +
        clauses.join(" AND ") +
        ` ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}`;

      const rows = await withTenant(
        s.pool,
        tenant,
        async (client) => (await client.query<AuditRow>(sql, params)).rows,
      );

      const hasMore = rows.length > q.limit;
      const items = hasMore ? rows.slice(0, q.limit) : rows;
      const last = items[items.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;

      return { data: items, meta: { next_cursor: nextCursor } };
    },
  );
}