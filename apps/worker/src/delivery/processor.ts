import type { Logger } from "pino";
import { withTenant, withTransaction, type Pool } from "@wl/db";
import {
  decideAfterFailure,
  failureKindForStatus,
  nextDelayMs,
  open,
  secretAad,
  signRequest,
  type BackoffPolicy,
  type FailureKind,
  type Keyring,
} from "@wl/domain";
import type { HttpDeliverer } from "./http.js";

/** One scheduled delivery attempt. `attemptNo` is the attempt this job is allowed to perform. */
export interface DeliveryJob {
  readonly eventId: string;
  readonly tenantId: string;
  readonly generation: number;
  readonly attemptNo: number;
}

export const deliveryJobId = (j: DeliveryJob): string => `${j.eventId}_${j.generation}_${j.attemptNo}`;

export type DeliveryResult =
  | { readonly kind: "stale" }
  | { readonly kind: "delivered" }
  | { readonly kind: "retry"; readonly delayMs: number }
  | { readonly kind: "dead"; readonly errorClass: string };

export interface DeliverySettings {
  readonly backoff: BackoffPolicy;
  /** How long a claimed attempt may run before the lease reaper treats the worker as crashed. */
  readonly leaseMs: number;
}

export interface DeliveryDeps {
  readonly pool: Pool;
  readonly keyring: Keyring;
  readonly http: HttpDeliverer;
  /** Schedules a (possibly delayed) job. Must be idempotent per job id. */
  readonly enqueue: (job: DeliveryJob, delayMs: number) => Promise<void>;
  readonly random: () => number;
  readonly now: () => number;
  readonly workerId: string;
  readonly settings: DeliverySettings;
  readonly log: Logger;
}

type AttemptOutcome = "success" | "http_error" | "timeout" | "network_error" | "ssrf_blocked" | "circuit_open" | "internal_error";

interface AttemptResult {
  readonly outcome: AttemptOutcome;
  readonly kind: FailureKind | "success";
  readonly httpStatus: number | null;
  readonly latencyMs: number | null;
  readonly errorClass: string | null;
  readonly errorMessage: string | null;
  readonly snippet: string | null;
  readonly retryAfterMs: number | undefined;
}

interface ClaimedEvent {
  source_id: string;
  event_type: string;
  payload: unknown;
  source_sequence: string | null;
  source_timestamp: Date;
}

interface SourceRow {
  destination_url: string;
  status: string;
  max_attempts: number;
  timeout_ms: number;
  deleted_at: Date | null;
}

class LostClaim extends Error {
  constructor() {
    super("delivery claim was lost");
    this.name = "LostClaim";
  }
}

const config = (outcome: AttemptOutcome, kind: FailureKind, errorClass: string, message: string): AttemptResult => ({
  outcome, kind, httpStatus: null, latencyMs: null, errorClass, errorMessage: message, snippet: null, retryAfterMs: undefined,
});

/**
 * Performs ONE delivery attempt. Safe to call any number of times for the same job (at-least-once queue,
 * duplicate publishes, stalled-job re-runs): the claim below is a compare-and-set, so at most one caller per
 * attempt number ever proceeds; everyone else gets `stale` and does nothing.
 *
 * Guarantee: at-least-once to the destination. If this process dies after the HTTP request but before the
 * result is recorded, the lease reaper reschedules the event and the destination can receive it again.
 * Destinations must de-duplicate on `X-Ledger-Event-Id`.
 */
export async function processDelivery(job: DeliveryJob, deps: DeliveryDeps): Promise<DeliveryResult> {
  const { pool, log } = deps;
  const tenantCtx = { tenantId: job.tenantId };

  // ---- 1. claim (compare-and-set) ----
  // Blocks briefly on the row lock if the relay is still committing the 'received' -> 'queued' transition.
  const ev = await withTenant(pool, tenantCtx, async (c) => {
    const claimed = await c.query<ClaimedEvent>(
      "UPDATE events SET status = 'processing', attempt_count = attempt_count + 1, next_attempt_at = NULL, " +
        "lease_expires_at = now() + ($5::int * interval '1 millisecond') " +
        "WHERE id = $1 AND tenant_id = $2 AND delivery_generation = $3 AND attempt_count = $4 AND status IN ('queued', 'retrying') " +
        "RETURNING source_id, event_type, payload, source_sequence, source_timestamp",
      [job.eventId, job.tenantId, job.generation, job.attemptNo - 1, deps.settings.leaseMs],
    );
    return claimed.rows[0];
  });

  if (!ev) {
    const diag = await withTenant(pool, tenantCtx, async (c) =>
      c.query("SELECT id, tenant_id, status, delivery_generation, attempt_count FROM events WHERE id = $1", [job.eventId]),
    ).catch((err) => ({ rows: [{ queryError: String(err) }] }));
    log.warn({ job, dbRow: diag.rows[0] ?? null }, "stale delivery job ignored");
    return { kind: "stale" };
  }

  const startedAt = new Date(deps.now());
  const src = await withTenant(pool, tenantCtx, async (c) => {
    const srcRes = await c.query<SourceRow>(
      "SELECT destination_url, status, max_attempts, timeout_ms, deleted_at FROM event_sources WHERE id = $1",
      [ev.source_id],
    );
    return srcRes.rows[0];
  });
  const maxAttempts = src?.max_attempts ?? 1;

  // ---- 2. decide what to send, or why we cannot ----
  let attempt: AttemptResult;
  if (!src || src.deleted_at !== null || src.status === "disabled") {
    attempt = config("internal_error", "permanent", "source_unavailable", "source was deleted or disabled");
  } else if (src.status === "paused") {
    attempt = config("internal_error", "retryable", "source_paused", "source is paused");
  } else if (ev.payload === null || ev.payload === undefined) {
    attempt = config("internal_error", "permanent", "payload_purged", "payload was removed by the retention policy");
  } else {
    const row = await withTenant(pool, tenantCtx, async (c) => {
      const secretRes = await c.query<{ version: number; ciphertext: Buffer; nonce: Buffer; key_id: string }>(
        "SELECT version, ciphertext, nonce, key_id FROM source_secrets WHERE source_id = $1 AND status = 'active'",
        [ev.source_id],
      );
      return secretRes.rows[0];
    });
    let secret: string | null = null;
    let decryptFailed = false;
    if (row) {
      try {
        secret = open(deps.keyring, { ciphertext: row.ciphertext, nonce: row.nonce, keyId: row.key_id }, secretAad(job.tenantId, ev.source_id, row.version));
      } catch {
        decryptFailed = true;
      }
    }
    if (decryptFailed) {
      attempt = config("internal_error", "retryable", "secret_decrypt_failed", "signing secret could not be decrypted (check SECRETS_KEK_*)");
    } else if (secret === null) {
      attempt = config("internal_error", "permanent", "no_signing_secret", "source has no active signing secret");
    } else {
      const body = JSON.stringify(ev.payload);
      const timestamp = String(Math.floor(deps.now() / 1000));
      // Same signing protocol as ingest: the destination verifies with the secret it was given at source creation.
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": "WebhookLedger/1.0",
        ...signRequest(secret, timestamp, job.eventId, Buffer.from(body)),
        "x-ledger-event-id": job.eventId,
        "x-ledger-event-type": ev.event_type,
        "x-ledger-delivery-attempt": String(job.attemptNo),
        "x-ledger-source-timestamp": new Date(ev.source_timestamp).toISOString(),
      };
      if (ev.source_sequence !== null) headers["x-ledger-sequence"] = ev.source_sequence;

      const res = await deps.http.deliver({ url: src.destination_url, headers, body, timeoutMs: src.timeout_ms });
      let kind: FailureKind | "success";
      if (res.outcome === "success") kind = "success";
      else if (res.outcome === "ssrf_blocked") kind = "permanent";
      else if (res.outcome === "http_error" && res.httpStatus !== null) kind = failureKindForStatus(res.httpStatus);
      else kind = "retryable"; // timeouts and network errors: the destination may recover
      attempt = {
        outcome: res.outcome, kind, httpStatus: res.httpStatus, latencyMs: res.latencyMs, errorClass: res.errorClass,
        errorMessage: res.errorMessage, snippet: res.snippet, retryAfterMs: res.retryAfterMs,
      };
    }
  }

  // ---- 3. record the attempt and the new event state atomically ----
  // Only this worker holds the claim for this attempt number, so reading the count first is race-free.
  const prior = await withTenant(pool, tenantCtx, async (c) =>
    c.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM delivery_attempts WHERE event_id = $1 AND delivery_generation = $2",
      [job.eventId, job.generation],
    ),
  );
  const attemptsInGeneration = (prior.rows[0]?.n ?? 0) + 1;
  const next: "delivered" | "retry" | "dead" = attempt.kind === "success" ? "delivered" : decideAfterFailure(attempt.kind, attemptsInGeneration, maxAttempts);
  const delayMs = next === "retry" ? nextDelayMs(attemptsInGeneration, deps.settings.backoff, deps.random, attempt.retryAfterMs) : 0;
  const finishedAt = new Date(deps.now());

  try {
    await withTransaction(pool, async (c) => {
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [job.tenantId]);
      await c.query(
        "INSERT INTO delivery_attempts (tenant_id, event_id, delivery_generation, attempt_no, trigger, started_at, finished_at, outcome, " +
          "http_status, latency_ms, error_class, error_message, response_snippet, job_id, worker_id) " +
          "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
        [
          job.tenantId, job.eventId, job.generation, job.attemptNo, job.generation > 1 ? "replay" : "auto", startedAt, finishedAt, attempt.outcome,
          attempt.httpStatus, attempt.latencyMs, attempt.errorClass, attempt.errorMessage, attempt.snippet, deliveryJobId(job), deps.workerId,
        ],
      );
      const guard = "WHERE id = $1 AND delivery_generation = $2 AND attempt_count = $3 AND status = 'processing'";
      const params = [job.eventId, job.generation, job.attemptNo];
      let updated;
      if (next === "delivered") {
        updated = await c.query("UPDATE events SET status = 'delivered', delivered_at = now(), lease_expires_at = NULL, last_error_class = NULL " + guard, params);
      } else if (next === "retry") {
        updated = await c.query(
          "UPDATE events SET status = 'retrying', lease_expires_at = NULL, last_error_class = $4, next_attempt_at = now() + ($5::int * interval '1 millisecond') " + guard,
          [...params, attempt.errorClass, delayMs],
        );
      } else {
        updated = await c.query("UPDATE events SET status = 'dead', dead_at = now(), lease_expires_at = NULL, last_error_class = $4 " + guard, [...params, attempt.errorClass]);
      }
      if (updated.rowCount === 0) throw new LostClaim();
      if (next === "dead") {
        await c.query(
          "INSERT INTO audit_logs (tenant_id, actor_type, action, resource_type, resource_id, metadata) VALUES ($1, 'system', 'event.dead_lettered', 'event', $2, $3)",
          [job.tenantId, job.eventId, JSON.stringify({ error_class: attempt.errorClass, attempts: attemptsInGeneration, generation: job.generation })],
        );
      }
    });
  } catch (err) {
    // Unique violation on (event_id, attempt_no) or a failed guard: another actor (the lease reaper) already
    // settled this attempt. Do not double-count; our result is discarded.
    if (err instanceof LostClaim || (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505")) {
      log.warn({ event_id: job.eventId, attempt_no: job.attemptNo }, "delivery result discarded: claim was lost");
      return { kind: "stale" };
    }
    throw err;
  }

  log.info(
    { event_id: job.eventId, tenant_id: job.tenantId, generation: job.generation, attempt_no: job.attemptNo, outcome: attempt.outcome,
      http_status: attempt.httpStatus, latency_ms: attempt.latencyMs, error_class: attempt.errorClass, next },
    "delivery attempt finished",
  );

  // ---- 4. schedule the retry AFTER commit (DB first). If this fails, the reconciler re-creates the job. ----
  if (next === "retry") {
    try {
      await deps.enqueue({ ...job, attemptNo: job.attemptNo + 1 }, delayMs);
    } catch (err) {
      log.error({ event_id: job.eventId, err: err instanceof Error ? err.message : "unknown" }, "could not schedule retry job; reconciler will recover it");
    }
    return { kind: "retry", delayMs };
  }
  if (next === "dead") return { kind: "dead", errorClass: attempt.errorClass ?? "unknown" };
  return { kind: "delivered" };
}