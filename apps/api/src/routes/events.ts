import type { FastifyInstance } from "fastify";
import { withTenant } from "@wl/db";
import { replayDecision, type EventStatus } from "@wl/domain";
import { EventListQuery, ReplayBody, StatsQuery } from "@wl/shared";
import { authOf, requireAuth, requireTenant, tenantOf } from "../auth/guards.js";
import { decodeCursor, encodeCursor } from "../cursor.js";
import { ApiError } from "../errors.js";
import type { Services } from "../services.js";
import { parse } from "../validate.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function destinationHostOnly(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  try {
    return new URL(rawUrl).hostname || null;
  } catch {
    return null;
  }
}

export function eventRoutes(app: FastifyInstance, s: Services): void {
  app.get("/tenants/:tid/events", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const q = parse(EventListQuery, req.query);
    const cursor = q.cursor ? decodeCursor(q.cursor) : null;

    const clauses: string[] = ["e.tenant_id = $1"];
    const params: unknown[] = [tenant.tenantId];

    if (q.status) { params.push(q.status); clauses.push(`e.status = $${params.length}`); }
    if (q.source_id) { params.push(q.source_id); clauses.push(`e.source_id = $${params.length}::uuid`); }
    if (q.q) {
      params.push(q.q);
      const idx = params.length;
      clauses.push(
        UUID_RE.test(q.q)
          ? `(e.id = $${idx}::uuid OR e.idempotency_key = $${idx} OR e.event_type = $${idx})`
          : `(e.idempotency_key = $${idx} OR e.event_type = $${idx})`,
      );
    }
    if (q.from) { params.push(q.from); clauses.push(`e.created_at >= $${params.length}::timestamptz`); }
    if (q.to) { params.push(q.to); clauses.push(`e.created_at < $${params.length}::timestamptz`); }
    if (cursor) {
      params.push(cursor.t, cursor.id);
      const tIdx = params.length - 1;
      const idIdx = params.length;
      clauses.push(`(e.created_at, e.id) < ($${tIdx}::timestamptz, $${idIdx}::uuid)`);
    }

    params.push(q.limit + 1);
    const limitIdx = params.length;
    const sql =
      "SELECT e.id, e.source_id, e.event_type, e.idempotency_key, e.status, e.attempt_count, " +
      "e.delivery_generation, e.last_error_class, e.delivered_at, e.dead_at, e.created_at::text AS created_at " +
      "FROM events e WHERE " +
      clauses.join(" AND ") +
      ` ORDER BY e.created_at DESC, e.id DESC LIMIT $${limitIdx}`;

    const rows = await withTenant(s.pool, tenant, async (client) => {
      const res = await client.query<{ id: string; created_at: string }>(sql, params);
      return res.rows;
    });

    const hasMore = rows.length > q.limit;
    const items = hasMore ? rows.slice(0, q.limit) : rows;
    const last = items[items.length - 1];
    return { data: { items, next_cursor: hasMore && last ? encodeCursor(last.created_at, last.id) : null } };
  });

  app.get("/tenants/:tid/events/stats", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const q = parse(StatsQuery, req.query);
    const hours = q.window === "7d" ? 168 : 24;

    const rows = await withTenant(s.pool, tenant, async (client) => {
      const res = await client.query<{ status: string; count: number }>(
        "SELECT status, COUNT(*)::int AS count FROM events WHERE tenant_id = $1 AND created_at >= now() - make_interval(hours => $2::int) GROUP BY status ORDER BY status",
        [tenant.tenantId, hours],
      );
      return res.rows;
    });

    const counts: Record<string, number> = { pending: 0, queued: 0, delivering: 0, delivered: 0, failed: 0, dead: 0 };
    for (const r of rows) counts[r.status] = r.count;
    return { data: { window: q.window, counts } };
  });

  app.get("/tenants/:tid/events/:eventId", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const { eventId } = req.params as { eventId: string };

    const row = await withTenant(s.pool, tenant, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        "SELECT e.id, e.source_id, e.event_type, e.idempotency_key, e.status, e.attempt_count, e.delivery_generation, e.last_error_class, e.delivered_at, e.dead_at, e.created_at::text AS created_at, src.destination_url " +
          "FROM events e LEFT JOIN event_sources src ON src.id = e.source_id AND src.tenant_id = e.tenant_id " +
          "WHERE e.tenant_id = $1 AND e.id = $2::uuid",
        [tenant.tenantId, eventId],
      );
      return res.rows[0];
    });

    if (!row) throw new ApiError(404, "not_found", "Event not found");
    const { destination_url, ...safeEvent } = row;
    return { data: { ...safeEvent, destination_host: destinationHostOnly(destination_url) } };
  });

  app.get("/tenants/:tid/events/:eventId/attempts", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const { eventId } = req.params as { eventId: string };

    const attempts = await withTenant(s.pool, tenant, async (client) => {
      const ev = await client.query("SELECT id FROM events WHERE tenant_id = $1 AND id = $2::uuid", [tenant.tenantId, eventId]);
      if (ev.rowCount === 0) return null;
      const res = await client.query(
        "SELECT id, attempt_no, delivery_generation, trigger, outcome, http_status, error_class, worker_id, started_at::text AS started_at, finished_at::text AS finished_at " +
          "FROM delivery_attempts WHERE tenant_id = $1 AND event_id = $2::uuid ORDER BY attempt_no ASC",
        [tenant.tenantId, eventId],
      );
      return res.rows;
    });

    if (!attempts) throw new ApiError(404, "not_found", "Event not found");
    return { data: { items: attempts } };
  });

  app.post("/tenants/:tid/events/:eventId/replay", { preHandler: [requireAuth(s), requireTenant(s, "event.replay")] }, async (req, reply) => {
    const tenant = tenantOf(req);
    const actor = authOf(req);
    const { eventId } = req.params as { eventId: string };
    const body = parse(ReplayBody, req.body ?? {});

    const outcome = await withTenant(s.pool, tenant, async (client) => {
      const ev = (
        await client.query<{ id: string; status: EventStatus; delivery_generation: number }>(
          "SELECT id, status, delivery_generation FROM events WHERE tenant_id = $1 AND id = $2::uuid FOR UPDATE",
          [tenant.tenantId, eventId],
        )
      ).rows[0];
      if (!ev) return { kind: "not_found" as const };

      const decision = replayDecision(ev.status, body.confirm_delivered);
      if (!decision.ok) return { kind: "conflict" as const, code: decision.reason };

      const pending = await client.query<{ exists: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM outbox_events WHERE tenant_id = $1 AND aggregate_id = $2::uuid AND published_at IS NULL) AS exists",
        [tenant.tenantId, eventId],
      );
      if (pending.rows[0]?.exists) return { kind: "conflict" as const, code: "replay_in_flight" };

      const nextGen = ev.delivery_generation + 1;
      const row = (
        await client.query<{ id: string; status: string; delivery_generation: number }>(
          "UPDATE events SET status = $3, delivery_generation = $4, dead_at = NULL WHERE tenant_id = $1 AND id = $2::uuid AND status = $5 AND delivery_generation = $6 RETURNING id, status, delivery_generation",
          [tenant.tenantId, eventId, decision.targetStatus, nextGen, ev.status, ev.delivery_generation],
        )
      ).rows[0];
      if (!row) return { kind: "conflict" as const, code: "replay_conflict" };

      await client.query(
        "INSERT INTO outbox_events (tenant_id, aggregate_id, generation) VALUES ($1, $2::uuid, $3)",
        [tenant.tenantId, eventId, row.delivery_generation],
      );
      await client.query(
        "INSERT INTO audit_logs (tenant_id, actor_type, actor_id, action, resource_type, resource_id, metadata) VALUES ($1, 'user', $2::uuid, 'event.replay_requested', 'event', $3, $4::jsonb)",
        [tenant.tenantId, actor.userId, eventId, JSON.stringify({ previous_status: ev.status, generation: row.delivery_generation })],
      );
      return { kind: "queued" as const, event: row };
    });

    if (outcome.kind === "not_found") throw new ApiError(404, "not_found", "Event not found");
    if (outcome.kind === "conflict") throw new ApiError(409, "conflict", outcome.code);
    return reply.code(202).send({
      data: {
        event_id: outcome.event.id,
        status: outcome.event.status,
        delivery_generation: outcome.event.delivery_generation,
      },
    });
  });
}