import type { Logger } from "pino";
import { withTransaction, type Pool } from "@wl/db";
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
import type { DestinationGate } from "./gate.js";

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
  | { readonly kind: "dead"; readonly errorClass: string }
  /** Destination is protected (open breaker or rate limit). No attempt was consumed. */
  | { readonly kind: "deferred"; readonly delayMs: number };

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
  /** Per-destination breaker and rate limit. Optional: absent means no protection (used by older tests). */
  readonly gate?: DestinationGate;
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

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

export async function processDelivery(job: DeliveryJob, deps: DeliveryDeps): Promise<DeliveryResult> {
  const { pool, log } = deps;

  // ---- 0. destination protection, BEFORE the claim so a deferred job consumes no attempt ----
  let gateKey: string | null = null;
  if (deps.gate) {
    const dest = await pool.query<{ destination_url: string }>(
      "SELECT s.destination_url FROM events e JOIN event_sources s ON s.id = e.source_id WHERE e.id = $1 AND e.tenant_id = $2",
      [job.eventId, job.tenantId],
    );
    const url = dest.rows[0]?.destination_url;
    if (url !== undefined) {
      gateKey = `${job.tenantId}:${hostOf(url)}`;
      const admission = await deps.gate.admit(gateKey);
      if (!admission.admitted) {
        log.info({ event_id: job.eventId, delay_ms: admission.delayMs }, "delivery deferred: destination protected");
        return { kind: "deferred", delayMs: admission.delayMs };
      }
    }
  }

  // ---- 1. claim (compare-and-set) ----
  const claimed = await pool.query<ClaimedEvent>(
    "UPDATE events SET status = 'processing', attempt_count = attempt_count + 1, next_attempt_at = NULL, " +
      "lease_expires_at = now() + ($5::int * interval '1 millisecond') " +
      "WHERE id = $1 AND tenant_id = $2 AND delivery_generation = $3 AND attempt_count = $4 AND status IN ('queued', 'retrying') " +
      "RETURNING source_id, event_type, payload, source_sequence, source_timestamp",
    [job.eventId, job.tenantId, job.generation, job.attemptNo - 1, deps.settings.leaseMs],
  );
  const ev = claimed.rows[0];

  if (!ev) {
    const diag = await pool
      .query("SELECT id, tenant_id, status, delivery_generation, attempt_count FROM events WHERE id = $1", [job.eventId])
      .catch((err) => ({ rows: [{ queryError: String(err) }] }));
    log.warn({ job, dbRow: diag.rows[0] ?? null }, "stale delivery job ignored");
    return { kind: "stale" };
  }

  const startedAt = new Date(deps.now());
  const srcRes = await pool.query<SourceRow>(
    "SELECT destination_url, status, max_attempts, timeout_ms, deleted_at FROM event_sources WHERE id = $1",
    [ev.source_id],
  );
  const src = srcRes.rows[0];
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
    const secretRes = await pool.query<{ version: number; ciphertext: Buffer; nonce: Buffer; key_id: string }>(
      "SELECT version, ciphertext, nonce, key_id FROM source_secrets WHERE source_id = $1 AND status = 'active'",
      [ev.source_id],
    );
    const row = secretRes.rows[0];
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
      else kind = "retryable";
      attempt = {
        outcome: res.outcome, kind, httpStatus: res.httpStatus, latencyMs: res.latencyMs, errorClass: res.errorClass,
        errorMessage: res.errorMessage, snippet: res.snippet, retryAfterMs: res.retryAfterMs,
      };
    }
  }

  // ---- 3. record the attempt and the new event state atomically ----
  const prior = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM delivery_attempts WHERE event_id = $1 AND delivery_generation = $2",
    [job.eventId, job.generation],
  );
  const attemptsInGeneration = (prior.rows[0]?.n ?? 0) + 1;
  const next: "delivered" | "retry" | "dead" = attempt.kind === "success" ? "delivered" : decideAfterFailure(attempt.kind, attemptsInGeneration, maxAttempts);
  const delayMs = next === "retry" ? nextDelayMs(attemptsInGeneration, deps.settings.backoff, deps.random, attempt.retryAfterMs) : 0;
  const finishedAt = new Date(deps.now());

  try {
    await withTransaction(pool, async (c) => {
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
    if (err instanceof LostClaim || (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505")) {
      log.warn({ event_id: job.eventId, attempt_no: job.attemptNo }, "delivery result discarded: claim was lost");
      return { kind: "stale" };
    }
    throw err;
  }

  // ---- 3b. feed the breaker. Only real contact with the destination counts (not config or secret problems). ----
  if (gateKey !== null && deps.gate) {
    const contacted = attempt.outcome === "timeout" || attempt.outcome === "network_error" || attempt.outcome === "http_error";
    if (attempt.kind === "success") await deps.gate.report(gateKey, "success");
    else if (contacted && attempt.kind === "retryable") await deps.gate.report(gateKey, "retryable");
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