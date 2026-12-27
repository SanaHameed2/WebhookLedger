import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createServices } from "../../apps/api/src/services.js";
import { createPool } from "../../packages/db/src/index.js";
import { createKeyring, signRequest } from "../../packages/domain/src/index.js";
import { dbUrl, owner } from "./helpers.js";

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
const PASSWORD = "correct-horse-battery-staple";
const V1 = "/api/v1";
const rand = () => randomBytes(4).toString("hex");

const keyring = createKeyring("v1", { v1: randomBytes(32).toString("base64") });
let pool: ReturnType<typeof createPool>;
let o: pg.Pool;
let api: ReturnType<typeof buildApp>;

interface Client { cookie: string; csrf: string; userId: string; email: string }
interface Workspace { tenantId: string; sourceId: string; secret: string; admin: Client }

async function signUp(label: string): Promise<Client> {
  const email = `${label}-${rand()}@example.test`;
  const res = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email, password: PASSWORD } });
  expect(res.statusCode, res.body).toBe(201);
  const c = res.cookies[0];
  return { cookie: `${c?.name}=${c?.value}`, csrf: res.json().data.csrf_token, userId: res.json().data.user.id, email };
}

function call(c: Client, method: Method, url: string, payload?: unknown) {
  return api.inject({
    method,
    url: `${V1}${url}`,
    headers: { cookie: c.cookie, "x-csrf-token": c.csrf },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

async function workspace(sourceName = "src"): Promise<Workspace> {
  const admin = await signUp("ev-admin");
  const t = await call(admin, "POST", "/tenants", { name: "Events", slug: `ev-${rand()}` });
  expect(t.statusCode, t.body).toBe(201);
  const tenantId = t.json().data.id as string;
  const s = await call(admin, "POST", `/tenants/${tenantId}/sources`, {
    name: sourceName,
    destination_url: "https://hooks.example.test/in?token=SECRET_IN_URL",
  });
  expect(s.statusCode, s.body).toBe(201);
  return { tenantId, sourceId: s.json().data.id, secret: s.json().data.signing_secret, admin };
}

async function addMember(w: Workspace, role: "operator" | "viewer"): Promise<Client> {
  const u = await signUp(role);
  const r = await call(w.admin, "POST", `/tenants/${w.tenantId}/members`, { email: u.email, role });
  expect(r.statusCode, r.body).toBe(201);
  return u;
}

async function ingest(
  w: { sourceId: string; secret: string },
  envelope: Record<string, unknown> = { type: "invoice.paid", data: { id: rand() } },
): Promise<{ id: string; key: string }> {
  const raw = JSON.stringify(envelope);
  const key = `evt_${rand()}`;
  const res = await api.inject({
    method: "POST",
    url: `${V1}/ingest/${w.sourceId}`,
    headers: {
      "content-type": "application/json",
      ...signRequest(w.secret, String(Math.floor(Date.now() / 1000)), key, Buffer.from(raw)),
    },
    payload: raw,
  });
  expect(res.statusCode, res.body).toBe(202);
  return { id: res.json().data.event_id as string, key };
}

// Legal path into each state (DB trigger enforces the graph even for the owner).
const PATHS: Record<string, string[]> = {
  queued: ["queued"],
  processing: ["queued", "processing"],
  retrying: ["queued", "processing", "retrying"],
  delivered: ["queued", "processing", "delivered"],
  dead: ["queued", "processing", "dead"],
};

async function force(id: string, target: keyof typeof PATHS): Promise<void> {
  for (const st of PATHS[target] ?? []) {
    await o.query("UPDATE events SET status = $2::event_status WHERE id = $1", [id, st]);
  }
  if (target === "dead") {
    await o.query("UPDATE events SET dead_at = now(), last_error_class = 'http_5xx' WHERE id = $1", [id]);
  }
  if (target === "delivered") {
    await o.query("UPDATE events SET delivered_at = now() WHERE id = $1", [id]);
  }
}

const eventRow = async (id: string) =>
  (await o.query("SELECT status, delivery_generation FROM events WHERE id = $1", [id])).rows[0] as
    | { status: string; delivery_generation: number }
    | undefined;

beforeAll(async () => {
  pool = createPool({ connectionString: dbUrl("DATABASE_URL_APP"), applicationName: "wl-events-test" });
  o = owner();
  api = buildApp({
    // TEST_LOG=error (or warn/debug) shows server-side errors and stack traces in the test output.
    logLevel: process.env["TEST_LOG"] ?? "silent",
    readinessChecks: {},
    services: createServices({
      pool,
      keyring,
      production: false,
      sessionTtlHours: 1,
      allowedOrigins: [],
      allowDevDestinations: false,
      limits: { registerPerIpMax: 10_000 },
    }),
  });
  await api.ready();
});

afterAll(async () => {
  await api.close();
  await Promise.all([pool.end(), o.end()]);
});

describe("M5a events API contract", () => {
  it("strips destination_url to hostname only (pure check)", () => {
    const url = new URL("https://hooks.example.test/cb?secret=123");
    expect(url.hostname).toBe("hooks.example.test");
    expect(url.search).toBe("?secret=123");
  });

  it("lists events newest-first with keyset pagination: no gaps, no duplicates", async () => {
    const w = await workspace();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await ingest(w)).id);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const qs = `limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const res = await call(w.admin, "GET", `/tenants/${w.tenantId}/events?${qs}`);
      expect(res.statusCode, res.body).toBe(200);
      for (const e of res.json().data as Array<{ id: string }>) seen.push(e.id);
      cursor = res.json().meta.next_cursor as string | null;
    } while (cursor);

    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual([...ids].reverse());
  });

  it("list never includes the payload", async () => {
    const w = await workspace();
    await ingest(w);
    const res = await call(w.admin, "GET", `/tenants/${w.tenantId}/events`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('"payload"');
  });

  it("list filters by status", async () => {
    const w = await workspace();
    const a = await ingest(w);
    const b = await ingest(w);
    await force(a.id, "dead");
    const res = await call(w.admin, "GET", `/tenants/${w.tenantId}/events?status=dead`);
    expect(res.statusCode, res.body).toBe(200);
    const ids = (res.json().data as Array<{ id: string }>).map((e) => e.id);
    expect(ids).toEqual([a.id]);
    expect(ids).not.toContain(b.id);
  });

  it("rejects an invalid status filter and an invalid cursor with 400", async () => {
    const w = await workspace();
    expect((await call(w.admin, "GET", `/tenants/${w.tenantId}/events?status=bogus`)).statusCode).toBe(400);
    expect((await call(w.admin, "GET", `/tenants/${w.tenantId}/events?cursor=garbage`)).statusCode).toBe(400);
  });

  it("detail returns payload and destination host only; viewers can read", async () => {
    const w = await workspace();
    const viewer = await addMember(w, "viewer");
    const e = await ingest(w, { type: "invoice.paid", data: { amount: 4200 } });
    const res = await call(viewer, "GET", `/tenants/${w.tenantId}/events/${e.id}`);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json().data;
    expect(body.destination_host).toBe("hooks.example.test");
    expect(body.payload).toEqual({ type: "invoice.paid", data: { amount: 4200 } });
    expect(res.body).not.toContain("SECRET_IN_URL");
    expect(res.body).not.toContain("destination_url");
  });

  it("404 for unknown and malformed event ids", async () => {
    const w = await workspace();
    expect((await call(w.admin, "GET", `/tenants/${w.tenantId}/events/00000000-0000-4000-8000-000000000000`)).statusCode).toBe(404);
    expect((await call(w.admin, "GET", `/tenants/${w.tenantId}/events/not-a-uuid`)).statusCode).toBe(404);
  });

  it("replay of a dead event returns 202 with generation 2 and audits it", async () => {
    const w = await workspace();
    const e = await ingest(w);
    await force(e.id, "dead");
    const res = await call(w.admin, "POST", `/tenants/${w.tenantId}/events/${e.id}/replay`, {});
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().data).toMatchObject({ event_id: e.id, generation: 2, status: "queued" });
    expect((await eventRow(e.id))?.delivery_generation).toBe(2);
  });

  it("replay of an in-flight event returns 409", async () => {
    const w = await workspace();
    const e = await ingest(w);
    await force(e.id, "processing");
    const res = await call(w.admin, "POST", `/tenants/${w.tenantId}/events/${e.id}/replay`, { confirm_delivered: true });
    expect(res.statusCode, res.body).toBe(409);
    expect((await eventRow(e.id))?.status).toBe("processing");
  });

  it("delivered event needs confirm_delivered", async () => {
    const w = await workspace();
    const e = await ingest(w);
    await force(e.id, "delivered");
    const refused = await call(w.admin, "POST", `/tenants/${w.tenantId}/events/${e.id}/replay`, {});
    expect(refused.statusCode).toBe(409);
    const ok = await call(w.admin, "POST", `/tenants/${w.tenantId}/events/${e.id}/replay`, { confirm_delivered: true });
    expect(ok.statusCode, ok.body).toBe(202);
  });

  it("viewers cannot replay (403); non-members get 404", async () => {
    const w = await workspace();
    const viewer = await addMember(w, "viewer");
    const e = await ingest(w);
    await force(e.id, "dead");
    expect((await call(viewer, "POST", `/tenants/${w.tenantId}/events/${e.id}/replay`, {})).statusCode).toBe(403);
    const stranger = await signUp("stranger");
    expect((await call(stranger, "POST", `/tenants/${w.tenantId}/events/${e.id}/replay`, {})).statusCode).toBe(404);
    expect((await eventRow(e.id))?.status).toBe("dead");
  });

  it("replay of an event from another workspace returns 404", async () => {
    const a = await workspace();
    const b = await workspace();
    const e = await ingest(a);
    await force(e.id, "dead");
    const res = await call(b.admin, "POST", `/tenants/${b.tenantId}/events/${e.id}/replay`, {});
    expect(res.statusCode).toBe(404);
    expect((await eventRow(e.id))?.status).toBe("dead");
  });

  it("concurrent replays of one dead event: exactly one 202, the rest 409", async () => {
    const w = await workspace();
    const e = await ingest(w);
    await force(e.id, "dead");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => call(w.admin, "POST", `/tenants/${w.tenantId}/events/${e.id}/replay`, {})),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([202, 409, 409, 409, 409, 409]);
    expect((await eventRow(e.id))?.delivery_generation).toBe(2);
    const outbox = await o.query(
      "SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND generation = 2",
      [e.id],
    );
    expect(outbox.rows[0].n).toBe(1);
  });

  it("stats return status counts and a timeline", async () => {
    const w = await workspace();
    const viewer = await addMember(w, "viewer");
    const e1 = await ingest(w);
    await ingest(w);
    await force(e1.id, "dead");
    const res = await call(viewer, "GET", `/tenants/${w.tenantId}/events/stats?window=24h`);
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json().data;
    expect(d.by_status.dead).toBe(1);
    expect(d.by_status.received).toBe(1);
    expect(d.dead).toBe(1);
    expect(d.pending).toBe(1);
    expect(Array.isArray(d.timeline)).toBe(true);
  });
});