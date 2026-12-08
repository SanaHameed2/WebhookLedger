import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EVENT_STATUSES, canTransition } from "../../packages/domain/src/event-state.js";
import { app, asTenant, owner, seedTenant, worker, type Fixture } from "./helpers.js";

let o: pg.Pool, a: pg.Pool, w: pg.Pool;
let A: Fixture, B: Fixture;

beforeAll(async () => {
  o = owner(); a = app(); w = worker();
  A = await seedTenant(o, "tenant-a");
  B = await seedTenant(o, "tenant-b");
});
afterAll(async () => { await Promise.all([o.end(), a.end(), w.end()]); });

describe("tenant isolation (RLS) as the API runtime role", () => {
  it("fails closed: no tenant context => zero rows on every tenant table", async () => {
    for (const t of ["events", "event_sources", "source_secrets", "delivery_attempts", "outbox_events", "audit_logs", "api_keys", "tenant_memberships"]) {
      const r = await asTenant(a, null, null, (c) => c.query(`SELECT count(*)::int AS n FROM ${t}`));
      expect(r.rows[0].n, t).toBe(0);
    }
  });

  it("tenant A context sees only tenant A events", async () => {
    const r = await asTenant(a, A.tenantId, null, (c) => c.query("SELECT tenant_id FROM events"));
    expect(r.rows.length).toBeGreaterThan(0);
    expect(new Set(r.rows.map((x) => x.tenant_id))).toEqual(new Set([A.tenantId]));
  });

  it("cannot read another tenant's event even by primary key", async () => {
    const r = await asTenant(a, A.tenantId, null, (c) => c.query("SELECT id FROM events WHERE id = $1", [B.eventId]));
    expect(r.rowCount).toBe(0);
  });

  it("cannot insert a row for another tenant (WITH CHECK)", async () => {
    await expect(asTenant(a, A.tenantId, null, (c) =>
      c.query(`INSERT INTO event_sources (tenant_id, name, destination_url) VALUES ($1, 'evil', 'https://x.test')`, [B.tenantId]),
    )).rejects.toThrow(/row-level security/);
  });

  it("cannot update another tenant's rows (silently matches nothing)", async () => {
    const r = await asTenant(a, A.tenantId, null, (c) => c.query("UPDATE event_sources SET name = 'pwned' WHERE id = $1", [B.sourceId]));
    expect(r.rowCount).toBe(0);
  });

  it("users are not a global directory", async () => {
    const r = await asTenant(a, A.tenantId, A.userId, (c) => c.query("SELECT id FROM users WHERE id = $1", [B.userId]));
    expect(r.rowCount).toBe(0);
    const self = await asTenant(a, A.tenantId, A.userId, (c) => c.query("SELECT id FROM users WHERE id = $1", [A.userId]));
    expect(self.rowCount).toBe(1);
  });

  it("a user only lists their own workspaces", async () => {
    const r = await asTenant(a, null, A.userId, (c) => c.query("SELECT tenant_id FROM tenant_memberships"));
    expect(r.rows.map((x) => x.tenant_id)).toEqual([A.tenantId]);
    const t = await asTenant(a, null, A.userId, (c) => c.query("SELECT id FROM tenants"));
    expect(t.rows.map((x) => x.id)).toEqual([A.tenantId]);
  });
});

describe("pre-tenant entry points (SECURITY DEFINER)", () => {
  it("resolve_source maps a source id to its tenant without any context", async () => {
    const r = await asTenant(a, null, null, (c) => c.query("SELECT r_tenant_id, r_status FROM resolve_source($1)", [A.sourceId]));
    expect(r.rows).toEqual([{ r_tenant_id: A.tenantId, r_status: "active" }]);
  });

  it("resolve_source returns nothing for unknown ids", async () => {
    const r = await asTenant(a, null, null, (c) => c.query("SELECT * FROM resolve_source('00000000-0000-0000-0000-000000000000')"));
    expect(r.rowCount).toBe(0);
  });

  it("create_tenant makes the caller the first admin", async () => {
    const reg = await asTenant(a, null, null, (c) => c.query("SELECT register_user($1, 'hash', 'T') AS id", [`new-${Date.now()}@Example.test`]));
    const uid = reg.rows[0].id as string;
    const t = await asTenant(a, null, null, (c) => c.query("SELECT create_tenant('Acme', $1, $2) AS id", [`acme-${Date.now()}`, uid]));
    const m = await asTenant(a, t.rows[0].id, uid, (c) => c.query("SELECT role FROM tenant_memberships"));
    expect(m.rows).toEqual([{ role: "admin" }]);
  });

  it("email is stored lowercase and unique", async () => {
    const email = `dup-${Date.now()}@example.test`;
    await asTenant(a, null, null, (c) => c.query("SELECT register_user($1, 'h', NULL)", [email]));
    await expect(asTenant(a, null, null, (c) => c.query("SELECT register_user($1, 'h', NULL)", [email.toUpperCase()])))
      .rejects.toThrow(/duplicate key/);
  });
});

describe("integrity constraints", () => {
  it("duplicate idempotency key within a source is rejected by the database", async () => {
    await expect(o.query(
      `INSERT INTO events (tenant_id, source_id, idempotency_key, event_type, payload, payload_sha256, source_timestamp)
       VALUES ($1, $2, 'k1', 't', '{}', decode(repeat('cd', 32), 'hex'), now())`, [A.tenantId, A.sourceId],
    )).rejects.toThrow(/events_idempotency_unique/);
  });

  it("ON CONFLICT DO NOTHING reports the duplicate instead of inserting", async () => {
    const r = await asTenant(a, A.tenantId, null, (c) => c.query(
      `INSERT INTO events (tenant_id, source_id, idempotency_key, event_type, payload, payload_sha256, source_timestamp)
       VALUES ($1, $2, 'k1', 't', '{}', decode(repeat('ab', 32), 'hex'), now())
       ON CONFLICT (source_id, idempotency_key) DO NOTHING RETURNING id`, [A.tenantId, A.sourceId]));
    expect(r.rowCount).toBe(0);
  });

  it("an event cannot reference another tenant's source (composite FK)", async () => {
    await expect(o.query(
      `INSERT INTO events (tenant_id, source_id, idempotency_key, event_type, payload, payload_sha256, source_timestamp)
       VALUES ($1, $2, 'x', 't', '{}', decode(repeat('ab', 32), 'hex'), now())`, [A.tenantId, B.sourceId],
    )).rejects.toThrow(/events_source_fk/);
  });

  it("the same (event, generation) can be scheduled in the outbox only once", async () => {
    const ins = () => o.query("INSERT INTO outbox_events (tenant_id, aggregate_id, generation) VALUES ($1, $2, 1)", [A.tenantId, A.eventId]);
    await ins();
    await expect(ins()).rejects.toThrow(/outbox_unique_schedule/);
  });

  it("only one active secret per source", async () => {
    const ins = (v: number) => o.query(
      "INSERT INTO source_secrets (tenant_id, source_id, version, ciphertext, nonce, key_id) VALUES ($1,$2,$3,'\\x00', decode('000000000000000000000000','hex'),'v1')",
      [A.tenantId, A.sourceId, v]);
    await ins(1);
    await expect(ins(2)).rejects.toThrow(/source_secrets_one_active/);
  });

  it("a tenant cannot lose its last admin", async () => {
    await expect(o.query("UPDATE tenant_memberships SET role = 'viewer' WHERE tenant_id = $1", [A.tenantId])).rejects.toThrow(/at least one admin/);
    await expect(o.query("DELETE FROM tenant_memberships WHERE tenant_id = $1", [A.tenantId])).rejects.toThrow(/at least one admin/);
  });
});

describe("event state machine trigger", () => {
  it("rejects an invalid transition (received -> delivered)", async () => {
    await expect(o.query("UPDATE events SET status = 'delivered' WHERE id = $1", [A.eventId])).rejects.toThrow(/invalid event status transition/);
  });

  it("accepts the full legal path including replay", async () => {
    for (const s of ["queued", "processing", "retrying", "processing", "delivered", "queued"]) {
      await o.query("UPDATE events SET status = $2 WHERE id = $1", [B.eventId, s]);
    }
  });

  it("identity columns are immutable", async () => {
    await expect(o.query("UPDATE events SET idempotency_key = 'changed' WHERE id = $1", [A.eventId])).rejects.toThrow(/immutable/);
  });

  it("DB graph matches packages/domain for every status pair", async () => {
    // Drive every ordered pair through the trigger on a scratch event and compare with the domain function.
    const sfx = Math.random().toString(36).slice(2);
    for (const from of EVENT_STATUSES) {
      for (const to of EVENT_STATUSES) {
        if (from === to) continue;
        const e = await o.query<{ id: string }>(
          `INSERT INTO events (tenant_id, source_id, idempotency_key, event_type, payload, payload_sha256, source_timestamp, status)
           VALUES ($1,$2,$3,'t','{}',decode(repeat('ab',32),'hex'),now(),$4) RETURNING id`,
          [A.tenantId, A.sourceId, `pair-${sfx}-${from}-${to}`, from]);
        let allowed = true;
        try { await o.query("UPDATE events SET status = $2 WHERE id = $1", [e.rows[0]!.id, to]); } catch { allowed = false; }
        expect(allowed, `${from} -> ${to}`).toBe(canTransition(from, to));
      }
    }
  });
});

describe("audit log is append-only", () => {
  it("allows insert via the app role, forbids update/delete even for the owner", async () => {
    await asTenant(a, A.tenantId, A.userId, (c) => c.query(
      "INSERT INTO audit_logs (tenant_id, actor_type, actor_id, action) VALUES ($1, 'user', $2, 'test.action')", [A.tenantId, A.userId]));
    await expect(o.query("UPDATE audit_logs SET action = 'tampered' WHERE tenant_id = $1", [A.tenantId])).rejects.toThrow(/append-only/);
    await expect(o.query("DELETE FROM audit_logs WHERE tenant_id = $1", [A.tenantId])).rejects.toThrow(/append-only/);
    await expect(o.query("TRUNCATE audit_logs")).rejects.toThrow(/append-only/);
  });
});

describe("least-privilege grants", () => {
  it("API role cannot write delivery attempts or delete events", async () => {
    await expect(asTenant(a, A.tenantId, null, (c) => c.query("DELETE FROM events"))).rejects.toThrow(/permission denied/);
    await expect(asTenant(a, A.tenantId, null, (c) => c.query(
      "INSERT INTO delivery_attempts (tenant_id, event_id, delivery_generation, attempt_no, started_at) VALUES ($1,$2,1,1,now())", [A.tenantId, A.eventId],
    ))).rejects.toThrow(/permission denied/);
  });

  it("API role cannot register users directly", async () => {
    await expect(asTenant(a, null, null, (c) => c.query("INSERT INTO users (email, password_hash) VALUES ('x@x.test','h')"))).rejects.toThrow(/permission denied/);
  });

  it("worker sees events across tenants, but can neither delete them nor touch memberships", async () => {
    const r = await w.query("SELECT DISTINCT tenant_id FROM events WHERE tenant_id = ANY($1)", [[A.tenantId, B.tenantId]]);
    expect(r.rowCount).toBe(2);
    await expect(w.query("DELETE FROM events")).rejects.toThrow(/permission denied/);
    await expect(w.query("SELECT 1 FROM tenant_memberships")).rejects.toThrow(/permission denied/);
  });

  it("worker can record an attempt and it is visible to the owning tenant only", async () => {
    await w.query("INSERT INTO delivery_attempts (tenant_id, event_id, delivery_generation, attempt_no, started_at, outcome) VALUES ($1,$2,1,1,now(),'success')", [A.tenantId, A.eventId]);
    const mine = await asTenant(a, A.tenantId, null, (c) => c.query("SELECT 1 FROM delivery_attempts WHERE event_id = $1", [A.eventId]));
    const theirs = await asTenant(a, B.tenantId, null, (c) => c.query("SELECT 1 FROM delivery_attempts WHERE event_id = $1", [A.eventId]));
    expect([mine.rowCount, theirs.rowCount]).toEqual([1, 0]);
    await expect(w.query("INSERT INTO delivery_attempts (tenant_id, event_id, delivery_generation, attempt_no, started_at) VALUES ($1,$2,1,1,now())", [A.tenantId, A.eventId]))
      .rejects.toThrow(/delivery_attempts_unique/);
  });
});
