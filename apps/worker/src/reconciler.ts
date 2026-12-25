import type { Logger } from "pino";
import type { Pool } from "@wl/db";
import type { DeliveryJob } from "./delivery/processor.js";

export const RECONCILE_INTERVAL_MS = 30_000;
export const RECONCILE_BATCH_SIZE = 100;

export type EnsureOutcome = "present" | "created" | "recreated";

export interface ReconcileDeps {
  readonly pool: Pool;
  readonly log: Logger;
  /** Makes sure a job exists for this attempt. Must not duplicate a job that is still present. */
  readonly ensureJob: (job: DeliveryJob, delayMs: number) => Promise<EnsureOutcome>;
  /** Tests lower these; production uses the defaults. */
  readonly queuedStaleSec?: number;
  readonly retryingStaleSec?: number;
  readonly batchSize?: number;
  /** Tests only: restrict to specific tenants. Production passes nothing = all tenants. */
  readonly tenantIds?: readonly string[];
}

export interface ReconcileResult {
  readonly checked: number;
  readonly created: number;
}

interface Row {
  id: string;
  tenant_id: string;
  delivery_generation: number;
  attempt_count: number;
  delay_ms: number;
}

/**
 * Recovers delivery jobs that were lost (Redis data loss, or a crash between the DB commit and enqueue).
 *
 * Postgres is the source of truth: an event in 'queued', or 'retrying' whose retry time has passed, must have a
 * job for its next attempt. Events stale beyond the threshold are checked, and a missing job is re-added.
 * Data loss in Redis therefore delays work but never loses an event.
 */
export async function reconcileOnce(deps: ReconcileDeps): Promise<ReconcileResult> {
  const queuedStale = deps.queuedStaleSec ?? 60;
  const retryingStale = deps.retryingStaleSec ?? 30;
  const batch = deps.batchSize ?? RECONCILE_BATCH_SIZE;
  const tenantFilter = deps.tenantIds && deps.tenantIds.length > 0 ? [...deps.tenantIds] : null;

  const rows = await deps.pool.query<Row>(
    "SELECT e.id, e.tenant_id, e.delivery_generation, e.attempt_count, " +
      "GREATEST(0, CEIL(EXTRACT(EPOCH FROM (COALESCE(e.next_attempt_at, now()) - now())) * 1000))::int AS delay_ms " +
      "FROM events e " +
      "WHERE (($4::uuid[] IS NULL OR e.tenant_id = ANY($4::uuid[]))) " +
      "AND ((e.status = 'queued' AND e.updated_at < now() - ($1::int * interval '1 second')) " +
      "OR (e.status = 'retrying' AND e.next_attempt_at IS NOT NULL " +
      "AND e.next_attempt_at < now() - ($2::int * interval '1 second'))) " +
      "ORDER BY e.updated_at LIMIT $3",
    [queuedStale, retryingStale, batch, tenantFilter],
  );

  let created = 0;
  for (const r of rows.rows) {
    const job: DeliveryJob = {
      eventId: r.id,
      tenantId: r.tenant_id,
      generation: r.delivery_generation,
      attemptNo: r.attempt_count + 1,
    };
    try {
      const outcome = await deps.ensureJob(job, Math.max(0, r.delay_ms));
      if (outcome !== "present") {
        created++;
        deps.log.warn({ event_id: job.eventId, attempt_no: job.attemptNo, outcome }, "reconciler restored a missing delivery job");
      }
    } catch (err) {
      deps.log.error({ event_id: job.eventId, err: err instanceof Error ? err.message : "unknown" }, "reconciler could not restore a job");
    }
  }
  return { checked: rows.rows.length, created };
}