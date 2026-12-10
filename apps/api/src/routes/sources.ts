import type { FastifyInstance } from "fastify";
import { withTenant, type PoolClient } from "@wl/db";
import { generateSigningSecret, seal, secretAad, validateDestinationUrl } from "@wl/domain";
import { CreateSourceBody, RotateSecretBody, UpdateSourceBody } from "@wl/shared";
import { audit } from "../audit.js";
import { authOf, requireAuth, requireTenant, tenantOf } from "../auth/guards.js";
import { ApiError, notFound, pgCode } from "../errors.js";
import type { Services } from "../services.js";
import { parse, uuidParam } from "../validate.js";

const SOURCE_COLUMNS =
  "s.id, s.name, s.destination_url, s.status, s.max_attempts, s.timeout_ms, s.rate_limit_per_min, s.max_payload_bytes, s.created_at, s.updated_at, " +
  "(SELECT v.version FROM source_secrets v WHERE v.source_id = s.id AND v.status = 'active') AS active_secret_version";

// Columns a client may change. Column names come from this fixed map, never from the request.
const UPDATABLE = ["name", "destination_url", "status", "max_attempts", "timeout_ms", "rate_limit_per_min", "max_payload_bytes"] as const;

function withIngestPath<T extends { id: string }>(row: T): T & { ingest_path: string } {
  return { ...row, ingest_path: `/api/v1/ingest/${row.id}` };
}

export function sourceRoutes(app: FastifyInstance, s: Services): void {
  const authed = requireAuth(s);

  function checkDestination(raw: string): string {
    const r = validateDestinationUrl(raw, s.settings.urlPolicy);
    if (!r.ok) throw new ApiError(400, "validation_error", "Destination URL is not allowed", [{ path: "destination_url", message: r.reason }]);
    return r.url.toString();
  }

  async function insertSecret(c: PoolClient, tenantId: string, sourceId: string, version: number): Promise<string> {
    const plaintext = generateSigningSecret();
    const sealed = seal(s.keyring, plaintext, secretAad(tenantId, sourceId, version));
    await c.query(
      "INSERT INTO source_secrets (tenant_id, source_id, version, ciphertext, nonce, key_id, status) VALUES ($1, $2, $3, $4, $5, $6, 'active')",
      [tenantId, sourceId, version, sealed.ciphertext, sealed.nonce, sealed.keyId],
    );
    return plaintext;
  }

  app.get("/tenants/:tid/sources", { preHandler: [authed, requireTenant(s, "source.read")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const r = await withTenant(s.pool, { tenantId, userId: authOf(req).userId }, (c) =>
      c.query("SELECT " + SOURCE_COLUMNS + " FROM event_sources s WHERE s.tenant_id = $1 AND s.deleted_at IS NULL ORDER BY s.created_at, s.id", [tenantId]),
    );
    return { data: r.rows.map(withIngestPath) };
  });

  app.get("/tenants/:tid/sources/:sid", { preHandler: [authed, requireTenant(s, "source.read")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const sourceId = uuidParam((req.params as Record<string, string>)["sid"], "Source");
    const out = await withTenant(s.pool, { tenantId, userId: authOf(req).userId }, async (c) => {
      const src = await c.query("SELECT " + SOURCE_COLUMNS + " FROM event_sources s WHERE s.id = $1 AND s.deleted_at IS NULL", [sourceId]);
      // Secret METADATA only. Ciphertext and plaintext are never selected here.
      const secrets = await c.query(
        "SELECT version, status, created_at, expires_at, revoked_at FROM source_secrets WHERE source_id = $1 ORDER BY version DESC",
        [sourceId],
      );
      return { source: src.rows[0], secrets: secrets.rows };
    });
    if (!out.source) throw notFound("Source");
    return { data: { ...withIngestPath(out.source), secrets: out.secrets } };
  });

  app.post("/tenants/:tid/sources", { preHandler: [authed, requireTenant(s, "source.manage")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const body = parse(CreateSourceBody, req.body);
    const destination = checkDestination(body.destination_url);
    try {
      const created = await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
        const ins = await c.query<{ id: string }>(
          "INSERT INTO event_sources (tenant_id, name, destination_url, max_attempts, timeout_ms, rate_limit_per_min, max_payload_bytes) " +
            "VALUES ($1, $2, $3, COALESCE($4, 8), COALESCE($5, 10000), COALESCE($6, 600), COALESCE($7, 262144)) RETURNING id",
          [tenantId, body.name, destination, body.max_attempts ?? null, body.timeout_ms ?? null, body.rate_limit_per_min ?? null, body.max_payload_bytes ?? null],
        );
        const sourceId = ins.rows[0]?.id ?? "";
        const signingSecret = await insertSecret(c, tenantId, sourceId, 1);
        await audit(c, {
          tenantId, actorId: auth.userId, action: "source.create", resourceType: "source", resourceId: sourceId,
          metadata: { name: body.name, destination_host: new URL(destination).host }, requestId: req.id, ip: req.ip,
        });
        const row = await c.query("SELECT " + SOURCE_COLUMNS + " FROM event_sources s WHERE s.id = $1", [sourceId]);
        return { row: row.rows[0], signingSecret };
      });
      // The signing secret is returned exactly once, here.
      return reply.code(201).send({ data: { ...withIngestPath(created.row), signing_secret: created.signingSecret } });
    } catch (e) {
      if (pgCode(e) === "23505") throw new ApiError(409, "conflict", "A source with this name already exists");
      throw e;
    }
  });

  app.patch("/tenants/:tid/sources/:sid", { preHandler: [authed, requireTenant(s, "source.manage")] }, async (req) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const sourceId = uuidParam((req.params as Record<string, string>)["sid"], "Source");
    const body = parse(UpdateSourceBody, req.body);

    const sets: string[] = [];
    const values: unknown[] = [sourceId];
    for (const col of UPDATABLE) {
      const v = body[col];
      if (v === undefined) continue;
      values.push(col === "destination_url" ? checkDestination(v as string) : v);
      sets.push(col + " = $" + values.length);
    }
    try {
      const row = await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
        const upd = await c.query(
          "UPDATE event_sources SET " + sets.join(", ") + ", updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id",
          values,
        );
        if (upd.rowCount === 0) throw notFound("Source");
        await audit(c, {
          tenantId, actorId: auth.userId, action: "source.update", resourceType: "source", resourceId: sourceId,
          metadata: { fields: Object.keys(body).join(",") }, requestId: req.id, ip: req.ip,
        });
        const r = await c.query("SELECT " + SOURCE_COLUMNS + " FROM event_sources s WHERE s.id = $1", [sourceId]);
        return r.rows[0];
      });
      return { data: withIngestPath(row) };
    } catch (e) {
      if (pgCode(e) === "23505") throw new ApiError(409, "conflict", "A source with this name already exists");
      throw e;
    }
  });

  app.delete("/tenants/:tid/sources/:sid", { preHandler: [authed, requireTenant(s, "source.manage")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const sourceId = uuidParam((req.params as Record<string, string>)["sid"], "Source");
    await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
      // Soft delete: events keep their source for history; the source stops accepting traffic immediately.
      const r = await c.query("UPDATE event_sources SET deleted_at = now(), status = 'disabled', updated_at = now() WHERE id = $1 AND deleted_at IS NULL", [sourceId]);
      if (r.rowCount === 0) throw notFound("Source");
      await c.query("UPDATE source_secrets SET status = 'revoked', revoked_at = now() WHERE source_id = $1 AND status <> 'revoked'", [sourceId]);
      await audit(c, { tenantId, actorId: auth.userId, action: "source.delete", resourceType: "source", resourceId: sourceId, requestId: req.id, ip: req.ip });
    });
    return reply.code(204).send();
  });

  // ---------- zero-downtime secret rotation ----------
  app.post("/tenants/:tid/sources/:sid/secrets/rotate", { preHandler: [authed, requireTenant(s, "secret.rotate")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const sourceId = uuidParam((req.params as Record<string, string>)["sid"], "Source");
    const body = parse(RotateSecretBody, req.body ?? {});

    const out = await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
      // Row lock serialises concurrent rotations of the same source.
      const lock = await c.query("SELECT id FROM event_sources WHERE id = $1 AND deleted_at IS NULL FOR UPDATE", [sourceId]);
      if (lock.rowCount === 0) throw notFound("Source");
      await c.query("UPDATE source_secrets SET status = 'revoked', revoked_at = now() WHERE source_id = $1 AND status = 'previous'", [sourceId]);
      if (body.overlap_hours === 0) {
        await c.query("UPDATE source_secrets SET status = 'revoked', revoked_at = now() WHERE source_id = $1 AND status = 'active'", [sourceId]);
      } else {
        await c.query(
          "UPDATE source_secrets SET status = 'previous', expires_at = now() + ($2::int * interval '1 hour') WHERE source_id = $1 AND status = 'active'",
          [sourceId, body.overlap_hours],
        );
      }
      const v = await c.query<{ next: number }>("SELECT COALESCE(MAX(version), 0) + 1 AS next FROM source_secrets WHERE source_id = $1", [sourceId]);
      const version = Number(v.rows[0]?.next ?? 1);
      const signingSecret = await insertSecret(c, tenantId, sourceId, version);
      await audit(c, {
        tenantId, actorId: auth.userId, action: "source.secret.rotate", resourceType: "source", resourceId: sourceId,
        metadata: { new_version: version, overlap_hours: body.overlap_hours }, requestId: req.id, ip: req.ip,
      });
      return { version, signingSecret };
    });
    return reply.code(201).send({ data: { version: out.version, signing_secret: out.signingSecret, overlap_hours: body.overlap_hours } });
  });

  app.post("/tenants/:tid/sources/:sid/secrets/:version/revoke", { preHandler: [authed, requireTenant(s, "secret.rotate")] }, async (req, reply) => {
    const { tenantId } = tenantOf(req);
    const auth = authOf(req);
    const params = req.params as Record<string, string>;
    const sourceId = uuidParam(params["sid"], "Source");
    const version = Number(params["version"]);
    if (!Number.isInteger(version) || version < 1) throw notFound("Secret version");

    await withTenant(s.pool, { tenantId, userId: auth.userId }, async (c) => {
      const r = await c.query(
        "UPDATE source_secrets SET status = 'revoked', revoked_at = now() WHERE source_id = $1 AND version = $2 AND status = 'previous'",
        [sourceId, version],
      );
      if (r.rowCount === 0) {
        const exists = await c.query<{ status: string }>("SELECT status FROM source_secrets WHERE source_id = $1 AND version = $2", [sourceId, version]);
        const status = exists.rows[0]?.status;
        if (!status) throw notFound("Secret version");
        if (status === "active") throw new ApiError(409, "conflict", "The active secret cannot be revoked; rotate it instead");
        return; // already revoked: idempotent
      }
      await audit(c, {
        tenantId, actorId: auth.userId, action: "source.secret.revoke", resourceType: "source", resourceId: sourceId,
        metadata: { version }, requestId: req.id, ip: req.ip,
      });
    });
    return reply.code(204).send();
  });
}
