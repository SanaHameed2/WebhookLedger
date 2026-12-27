import type { Logger } from "pino";
import { withTransaction, type Pool } from "@wl/db";
import { decideAfterFailure, nextDelayMs, type BackoffPolicy } from "@wl/domain";
import type { DeliveryJob } from "./delivery/processor.js";

export const REAPER_INTERVAL_MS = 15_000;
export const REAPER_BATCH_SIZE = 50;
export const CRASH_ERROR_CLASS = "worker_crash_lease_expired";

export interface ReaperDeps {
  readonly pool: Pool;
  readonly log: Logger;
  readonly backoff: BackoffPolicy;
  readonly random: () => number;
  /** Adds a retry job AFTER the reaper transaction commits. Must be idempotent per job id. */
  readonly enqueue: (job: DeliveryJob, delayMs: number) => Promise<void>;
  readonly batchSize?: number;
  /** Tests only: restrict to specific tenants. Production passes nothing = all tenants. */
  readonly tenantIds?: readonly string[];
}

export interface ReaperResult {
  readonly retried: number;
  readonly dead: number;
}

interface Expired {
  id: string;
  tenant_id: string;
  delivery_generation: number;
  attempt_count: number;
  max_attempts: number;
  claimed_at: string;
}

class LostRace extends Error {
  constructor() {
    super("event changed while being reaped");
    this.name = "LostRace";
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";
}

/**
 * Recovers events whose worker died mid-delivery.
 *
 * A claimed event is 'processing' with a lease. When the lease expires the worker is presumed dead. For each
 * expired event, in one transaction (row-locked, SKIP LOCKED so reapers never overlap):
 *   1. record the crashed attempt (attempt_no = the claimed attempt's number, outcome internal_error);
 *   2. count attempts in the current generation; decide retry or dead-letter with the source's max_attempts;
 *   3. dead  -> status 'dead' + audit 'event.dead_lettered';
 *      retry -> status 'retrying' with next_attempt_at; the retry job is enqueued after commit.
 * A worker that finishes at the same moment needs the same row lock to record its result, so one side wins;
 * a unique violation or a changed row is treated as "already settled" and skipped.
 */
export async function reapOnce(deps: ReaperDeps): Promise<ReaperResult> {
  const batch = deps.batchSize ?? REAPER_BATCH_SIZE;
  const tenantFilter = deps.tenantIds && deps.tenantIds.length > 0 ? [...deps.tenantIds] : null;
  const planned: Array<{ job: DeliveryJob; delayMs: number }> = [];
  let retried = 0;
  let dead = 0;

  await withTransaction(deps.pool, async (c) => {
    const expired = await c.query<Expired>(
      "SELECT e.id, e.tenant_id, e.delivery_generation, e.attempt_count, e.updated_at::text AS claimed_at, s.max_attempts " +
        "FROM events e JOIN event_sources s ON s.id = e.source_id " +
        "WHERE e.status = 'processing' AND e.lease_expires_at IS NOT NULL AND e.lease_expires_at < now() " +
        "AND ($2::uuid[] IS NULL OR e.tenant_id = ANY($2::uuid[])) " +
        "ORDER BY e.lease_expires_at LIMIT $1 FOR UPDATE OF e SKIP LOCKED",
      [batch, tenantFilter],
    );

    for (const ev of expired.rows) {
      await c.query("SAVEPOINT reap_event");
      try {
        const prior = await c.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM delivery_attempts WHERE event_id = $1 AND delivery_generation = $2",
          [ev.id, ev.delivery_generation],
        );
        const attemptsInGeneration = (prior.rows[0]?.n ?? 0) + 1;
        const next = decideAfterFailure("retryable", attemptsInGeneration, ev.max_attempts);

        await c.query(
          "INSERT INTO delivery_attempts (tenant_id, event_id, delivery_generation, attempt_no, trigger, started_at, finished_at, " +
            "outcome, error_class, error_message, worker_id) " +
            "VALUES ($1, $2, $3, $4, $5::attempt_trigger, $6::timestamptz, now(), 'internal_error', $7, $8, 'reaper')",
          [
            ev.tenant_id,
            ev.id,
            ev.delivery_generation,
            ev.attempt_count,
            ev.delivery_generation > 1 ? "replay" : "auto",
            ev.claimed_at,
            CRASH_ERROR_CLASS,
            "lease expired before the attempt finished; the worker presumed crashed",
          ],
        );

        if (next === "dead") {
          const upd = await c.query(
            "UPDATE events SET status = 'dead', dead_at = now(), lease_expires_at = NULL, last_error_class = $2 " +
              "WHERE id = $1 AND status = 'processing' AND attempt_count = $3",
            [ev.id, CRASH_ERROR_CLASS, ev.attempt_count],
          );
          if (upd.rowCount !== 1) throw new LostRace();
          await c.query(
            "INSERT INTO audit_logs (tenant_id, actor_type, action, resource_type, resource_id, metadata) " +
              "VALUES ($1, 'system', 'event.dead_lettered', 'event', $2, $3::jsonb)",
            [
              ev.tenant_id,
              ev.id,
              JSON.stringify({ error_class: CRASH_ERROR_CLASS, attempts: attemptsInGeneration, generation: ev.delivery_generation }),
            ],
          );
          dead++;
        } else {
          const delayMs = nextDelayMs(attemptsInGeneration, deps.backoff, deps.random);
          const upd = await c.query(
            "UPDATE events SET status = 'retrying', lease_expires_at = NULL, last_error_class = $2, " +
              "next_attempt_at = now() + ($4::int * interval '1 millisecond') " +
              "WHERE id = $1 AND status = 'processing' AND attempt_count = $3",
            [ev.id, CRASH_ERROR_CLASS, ev.attempt_count, delayMs],
          );
          if (upd.rowCount !== 1) throw new LostRace();
          planned.push({
            job: { eventId: ev.id, tenantId: ev.tenant_id, generation: ev.delivery_generation, attemptNo: ev.attempt_count + 1 },
            delayMs,
          });
          retried++;
        }
        await c.query("RELEASE SAVEPOINT reap_event");
      } catch (err) {
        await c.query("ROLLBACK TO SAVEPOINT reap_event");
        if (err instanceof LostRace || isUniqueViolation(err)) {
          deps.log.info({ event_id: ev.id }, "lease reaper skipped an event that settled concurrently");
          continue;
        }
        throw err;
      }
    }
  });

  for (const p of planned) {
    try {
      await deps.enqueue(p.job, p.delayMs);
    } catch (err) {
      // Committed state is 'retrying' without a job: the reconciler recreates it.
      deps.log.error(
        { event_id: p.job.eventId, err: err instanceof Error ? err.message : "unknown" },
        "could not enqueue reaper retry; reconciler will recover it",
      );
    }
  }
  if (retried + dead > 0) deps.log.warn({ retried, dead }, "reaped expired delivery leases");
  return { retried, dead };
}