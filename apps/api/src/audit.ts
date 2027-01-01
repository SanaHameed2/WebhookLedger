import type { PoolClient } from "@wl/db";

export interface AuditEntry {
  tenantId: string | null;
  /** Who acted: a signed-in user, or a workspace API key (its id). Defaults to "user". */
  actorType?: "user" | "api_key";
  actorId: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  /** Explicit, hand-picked fields only. NEVER pass request bodies: they may contain secrets. */
  metadata?: Record<string, string | number | boolean | null>;
  requestId: string;
  ip: string;
}

/** Written inside the same transaction as the change it describes, so the log cannot disagree with reality. */
export async function audit(client: PoolClient, e: AuditEntry): Promise<void> {
  await client.query(
    "INSERT INTO audit_logs (tenant_id, actor_type, actor_id, action, resource_type, resource_id, metadata, request_id, ip) " +
      "VALUES ($1, $2::actor_type, $3, $4, $5, $6, $7, $8, $9)",
    [
      e.tenantId,
      e.actorType ?? "user",
      e.actorId,
      e.action,
      e.resourceType ?? null,
      e.resourceId ?? null,
      JSON.stringify(e.metadata ?? {}),
      e.requestId,
      e.ip,
    ],
  );
}
