import type { Logger } from "pino";
import type { Pool } from "@wl/db";

export const RETENTION_INTERVAL_MS = 60 * 60_000;
export const RETENTION_BATCH_SIZE = 500;

export interface RetentionDeps {
  readonly pool: Pool;
  readonly log: Logger;
  readonly batchSize?: number;
  /** Tests only: restrict to specific tenants. Production passes nothing = all tenants. */
  readonly tenantIds?: readonly string[];
}

/**
 * Removes payloads older than the tenant's retention period. Only finished events (delivered or dead) are
 * touched, so a pending delivery never loses its body. Metadata, hash and attempts are kept.
 */
export async function purgePayloads(deps: RetentionDeps): Promise<number> {
  const tenantFilter = deps.tenantIds && deps.tenantIds.length > 0 ? [...deps.tenantIds] : null;
  const res = await deps.pool.query(
    "WITH due AS (" +
      "SELECT e.id FROM events e JOIN tenants t ON t.id = e.tenant_id " +
      "WHERE e.payload IS NOT NULL AND e.status IN ('delivered', 'dead') " +
      "AND e.received_at < now() - make_interval(days => t.payload_retention_days) " +
      "AND ($2::uuid[] IS NULL OR e.tenant_id = ANY($2::uuid[])) " +
      "ORDER BY e.received_at LIMIT $1 FOR UPDATE OF e SKIP LOCKED) " +
      "UPDATE events SET payload = NULL, payload_purged_at = now() FROM due WHERE events.id = due.id",
    [deps.batchSize ?? RETENTION_BATCH_SIZE, tenantFilter],
  );
  const purged = res.rowCount ?? 0;
  if (purged > 0) deps.log.info({ purged }, "retention removed event payloads");
  return purged;
}

/** Deletes expired and revoked dashboard sessions. */
export async function purgeSessions(deps: RetentionDeps): Promise<number> {
  const res = await deps.pool.query<{ n: number }>("SELECT purge_dead_sessions($1) AS n", [deps.batchSize ?? RETENTION_BATCH_SIZE]);
  const deleted = res.rows[0]?.n ?? 0;
  if (deleted > 0) deps.log.info({ deleted }, "retention removed dead sessions");
  return deleted;
}
