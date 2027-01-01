import type { FastifyInstance } from "fastify";
import { withTenant } from "@wl/db";
import { replayDecision, type EventStatus } from "@wl/domain";
import { EventListQuery, ReplayBody, StatsQuery } from "@wl/shared";
import { audit } from "../audit.js";
import { actorOf, requireAuth, requireTenant, tenantOf } from "../auth/guards.js";
import { decodeCursor, encodeCursor } from "../cursor.js";
import { ApiError } from "../errors.js";
import type { Services } from "../services.js";
import { parse } from "../validate.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Constants only: the request never chooses SQL fragments.
const WINDOWS = {
  "24h": { span: "24 hours", unit: "hour" },
  "7d": { span: "7 days", unit: "day" },
} as const;

const ALL_STATUSES: EventStatus[] = ["received", "queued", "processing", "retrying", "delivered", "dead"];

/** Hostname only. Destination URLs can carry tokens in path or query, so the full URL is never returned. */
function destinationHostOnly(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  try {
    return new URL(rawUrl).hostname || null;
  } catch {
    return null;
  }
}

function requireEventId(raw: unknown): string {
  if (typeof raw !== "string" || !UUID_RE.test(raw)) {
    throw new ApiError(404, "not_found", "Event not found");
  }
  return raw;
}

interface ListRow {
  id: string;
  source_id: string;
  event_type: string;
  idempotency_key: string;
  status: EventStatus;
  attempt_count: number;
  delivery_generation: number;
  last_error_class: string | null;
  delivered_at: string | null;
  dead_at: string | null;
  received_at: string;
}

export function eventRoutes(app: FastifyInstance, s: Services): void {
  // ---------- list (keyset pagination, newest first, no payload) ----------
  app.get("/tenants/:tid/events", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const q = parse(EventListQuery, req.query);
    const cursor = q.cursor ? decodeCursor(q.cursor) : null;

    const clauses: string[] = ["e.tenant_id = $1"];
    const params: unknown[] = [tenant.tenantId];

    if (q.status) {
      params.push(q.status);
      clauses.push(`e.status = $${params.length}::event_status`);
    }
    if (q.source_id) {
      params.push(q.source_id);
      clauses.push(`e.source_id = $${params.length}::uuid`);
    }
    if (q.q) {
      params.push(q.q);
      const textIdx = params.length;
      if (UUID_RE.test(q.q)) {
        params.push(q.q);
        const uuidIdx = params.length;
        clauses.push(`(e.id = $${uuidIdx}::uuid OR e.idempotency_key = $${textIdx} OR e.event_type = $${textIdx})`);
      } else {
        clauses.push(`(e.idempotency_key = $${textIdx} OR e.event_type = $${textIdx})`);
      }
    }
    if (q.from) {
      params.push(q.from);
      clauses.push(`e.received_at >= $${params.length}::timestamptz`);
    }
    if (q.to) {
      params.push(q.to);
      clauses.push(`e.received_at < $${params.length}::timestamptz`);
    }
    if (cursor) {
      params.push(cursor.t, cursor.id);
      const tIdx = params.length - 1;
      const idIdx = params.length;
      clauses.push(`(e.received_at, e.id) < ($${tIdx}::timestamptz, $${idIdx}::uuid)`);
    }

    params.push(q.limit + 1);
    const limitIdx = params.length;
    const sql =
      "SELECT e.id, e.source_id, e.event_type, e.idempotency_key, e.status, e.attempt_count, " +
      "e.delivery_generation, e.last_error_class, e.delivered_at::text AS delivered_at, " +
      "e.dead_at::text AS dead_at, e.received_at::text AS received_at " +
      "FROM events e WHERE " +
      clauses.join(" AND ") +
      ` ORDER BY e.received_at DESC, e.id DESC LIMIT $${limitIdx}`;

    const rows = await withTenant(s.pool, tenant, async (client) => {
      const res = await client.query<ListRow>(sql, params);
      return res.rows;
    });

    const hasMore = rows.length > q.limit;
    const items = hasMore ? rows.slice(0, q.limit) : rows;
    const last = items[items.length - 1];
    return {
      data: items,
      meta: { next_cursor: hasMore && last ? encodeCursor(last.received_at, last.id) : null },
    };
  });

  // ---------- stats (registered before /:eventId) ----------
  app.get("/tenants/:tid/events/stats", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const q = parse(StatsQuery, req.query);
    const w = WINDOWS[q.window];

    const byStatusRows = await withTenant(s.pool, tenant, async (client) => {
      const res = await client.query<{ status: string; n: number }>(
        "SELECT e.status::text AS status, COUNT(*)::int AS n FROM events e " +
          "WHERE e.tenant_id = $1 AND e.received_at >= now() - $2::interval GROUP BY e.status",
        [tenant.tenantId, w.span],
      );
      return res.rows;
    });

    const timelineRows = await withTenant(s.pool, tenant, async (client) => {
      const res = await client.query<{ bucket: string; status: string; n: number }>(
        "SELECT date_trunc($3::text, e.received_at)::text AS bucket, e.status::text AS status, COUNT(*)::int AS n " +
          "FROM events e WHERE e.tenant_id = $1 AND e.received_at >= now() - $2::interval " +
          "GROUP BY 1, 2 ORDER BY 1",
        [tenant.tenantId, w.span, w.unit],
      );
      return res.rows;
    });

    const byStatus: Record<string, number> = Object.fromEntries(ALL_STATUSES.map((st) => [st, 0]));
    for (const r of byStatusRows) byStatus[r.status] = r.n;

    const buckets = new Map<string, Record<string, number>>();
    for (const r of timelineRows) {
      const counts = buckets.get(r.bucket) ?? {};
      counts[r.status] = r.n;
      buckets.set(r.bucket, counts);
    }

    return {
      data: {
        window: q.window,
        bucket_unit: w.unit,
        by_status: byStatus,
        timeline: Array.from(buckets, ([bucket, counts]) => ({ bucket, counts })),
        pending:
          (byStatus["received"] ?? 0) +
          (byStatus["queued"] ?? 0) +
          (byStatus["processing"] ?? 0) +
          (byStatus["retrying"] ?? 0),
        dead: byStatus["dead"] ?? 0,
      },
    };
  });

  // ---------- detail (payload, destination host only) ----------
  app.get("/tenants/:tid/events/:eventId", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const eventId = requireEventId((req.params as Record<string, unknown>)["eventId"]);

    const row = await withTenant(s.pool, tenant, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        "SELECT e.id, e.source_id, src.name AS source_name, src.destination_url, e.event_type, e.idempotency_key, " +
          "e.status, e.payload, encode(e.payload_sha256, 'hex') AS payload_sha256, " +
          "e.source_timestamp::text AS source_timestamp, e.source_sequence, e.attempt_count, e.delivery_generation, " +
          "e.last_error_class, e.received_at::text AS received_at, e.updated_at::text AS updated_at, " +
          "e.delivered_at::text AS delivered_at, e.dead_at::text AS dead_at, e.payload_purged_at::text AS payload_purged_at " +
          "FROM events e LEFT JOIN event_sources src ON src.id = e.source_id AND src.tenant_id = e.tenant_id " +
          "WHERE e.tenant_id = $1 AND e.id = $2::uuid",
        [tenant.tenantId, eventId],
      );
      return res.rows[0];
    });

    if (!row) throw new ApiError(404, "not_found", "Event not found");
    const { destination_url, ...safe } = row;
    return { data: { ...safe, destination_host: destinationHostOnly(destination_url) } };
  });

  // ---------- delivery attempts ----------
  app.get("/tenants/:tid/events/:eventId/attempts", { preHandler: [requireAuth(s), requireTenant(s, "event.read")] }, async (req) => {
    const tenant = tenantOf(req);
    const eventId = requireEventId((req.params as Record<string, unknown>)["eventId"]);

    const rows = await withTenant(s.pool, tenant, async (client) => {
      const ev = await client.query("SELECT 1 FROM events WHERE tenant_id = $1 AND id = $2::uuid", [tenant.tenantId, eventId]);
      if (ev.rowCount === 0) return null;
      const res = await client.query(
        "SELECT id, attempt_no, delivery_generation, trigger, outcome, http_status, latency_ms, error_class, error_message, " +
          "response_snippet, worker_id, started_at::text AS started_at, finished_at::text AS finished_at " +
          "FROM delivery_attempts WHERE tenant_id = $1 AND event_id = $2::uuid ORDER BY attempt_no ASC",
        [tenant.tenantId, eventId],
      );
      return res.rows;
    });

    if (rows === null) throw new ApiError(404, "not_found", "Event not found");
    return { data: rows };
  });

  // ---------- replay (user session or API key with event.replay) ----------
  app.post("/tenants/:tid/events/:eventId/replay", { preHandler: [requireAuth(s), requireTenant(s, "event.replay")] }, async (req, reply) => {
    const tenant = tenantOf(req);
    const actor = actorOf(req);
    const eventId = requireEventId((req.params as Record<string, unknown>)["eventId"]);
    const body = parse(ReplayBody, req.body ?? {});

    type Outcome =
      | { kind: "not_found" }
      | { kind: "conflict"; message: string }
      | { kind: "queued"; generation: number };

    const outcome: Outcome = await withTenant(s.pool, tenant, async (client): Promise<Outcome> => {
      // Row lock: concurrent replays serialise here. The loser re-reads status 'queued' and gets 409.
      const cur = (
        await client.query<{
          status: EventStatus;
          delivery_generation: number;
          has_payload: boolean;
          source_live: boolean;
        }>(
          "SELECT e.status, e.delivery_generation, (e.payload IS NOT NULL) AS has_payload, (src.deleted_at IS NULL) AS source_live " +
            "FROM events e JOIN event_sources src ON src.id = e.source_id " +
            "WHERE e.tenant_id = $1 AND e.id = $2::uuid FOR UPDATE OF e",
          [tenant.tenantId, eventId],
        )
      ).rows[0];

      if (!cur) return { kind: "not_found" };
      if (!cur.has_payload) {
        return { kind: "conflict", message: "The payload was removed by the retention policy, so this event cannot be replayed" };
      }
      if (!cur.source_live) {
        return { kind: "conflict", message: "The source of this event was deleted, so this event cannot be replayed" };
      }

      const decision = replayDecision(cur.status, body.confirm_delivered);
      if (!decision.ok) {
        return {
          kind: "conflict",
          message:
            decision.reason === "confirm_required"
              ? "This event was already delivered. Replaying delivers it a second time: send confirm_delivered: true to proceed"
              : `This event is still in progress (${cur.status}); replay is only possible for dead or delivered events`,
        };
      }

      const nextGeneration = cur.delivery_generation + 1;
      const upd = await client.query<{ delivery_generation: number }>(
        "UPDATE events SET status = 'queued', delivery_generation = $3, next_attempt_at = NULL, lease_expires_at = NULL, dead_at = NULL " +
          "WHERE tenant_id = $1 AND id = $2::uuid AND status = $4::event_status AND delivery_generation = $5 " +
          "RETURNING delivery_generation",
        [tenant.tenantId, eventId, nextGeneration, cur.status, cur.delivery_generation],
      );
      if (upd.rowCount !== 1) {
        return { kind: "conflict", message: "The event changed state while replaying; try again" };
      }

      // Same transaction as the generation bump: scheduling row and audit entry exist together or not at all.
      await client.query(
        "INSERT INTO outbox_events (tenant_id, aggregate_id, generation, payload) VALUES ($1, $2::uuid, $3, $4::jsonb)",
        [tenant.tenantId, eventId, nextGeneration, JSON.stringify({ replay: true })],
      );
      await audit(client, {
        tenantId: tenant.tenantId,
        actorType: actor.type,
        actorId: actor.id,
        action: "event.replay",
        resourceType: "event",
        resourceId: eventId,
        metadata: { generation: nextGeneration, confirm_delivered: body.confirm_delivered, previous_status: cur.status },
        requestId: req.id,
        ip: req.ip,
      });
      return { kind: "queued", generation: nextGeneration };
    });

    if (outcome.kind === "not_found") throw new ApiError(404, "not_found", "Event not found");
    if (outcome.kind === "conflict") throw new ApiError(409, "conflict", outcome.message);
    return reply.code(202).send({ data: { event_id: eventId, generation: outcome.generation, status: "queued" } });
  });
}
