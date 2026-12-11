import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createServices } from "../../apps/api/src/services.js";
import { createPool } from "../../packages/db/src/index.js";
import { createKeyring, signRequest } from "../../packages/domain/src/index.js";
import { owner } from "./helpers.js";

const PASSWORD = "correct-horse-battery-staple";
const V1 = "/api/v1";
const rand = () => randomBytes(4).toString("hex");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const keyring = createKeyring("v1", { v1: randomBytes(32).toString("base64") });
let pool: ReturnType<typeof createPool>;
let o: pg.Pool;
let api: ReturnType<typeof buildApp>;
let lowCapApi: ReturnType<typeof buildApp>;

interface Admin { cookie: string; csrf: string }
interface Source { tenantId: string; sourceId: string; secret: string; admin: Admin }

const baseServices = (extra: Parameters<typeof createServices>[0]["ingest"] = {}) =>
  createServices({
    pool, keyring, production: false, sessionTtlHours: 1, allowedOrigins: [], allowDevDestinations: false,
    limits: { registerPerIpMax: 10_000 }, ingest: extra,
  });

async function newSource(overrides: Record<string, unknown> = {}, appUnderTest = api): Promise<Source> {
  const reg = await appUnderTest.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email: `ing-${rand()}@example.test`, password: PASSWORD } });
  const c = reg.cookies[0];
  const admin: Admin = { cookie: `${c?.name}=${c?.value}`, csrf: reg.json().data.csrf_token };
  const headers = { cookie: admin.cookie, "x-csrf-token": admin.csrf };
  const t = await appUnderTest.inject({ method: "POST", url: `${V1}/tenants`, headers, payload: { name: "Ingest", slug: `ing-${rand()}` } });
  const tenantId = t.json().data.id as string;
  const s = await appUnderTest.inject({
    method: "POST", url: `${V1}/tenants/${tenantId}/sources`, headers,
    payload: { name: "src", destination_url: "https://hooks.example.com/in", ...overrides },
  });
  expect(s.statusCode, s.body).toBe(201);
  return { tenantId, sourceId: s.json().data.id, secret: s.json().data.signing_secret, admin };
}

const now = () => Math.floor(Date.now() / 1000);
const event = (extra: Record<string, unknown> = {}) => ({ type: "invoice.paid", data: { id: rand(), amount: 4200 }, ...extra });

interface SendOpts { secret: string; key?: string; ts?: number; sourceId: string; contentType?: string; appUnderTest?: typeof api; tamper?: (raw: string) => string }
function send(body: string | object, o2: SendOpts) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const key = o2.key ?? `k-${rand()}`;
  const headers = { "content-type": o2.contentType ?? "application/json", ...signRequest(o2.secret, String(o2.ts ?? now()), key, Buffer.from(raw)) };
  return (o2.appUnderTest ?? api).inject({
    method: "POST", url: `${V1}/ingest/${o2.sourceId}`, headers, payload: o2.tamper ? o2.tamper(raw) : raw,
  });
}

const count = async (sql: string, params: unknown[]) => Number((await o.query<{ n: string }>(sql, params)).rows[0]?.n);
const eventsOf = (sourceId: string, key?: string) =>
  key === undefined
    ? count("SELECT count(*) AS n FROM events WHERE source_id = $1", [sourceId])
    : count("SELECT count(*) AS n FROM events WHERE source_id = $1 AND idempotency_key = $2", [sourceId, key]);

beforeAll(async () => {
  pool = createPool({ connectionString: process.env["DATABASE_URL_APP"] ?? "", applicationName: "wl-ingest-test" });
  o = owner();
  api = buildApp({ logLevel: "silent", readinessChecks: {}, services: baseServices() });
  lowCapApi = buildApp({ logLevel: "silent", readinessChecks: {}, services: baseServices({ maxPendingPerTenant: 3 }) });
  await Promise.all([api.ready(), lowCapApi.ready()]);
});
afterAll(async () => {
  await Promise.all([api.close(), lowCapApi.close()]);
  await Promise.all([pool.end(), o.end()]);
});

describe("accepting events", () => {
  it("persists the event and its outbox row together and acknowledges with 202", async () => {
    const src = await newSource();
    const body = event({ sequence: 7 });
    const key = `evt_${rand()}`;
    const ts = now();
    const res = await send(body, { ...src, key, ts });
    expect(res.statusCode, res.body).toBe(202);
    const { event_id, duplicate, status } = res.json().data;
    expect([duplicate, status]).toEqual([false, "received"]);

    const row = (await o.query("SELECT tenant_id, source_id, idempotency_key, event_type, payload, source_sequence, extract(epoch FROM source_timestamp)::int AS ts, encode(payload_sha256,'hex') AS h FROM events WHERE id = $1", [event_id])).rows[0];
    expect(row).toMatchObject({ tenant_id: src.tenantId, source_id: src.sourceId, idempotency_key: key, event_type: "invoice.paid", source_sequence: "7", ts });
    expect(row.payload).toEqual(body);
    expect(row.h).toBe(sha256(JSON.stringify(body)));

    const outbox = await o.query("SELECT tenant_id, generation, published_at, payload FROM outbox_events WHERE aggregate_id = $1", [event_id]);
    expect(outbox.rows).toEqual([{ tenant_id: src.tenantId, generation: 1, published_at: null, payload: { event_type: "invoice.paid" } }]);
  });

  it("treats a retry of the same request as a duplicate: 200, same event id, nothing new stored", async () => {
    const src = await newSource();
    const body = event();
    const key = `evt_${rand()}`;
    const first = await send(body, { ...src, key });
    const second = await send(body, { ...src, key });
    expect([first.statusCode, second.statusCode]).toEqual([202, 200]);
    expect(second.json().data).toMatchObject({ duplicate: true, event_id: first.json().data.event_id });
    expect(await eventsOf(src.sourceId, key)).toBe(1);
    expect(await count("SELECT count(*) AS n FROM outbox_events WHERE aggregate_id = $1", [first.json().data.event_id])).toBe(1);
  });

  it("rejects a reused Idempotency-Key with a different payload (409) and keeps the original", async () => {
    const src = await newSource();
    const key = `evt_${rand()}`;
    const original = event();
    const first = await send(original, { ...src, key });
    const clash = await send(event(), { ...src, key });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe("idempotency_conflict");
    const stored = await o.query("SELECT payload FROM events WHERE id = $1", [first.json().data.event_id]);
    expect(stored.rows[0].payload).toEqual(original);
  });

  it("exactly one of many concurrent identical requests creates the event", async () => {
    const src = await newSource();
    const body = JSON.stringify(event());
    const key = `evt_${rand()}`;
    const results = await Promise.all(Array.from({ length: 10 }, () => send(body, { ...src, key })));
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 202]);
    expect(new Set(results.map((r) => r.json().data.event_id)).size).toBe(1);
    expect(await eventsOf(src.sourceId, key)).toBe(1);
    expect(await count("SELECT count(*) AS n FROM outbox_events WHERE tenant_id = $1", [src.tenantId])).toBe(1);
  });

  it("same key in two different sources is two different events (keys are scoped per source)", async () => {
    const a = await newSource();
    const b = await newSource();
    const key = `evt_${rand()}`;
    expect((await send(event(), { ...a, key })).statusCode).toBe(202);
    expect((await send(event(), { ...b, key })).statusCode).toBe(202);
  });

  it("rolls back the event when the outbox write fails: no event without a scheduled job", async () => {
    const src = await newSource();
    await o.query(`
      CREATE OR REPLACE FUNCTION test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.payload->>'event_type' = 'test.fail_outbox' THEN RAISE EXCEPTION 'injected outbox failure'; END IF; RETURN NEW; END $$`);
    await o.query("DROP TRIGGER IF EXISTS test_fail_outbox ON outbox_events");
    await o.query("CREATE TRIGGER test_fail_outbox BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION test_fail_outbox()");
    try {
      const key = `evt_${rand()}`;
      const res = await send({ type: "test.fail_outbox", data: {} }, { ...src, key });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain("injected");
      expect(await eventsOf(src.sourceId, key)).toBe(0); // the event insert was rolled back with it
      // and the sender can simply retry later with the same key
    } finally {
      await o.query("DROP TRIGGER IF EXISTS test_fail_outbox ON outbox_events");
      await o.query("DROP FUNCTION IF EXISTS test_fail_outbox()");
    }
  });
});

describe("authentication of the sender", () => {
  const generic = { code: "unauthenticated", message: "Invalid signature" };

  it("rejects wrong secret, tampered body and appended whitespace with one generic 401", async () => {
    const src = await newSource();
    const wrong = await send(event(), { ...src, secret: "whsec_not_the_secret" });
    const tampered = await send(event(), { ...src, tamper: (r) => r.replace("4200", "9999") });
    const whitespace = await send(event(), { ...src, tamper: (r) => r + " " });
    for (const r of [wrong, tampered, whitespace]) {
      expect(r.statusCode).toBe(401);
      expect(r.json().error).toMatchObject(generic);
    }
    expect(await eventsOf(src.sourceId)).toBe(0);
  });

  it("unknown or malformed source ids are indistinguishable from a bad signature", async () => {
    const src = await newSource();
    const bad = await send(event(), { ...src, secret: "whsec_nope" });
    const unknown = await send(event(), { ...src, sourceId: "00000000-0000-4000-8000-000000000000" });
    const malformed = await send(event(), { ...src, sourceId: "not-a-uuid" });
    for (const r of [unknown, malformed]) {
      expect(r.statusCode).toBe(401);
      expect(r.json().error.code).toBe(bad.json().error.code);
      expect(r.json().error.message).toBe(bad.json().error.message);
    }
  });

  it("enforces the timestamp window (replay protection) in both directions", async () => {
    const src = await newSource();
    expect((await send(event(), { ...src, ts: now() - 301 })).statusCode).toBe(401);
    expect((await send(event(), { ...src, ts: now() + 301 })).statusCode).toBe(401);
    expect((await send(event(), { ...src, ts: now() - 250 })).statusCode).toBe(202);
  });

  it("a captured request replayed inside the window is a harmless duplicate; a changed key or body fails", async () => {
    const src = await newSource();
    const raw = JSON.stringify(event());
    const key = `evt_${rand()}`;
    const ts = now();
    const headers = { "content-type": "application/json", ...signRequest(src.secret, String(ts), key, Buffer.from(raw)) };
    const replay = () => api.inject({ method: "POST", url: `${V1}/ingest/${src.sourceId}`, headers, payload: raw });
    expect((await replay()).statusCode).toBe(202);
    expect((await replay()).statusCode).toBe(200);
    expect(await eventsOf(src.sourceId)).toBe(1);
    // attacker swaps the idempotency key to force a second event from the same signature
    const swapped = await api.inject({ method: "POST", url: `${V1}/ingest/${src.sourceId}`, headers: { ...headers, "idempotency-key": `evt_${rand()}` }, payload: raw });
    expect(swapped.statusCode).toBe(401);
    expect(await eventsOf(src.sourceId)).toBe(1);
  });

  it("validates header shape with explicit 400s (independent of any source)", async () => {
    const src = await newSource();
    const raw = JSON.stringify(event());
    const good = signRequest(src.secret, String(now()), "k1", Buffer.from(raw));
    const post = (headers: Record<string, string>) =>
      api.inject({ method: "POST", url: `${V1}/ingest/${src.sourceId}`, headers: { "content-type": "application/json", ...headers }, payload: raw });
    const omit = (name: string) => Object.fromEntries(Object.entries(good).filter(([k]) => k !== name));
    expect((await post(omit("idempotency-key"))).statusCode).toBe(400);
    expect((await post(omit("x-ledger-timestamp"))).statusCode).toBe(400);
    expect((await post(omit("x-ledger-signature"))).statusCode).toBe(400);
    expect((await post({ ...good, "x-ledger-timestamp": "yesterday" })).statusCode).toBe(400);
    expect((await post({ ...good, "idempotency-key": "has.dot" })).statusCode).toBe(400); // dots would make the signed encoding ambiguous
    expect((await post({ ...good, "idempotency-key": "x".repeat(256) })).statusCode).toBe(400);
  });

  it("supports secret rotation without downtime, and revocation really cuts the old secret off", async () => {
    const src = await newSource();
    const headers = { cookie: src.admin.cookie, "x-csrf-token": src.admin.csrf };
    const rot = await api.inject({ method: "POST", url: `${V1}/tenants/${src.tenantId}/sources/${src.sourceId}/secrets/rotate`, headers, payload: { overlap_hours: 24 } });
    const newSecret = rot.json().data.signing_secret as string;
    expect((await send(event(), { ...src, secret: src.secret })).statusCode).toBe(202); // old, during overlap
    expect((await send(event(), { ...src, secret: newSecret })).statusCode).toBe(202); // new
    await api.inject({ method: "POST", url: `${V1}/tenants/${src.tenantId}/sources/${src.sourceId}/secrets/1/revoke`, headers });
    expect((await send(event(), { ...src, secret: src.secret })).statusCode).toBe(401);
    expect((await send(event(), { ...src, secret: newSecret })).statusCode).toBe(202);
  });

  it("cannot ingest into a deleted source", async () => {
    const src = await newSource();
    const headers = { cookie: src.admin.cookie, "x-csrf-token": src.admin.csrf };
    await api.inject({ method: "DELETE", url: `${V1}/tenants/${src.tenantId}/sources/${src.sourceId}`, headers });
    expect((await send(event(), src)).statusCode).toBe(401);
  });

  it("an authentic request to a paused source is refused with 409, nothing stored", async () => {
    const src = await newSource();
    const headers = { cookie: src.admin.cookie, "x-csrf-token": src.admin.csrf };
    await api.inject({ method: "PATCH", url: `${V1}/tenants/${src.tenantId}/sources/${src.sourceId}`, headers, payload: { status: "paused" } });
    const res = await send(event(), src);
    expect(res.statusCode).toBe(409);
    expect(await eventsOf(src.sourceId)).toBe(0);
  });
});

describe("payload rules", () => {
  it("rejects invalid JSON, unknown fields, bad types, non-object data and over-deep nesting after authenticating", async () => {
    const src = await newSource();
    expect((await send("{not json", src)).statusCode).toBe(400);
    expect((await send({ type: "x", data: {}, admin: true }, src)).statusCode).toBe(400);
    expect((await send({ data: {} }, src)).statusCode).toBe(400);
    expect((await send({ type: "has space", data: {} }, src)).statusCode).toBe(400);
    expect((await send({ type: "x", data: [1, 2] }, src)).statusCode).toBe(400);
    expect((await send({ type: "x", data: {}, sequence: -1 }, src)).statusCode).toBe(400);
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = { a: deep };
    expect((await send({ type: "x", data: deep as object }, src)).statusCode).toBe(400);
    expect(await eventsOf(src.sourceId)).toBe(0);
  });

  it("enforces the per-source size limit (413) but only for authentic callers", async () => {
    const src = await newSource({ max_payload_bytes: 1024 });
    const big = { type: "x", data: { blob: "a".repeat(2000) } };
    expect((await send(big, src)).statusCode).toBe(413);
    expect((await send(big, { ...src, secret: "whsec_nope" })).statusCode).toBe(401); // no size oracle for strangers
    expect((await send({ type: "x", data: { blob: "a".repeat(100) } }, src)).statusCode).toBe(202);
  });

  it("only accepts application/json", async () => {
    const src = await newSource();
    const res = await send(event(), { ...src, contentType: "text/plain" });
    expect(res.statusCode).toBe(415);
  });
});

describe("rate limiting and backpressure", () => {
  it("rate limits authentic traffic per source with Retry-After; strangers cannot burn the quota", async () => {
    const src = await newSource({ rate_limit_per_min: 2 });
    for (let i = 0; i < 5; i++) await send(event(), { ...src, secret: "whsec_nope" }); // unauthenticated noise
    expect((await send(event(), src)).statusCode).toBe(202);
    expect((await send(event(), src)).statusCode).toBe(202);
    const limited = await send(event(), src);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(limited.json().error.code).toBe("rate_limited");
  });

  it("applies backpressure per tenant when too many outbox rows are unpublished (503 + Retry-After)", async () => {
    const src = await newSource({}, lowCapApi);
    for (let i = 0; i < 3; i++) expect((await send(event(), { ...src, appUnderTest: lowCapApi })).statusCode).toBe(202);
    const refused = await send(event(), { ...src, appUnderTest: lowCapApi });
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["retry-after"]).toBe("30");
    expect(await eventsOf(src.sourceId)).toBe(3); // nothing extra persisted
    // another tenant is unaffected
    const other = await newSource({}, lowCapApi);
    expect((await send(event(), { ...other, appUnderTest: lowCapApi })).statusCode).toBe(202);
  });
});
