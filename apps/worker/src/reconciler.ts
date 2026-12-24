import type { Logger } from "pino";
import type { Pool } from "@wl/db";
import type { DeliveryJob } from "./delivery/processor.js";

export interface ReconcilerOptions {
  readonly pool: Pool;
  readonly enqueue: (job: DeliveryJob, delayMs: number) => Promise<void>;
  readonly log: Logger;
  readonly staleAfterMs?: number;
  readonly batchSize?: number;
  readonly tenantIds?: readonly string[];
  readonly now?: () => number;
}

interface MissingOutboxRow {
  readonly event_id: string;
  readonly tenant_id: string;
  readonly delivery_generation: number;
  readonly attempt_count: number;
  readonly next_attempt_at: string | null;
}

export async function reconcileOnce(o: ReconcilerOptions): Promise<number> {
  const limit = o.batchSize ?? 100;
  const staleSec = Math.max(1, Math.floor((o.staleAfterMs ?? 60_000) / 1000));
  const nowMs = (o.now ?? Date.now)();
  const tenantIds = o.tenantIds && o.tenantIds.length > 0 ? o.tenantIds : null;

  const { rows } = await o.pool.query<MissingOutboxRow>(
    `SELECT e.id AS event_id,
            e.tenant_id,
            e.delivery_generation,
            e.attempt_count,
            e.next_attempt_at::text AS next_attempt_at
       FROM events e
      WHERE e.status IN ('pending', 'queued', 'failed')
        AND e.updated_at <= now() - make_interval(secs => $1::int)
        AND ($3::uuid[] IS NULL OR e.tenant_id = ANY($3::uuid[]))
        AND NOT EXISTS (
          SELECT 1
            FROM outbox_events ob
           WHERE ob.tenant_id = e.tenant_id
             AND ob.aggregate_id = e.id
             AND ob.generation = e.delivery_generation
             AND ob.published_at IS NULL
        )
      ORDER BY e.updated_at ASC, e.id ASC
      LIMIT $2`,
    [staleSec, limit, tenantIds],
  );

  let reconciled = 0;
  for (const row of rows) {
    const targetMs = row.next_attempt_at ? Date.parse(row.next_attempt_at) : nowMs;
    const delayMs = Number.isFinite(targetMs) ? Math.max(0, targetMs - nowMs) : 0;

    const job: DeliveryJob = {
      eventId: row.event_id,
      tenantId: row.tenant_id,
      generation: row.delivery_generation,
      attemptNo: row.attempt_count + 1,
    };

    await o.enqueue(job, delayMs);
    reconciled += 1;
  }

  if (reconciled > 0) {
    o.log.info({ reconciled }, "reconciled orphaned events");
  }
  return reconciled;
}