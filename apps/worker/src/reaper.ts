import type { Logger } from "pino";
import type { Pool } from "@wl/db";
import type { DeliverySettings } from "./delivery/processor.js";

export interface ReaperOptions {
  readonly pool: Pool;
  readonly settings: DeliverySettings;
  readonly log: Logger;
  readonly maxAttempts?: number;
  readonly baseRetryDelayMs?: number;
  readonly batchSize?: number;
  readonly tenantIds?: readonly string[];
  readonly now?: () => number;
}

interface ExpiredLeaseRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly delivery_generation: number;
  readonly attempt_count: number;
}

export async function reapOnce(o: ReaperOptions): Promise<number> {
  const limit = o.batchSize ?? 100;
  const maxAttempts = o.maxAttempts ?? 5;
  const baseDelayMs = o.baseRetryDelayMs ?? 2_000;
  const nowMs = (o.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const tenantIds = o.tenantIds && o.tenantIds.length > 0 ? o.tenantIds : null;

  const client = await o.pool.connect();
  let reaped = 0;

  try {
    await client.query("BEGIN");

    const expired = await client.query<ExpiredLeaseRow>(
      `SELECT id, tenant_id, delivery_generation, attempt_count
         FROM events
        WHERE status = 'delivering'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at <= now()
          AND ($2::uuid[] IS NULL OR tenant_id = ANY($2::uuid[]))
        ORDER BY lease_expires_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT $1`,
      [limit, tenantIds],
    );

    for (const ev of expired.rows) {
      const nextAttempt = ev.attempt_count + 1;
      const exhausted = nextAttempt >= maxAttempts;
      const delayMs = exhausted ? 0 : Math.min(baseDelayMs * 2 ** (nextAttempt - 1), 300_000);
      const nextStatus = exhausted ? "dead" : "failed";
      const nextRunAt = exhausted ? null : new Date(nowMs + delayMs).toISOString();

      await client.query(
        `INSERT INTO delivery_attempts
           (tenant_id, event_id, attempt_no, delivery_generation, trigger, outcome, error_class, worker_id, started_at, finished_at)
         VALUES
           ($1::uuid, $2::uuid, $3, $4, 'reaper', 'failed', 'lease_expired', 'reaper', $5::timestamptz, $5::timestamptz)
         ON CONFLICT DO NOTHING`,
        [ev.tenant_id, ev.id, nextAttempt, ev.delivery_generation, nowIso],
      );

      await client.query(
        `UPDATE events
            SET status = $2,
                attempt_count = $3,
                last_error_class = 'lease_expired',
                next_attempt_at = $4::timestamptz,
                dead_at = CASE WHEN $2 = 'dead' THEN $5::timestamptz ELSE dead_at END,
                lease_expires_at = NULL,
                leased_by = NULL
          WHERE id = $1::uuid
            AND tenant_id = $6::uuid
            AND status = 'delivering'`,
        [ev.id, nextStatus, nextAttempt, nextRunAt, nowIso, ev.tenant_id],
      );

      if (!exhausted) {
        await client.query(
          `INSERT INTO outbox_events (tenant_id, aggregate_id, generation, available_at)
           VALUES ($1::uuid, $2::uuid, $3, $4::timestamptz)
           ON CONFLICT DO NOTHING`,
          [ev.tenant_id, ev.id, ev.delivery_generation, nextRunAt],
        );
      }

      reaped += 1;
    }

    await client.query("COMMIT");
    if (reaped > 0) {
      o.log.warn({ reaped }, "reaped expired delivery leases");
    }
    return reaped;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}