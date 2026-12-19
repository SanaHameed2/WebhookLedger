import type { FastifyInstance } from "fastify";
import { withTenant } from "@wl/db";
import { replayDecision } from "@wl/domain";
import { EventListQuery, ReplayBody, StatsQuery } from "@wl/shared";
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

function encodeCursor(t: string, id: string): string {
  return Buffer.from(JSON.stringify({ t, id })).toString("base64url");
}

export function eventRoutes(app: FastifyInstance, s: Services): void {
  // 1. Keyset-paginated events list
  app.get(
    "/tenants/:tid/events",
    { preHandler: [requireAuth(s), requireTenant(s, "event.read")] },
    async (req) => {
      const { tenantId } = tenantOf(req);
      const q = parse(EventListQuery, req.query);
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;

      const params: unknown[] = [tenantId];
      const filters: string[] = ["tenant_id = $1"];

      if (q.status) {
        params.push(q.status);
        filters.push(`status = $${params.length}`);
      }
      if (q.source_id) {
        params.push(q.source_id);
        filters.push(`source_id = $${params.length}::uuid`);
      }
      if (cursor) {
        params.push(cursor.t, cursor.id);
        filters.push(
          `(received_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
        );
      }
      params.push(q.limit + 1);
      const limitParam = `$${params.length}`;

      const r = await withTenant(s.pool, { tenantId, userId: authOf(req).userId }, (c) =>
        c.query<Record<string, unknown> & { received_at_raw: string; id: string }>(
          `SELECT id, source_id, event_type, status, attempts, received_at, updated_at, ` +
            `received_at::text AS received_at_raw ` +
            `FROM events WHERE ${filters.join(" AND ")} ` +
            `ORDER BY received_at DESC, id DESC LIMIT ${limitParam}`,
          params,
        ),
      );

      const hasMore = r.rows.length > q.limit;
      const page = r.rows.slice(0, q.limit);
      const last = page[page.length - 1];
      const next =
        hasMore && last ? encodeCursor(last.received_at_raw, last.id) : null;

      return {
        data: page.map(({ received_at_raw: _raw, ...row }) => row),
        meta: { next_cursor: next },
      };
    },
  );

  // 2. Aggregated event stats
  app.get(
    "/tenants/:tid/events/stats",
    { preHandler: [requireAuth(s), requireTenant(s, "event.read")] },
    async (req) => {
      const { tenantId } = tenantOf(req);
      const q = parse(StatsQuery, req.query);
      const interval = q.window === "7d" ? "7 days" : "24 hours";

      const r = await withTenant(s.pool, { tenantId, userId: authOf(req).userId }, (c) =>
        c.query<{ status: string; count: string }>(
          "SELECT status, COUNT(*)::text AS count FROM events " +
            "WHERE tenant_id = $1 AND received_at >= now() - $2::interval GROUP BY status",
          [tenantId, interval],
        ),
      );

      const counts: Record<string, number> = {};
      let total = 0;
      for (const row of r.rows) {
        const n = Number(row.count);
        counts[row.status] = n;
        total += n;
      }

      return { data: { total, by_status: counts } };
    },
  );

  // 3. Replay an event using domain state-machine decision
  app.post(
    "/tenants/:tid/events/:id/replay",
    { preHandler: [requireAuth(s), requireTenant(s, "event.replay")] },
    async (req) => {
      const { tenantId } = tenantOf(req);
      const { id } = req.params as { id: string };
      const body = parse(ReplayBody, req.body ?? {});

      return withTenant(s.pool, { tenantId, userId: authOf(req).userId }, async (c) => {
        const found = await c.query<{ id: string; status: string }>(
          "SELECT id, status FROM events WHERE tenant_id = $1 AND id = $2::uuid FOR UPDATE",
          [tenantId, id],
        );
        const ev = found.rows[0];
        if (!ev) {
          throw new ApiError(404, "not_found", "Event not found");
        }

        const decision = replayDecision(
          ev.status as Parameters<typeof replayDecision>[0],
          body.confirm_delivered ?? false,
        );
        if (!decision.ok) {
          throw new ApiError(409, "conflict", `Replay rejected: ${decision.reason}`);
        }

        const updated = await c.query<{ id: string; status: string }>(
          "UPDATE events SET status = $3, updated_at = now() " +
            "WHERE tenant_id = $1 AND id = $2::uuid RETURNING id, status",
          [tenantId, id, decision.targetStatus],
        );

        await c.query(
          "INSERT INTO audit_logs (tenant_id, actor_type, actor_id, action, resource_type, resource_id, metadata, request_id) " +
            "VALUES ($1, 'user', $2, 'event.replay', 'event', $3::uuid, $4::jsonb, $5)",
          [
            tenantId,
            authOf(req).userId,
            id,
            JSON.stringify({ previous_status: ev.status, target_status: decision.targetStatus }),
            req.id,
          ],
        );

        return { data: updated.rows[0] };
      });
    },
  );
}