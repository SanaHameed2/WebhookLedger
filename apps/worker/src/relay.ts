import type { Logger } from "pino";
import { withTransaction, type Pool } from "@wl/db";
import type { DeliveryJob } from "./delivery/processor.js";

export interface RelayDeps {
  readonly pool: Pool;
  /** Adds the job to the queue. Must be idempotent per job id (BullMQ de-duplicates on jobId). */
  readonly enqueue: (job: DeliveryJob, delayMs: number) => Promise<void>;
  readonly log: Logger;
}

export interface RelayOptions {
  readonly batchSize?: number;
  /** Restrict to some tenants (tests). Production passes nothing = all tenants. */
  readonly tenantIds?: readonly string[];
}

interface OutboxRow {
  id: string;
  aggregate_id: string;
  tenant_id: string;
  generation: number;
}

/**
 * Transactional-outbox relay: moves committed `outbox_events` rows into the queue.
 *
 * Transaction R holds the outbox rows (FOR UPDATE SKIP LOCKED) so parallel relays never publish the same row.
 * Per row, in this order:
 *   1. UPDATE events SET status='queued'  on a SEPARATE autocommit connection => committed BEFORE the job exists.
 *      (Doing it inside R does not work: a worker's claim UPDATE does not wait for an uncommitted row whose old
 *      version does not match its WHERE, it simply matches 0 rows and the job is lost as "stale".)
 *   2. enqueue(job)                       deterministic jobId, de-duplicated by BullMQ
 *   3. UPDATE outbox_events SET published_at   inside R, committed with R
 *
 * Crash after 1: outbox row still unpublished -> next pass sees the event already 'queued' and enqueues it.
 * Crash after 2: the job is added again; BullMQ de-duplicates it or the consumer's compare-and-set makes it a no-op.
 * => at-least-once publication, idempotent consumption, nothing can be lost.
 * Returns the number of outbox rows published.
 */
export async function relayOnce(deps: RelayDeps, opts: RelayOptions = {}): Promise<number> {
  const batch = opts.batchSize ?? 50;
  const tenantFilter = opts.tenantIds ? [...opts.tenantIds] : null;

  return withTransaction(deps.pool, async (c) => {
    const rows = await c.query<OutboxRow>(
      "SELECT id, aggregate_id, tenant_id, generation FROM outbox_events " +
        "WHERE published_at IS NULL AND available_at <= now() AND type = 'event.deliver' AND ($2::uuid[] IS NULL OR tenant_id = ANY($2::uuid[])) " +
        "ORDER BY available_at, id LIMIT $1 FOR UPDATE SKIP LOCKED",
      [batch, tenantFilter],
    );

    for (const row of rows.rows) {
      // 1. committed immediately (autocommit on another connection), before any job exists
      const moved = await deps.pool.query<{ attempt_count: number }>(
        "UPDATE events SET status = 'queued' WHERE id = $1 AND status = 'received' RETURNING attempt_count",
        [row.aggregate_id],
      );
      let attemptCount = moved.rows[0]?.attempt_count;
      if (attemptCount === undefined) {
        // Already queued: a replay, or a previous pass that crashed after step 1.
        const current = await deps.pool.query<{ attempt_count: number }>("SELECT attempt_count FROM events WHERE id = $1", [row.aggregate_id]);
        attemptCount = current.rows[0]?.attempt_count;
      }
      if (attemptCount === undefined) {
        deps.log.error({ outbox_id: row.id, event_id: row.aggregate_id }, "outbox row references a missing event; marking published");
        await c.query("UPDATE outbox_events SET published_at = now(), last_error = 'event_not_found' WHERE id = $1", [row.id]);
        continue;
      }
      // 2. only now can a worker see the job, and the event is guaranteed to be 'queued'
      await deps.enqueue({ eventId: row.aggregate_id, tenantId: row.tenant_id, generation: row.generation, attemptNo: attemptCount + 1 }, 0);
      // 3.
      await c.query("UPDATE outbox_events SET published_at = now(), publish_attempts = publish_attempts + 1 WHERE id = $1", [row.id]);
    }
    return rows.rows.length;
  });
}