import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { withTenant } from "@wl/db";
import {
  IDEMPOTENCY_KEY,
  checkTimestamp,
  exceedsJsonDepth,
  isTimestampShape,
  open,
  secretAad,
  verifySignature,
} from "@wl/domain";
import { IngestEnvelope } from "@wl/shared";
import { ApiError } from "../errors.js";
import { safeEqual } from "../security/tokens.js";
import type { Services } from "../services.js";
import { parse, uuidParam } from "../validate.js";

const MAX_JSON_DEPTH = 32;

interface ResolvedSource {
  r_source_id: string;
  r_tenant_id: string;
  r_status: string;
  r_max_payload_bytes: number;
  r_rate_limit_per_min: number;
}

/** One value or nothing: a duplicated header is treated as malformed. */
function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function rawBodyOf(req: FastifyRequest): Buffer {
  return Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
}

/**
 * POST /api/v1/ingest/:sourceId
 *
 * Order matters (each step is deliberate):
 *  1. Header SHAPE checks (400). Independent of any source, so they reveal nothing.
 *  2. Source lookup. Unknown / malformed source ids go through the same code path with a dummy secret.
 *  3. HMAC + timestamp window over the RAW bytes. Any failure is the same generic 401.
 *  4. Only now, for authentic callers: source status (409), payload size (413), rate limits (429),
 *     JSON/envelope validation (400), backpressure (503).
 *  5. One transaction: INSERT event ... ON CONFLICT DO NOTHING, and the outbox row for the same event.
 */
export function ingestRoutes(app: FastifyInstance, s: Services): void {
  app.post("/ingest/:sourceId", async (req, reply) => {
    const raw = rawBodyOf(req);

    // ---- 1. header shape ----
    const idempotencyKey = single(req.headers["idempotency-key"]);
    const timestampHeader = single(req.headers["x-ledger-timestamp"]);
    const signatureHeader = single(req.headers["x-ledger-signature"]);
    if (idempotencyKey === undefined || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new ApiError(400, "validation_error", "Idempotency-Key is required: 1-255 characters from A-Z a-z 0-9 _ : ~ + = / @ - (no dots)");
    }
    if (!isTimestampShape(timestampHeader)) {
      throw new ApiError(400, "validation_error", "X-Ledger-Timestamp is required (unix seconds)");
    }
    if (signatureHeader === undefined) {
      throw new ApiError(400, "validation_error", "X-Ledger-Signature is required (v1=<hex>)");
    }

    // ---- 2. source + candidate secrets ----
    const sourceIdRaw = (req.params as Record<string, string | undefined>)["sourceId"];
    let sourceId: string | null = null;
    try {
      sourceId = uuidParam(sourceIdRaw, "Source");
    } catch {
      sourceId = null; // malformed id: continue so timing and response match an unknown source
    }

    let source: ResolvedSource | undefined;
    const secrets: string[] = [];
    if (sourceId) {
      const r = await s.pool.query<ResolvedSource>(
        "SELECT r_source_id, r_tenant_id, r_status, r_max_payload_bytes, r_rate_limit_per_min FROM resolve_source($1)",
        [sourceId],
      );
      source = r.rows[0];
      if (source) {
        const rows = await s.pool.query<{ r_version: number; r_ciphertext: Buffer; r_nonce: Buffer; r_key_id: string }>(
          "SELECT r_version, r_ciphertext, r_nonce, r_key_id FROM resolve_source_secrets($1)",
          [source.r_source_id],
        );
        for (const row of rows.rows) {
          try {
            secrets.push(
              open(s.keyring, { ciphertext: row.r_ciphertext, nonce: row.r_nonce, keyId: row.r_key_id }, secretAad(source.r_tenant_id, source.r_source_id, row.r_version)),
            );
          } catch {
            req.log.error({ source_id: source.r_source_id, secret_version: row.r_version }, "cannot decrypt source signing secret");
          }
        }
        // Secrets exist but none decrypt: wrong/missing KEK. That is OUR fault, not the caller's: surface as 500.
        if (rows.rows.length > 0 && secrets.length === 0) throw new Error("no decryptable signing secret for source");
      }
    }

    // ---- 3. authenticate (same work whether or not the source exists) ----
    const candidates = secrets.length > 0 ? secrets : [randomBytes(32).toString("base64url")];
    const signatureOk = verifySignature(candidates, timestampHeader, idempotencyKey, raw, signatureHeader);
    const timestamp = checkTimestamp(timestampHeader, Math.floor(Date.now() / 1000), s.ingest.toleranceSec);
    const authentic = signatureOk && timestamp !== null && source !== undefined && secrets.length > 0;
    if (!authentic || !source) {
      req.log.warn(
        { reason: !source ? "unknown_source" : !signatureOk ? "bad_signature" : "stale_timestamp", source_id: sourceId },
        "ingest authentication failed",
      );
      throw new ApiError(401, "unauthenticated", "Invalid signature");
    }
    const tenantId = source.r_tenant_id;
    req.log = req.log.child({ tenant_id: tenantId, source_id: source.r_source_id });

    // ---- 4. authenticated-only checks ----
    if (source.r_status !== "active") throw new ApiError(409, "conflict", "This source is not accepting events");
    if (raw.length > source.r_max_payload_bytes) {
      throw new ApiError(413, "payload_too_large", `Payload exceeds this source's limit of ${source.r_max_payload_bytes} bytes`);
    }

    const bySource = await s.ingestLimiter.consume(`ingest:src:${source.r_source_id}`, source.r_rate_limit_per_min, 60);
    const byTenant = bySource.allowed ? await s.ingestLimiter.consume(`ingest:tnt:${tenantId}`, s.ingest.tenantLimitPerMin, 60) : bySource;
    if (!bySource.allowed || !byTenant.allowed) {
      const wait = Math.max(bySource.retryAfterSec, byTenant.retryAfterSec);
      throw new ApiError(429, "rate_limited", "Rate limit exceeded", undefined, wait);
    }

    let json: unknown;
    try {
      json = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new ApiError(400, "validation_error", "Body must be valid JSON");
    }
    if (exceedsJsonDepth(json, MAX_JSON_DEPTH)) {
      throw new ApiError(400, "validation_error", `JSON nesting is limited to ${MAX_JSON_DEPTH} levels`);
    }
    const envelope = parse(IngestEnvelope, json);

    // ---- 5. durable, atomic accept ----
    const bodyHash = createHash("sha256").update(raw).digest();
    const outcome = await withTenant(s.pool, { tenantId }, async (c) => {
      const max = s.ingest.maxPendingPerTenant;
      const pending = await c.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM (SELECT 1 FROM outbox_events WHERE tenant_id = $1 AND published_at IS NULL LIMIT $2) pending",
        [tenantId, max],
      );
      if ((pending.rows[0]?.n ?? 0) >= max) {
        throw new ApiError(503, "unavailable", "Ingest is temporarily backed up. Retry shortly.", undefined, 30);
      }

      const inserted = await c.query<{ id: string; status: string }>(
        "INSERT INTO events (tenant_id, source_id, idempotency_key, event_type, payload, payload_sha256, source_timestamp, source_sequence) " +
          "VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), $8) " +
          "ON CONFLICT (source_id, idempotency_key) DO NOTHING RETURNING id, status",
        [tenantId, source.r_source_id, idempotencyKey, envelope.type, JSON.stringify(json), bodyHash, timestamp, envelope.sequence ?? null],
      );
      const created = inserted.rows[0];
      if (created) {
        // Same transaction as the event: either both exist or neither does.
        await c.query("INSERT INTO outbox_events (tenant_id, aggregate_id, generation, payload) VALUES ($1, $2, 1, $3)", [
          tenantId,
          created.id,
          JSON.stringify({ event_type: envelope.type }),
        ]);
        return { kind: "created" as const, id: created.id, status: created.status };
      }

      const existing = await c.query<{ id: string; status: string; payload_sha256: Buffer }>(
        "SELECT id, status, payload_sha256 FROM events WHERE source_id = $1 AND idempotency_key = $2",
        [source.r_source_id, idempotencyKey],
      );
      const row = existing.rows[0];
      if (!row) throw new Error("conflicting event vanished"); // cannot happen: rows are never deleted by the API
      if (!safeEqual(row.payload_sha256, bodyHash)) return { kind: "conflict" as const };
      return { kind: "duplicate" as const, id: row.id, status: row.status };
    });

    if (outcome.kind === "conflict") {
      throw new ApiError(409, "idempotency_conflict", "This Idempotency-Key was already used with a different payload");
    }
    req.log.info({ event_id: outcome.id, duplicate: outcome.kind === "duplicate" }, "ingest accepted");
    if (outcome.kind === "duplicate") {
      return reply.code(200).send({ data: { event_id: outcome.id, status: outcome.status, duplicate: true } });
    }
    return reply.code(202).send({ data: { event_id: outcome.id, status: outcome.status, duplicate: false } });
  });
}
