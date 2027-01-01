import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createServices } from "../../apps/api/src/services.js";
import { createPool } from "../../packages/db/src/index.js";
import { createKeyring } from "../../packages/domain/src/index.js";
import { app as roleAppPool, asTenant, dbUrl } from "./helpers.js";

type HTTPMethods = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

const PASSWORD = "correct-horse-battery-staple";
const rand = () => randomBytes(4).toString("hex");
const V1 = "/api/v1";

const keyring = createKeyring("v1", { v1: randomBytes(32).toString("base64") });
let pool: ReturnType<typeof createPool>;
let raw: pg.Pool;
let api: ReturnType<typeof buildApp>;

interface Client { cookie: string; csrf: string; userId: string; email: string }

async function signUp(label: string): Promise<Client> {
  const email = `${label}-${rand()}@example.test`;
  const res = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email, password: PASSWORD, display_name: label } });
  expect(res.statusCode, res.body).toBe(201);
  const c = res.cookies[0];
  return { cookie: `${c?.name}=${c?.value}`, csrf: res.json().data.csrf_token, userId: res.json().data.user.id, email };
}

function call(c: Client, method: HTTPMethods, url: string, payload?: unknown) {
  const headers: Record<string, string> = { cookie: c.cookie, "x-csrf-token": c.csrf };
  return api.inject({ method, url: `${V1}${url}`, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
}

async function newWorkspace(c: Client): Promise<string> {
  const res = await call(c, "POST", "/tenants", { name: "Acme", slug: `acme-${rand()}` });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data.id;
}

async function createKey(admin: Client, tenantId: string, role: string): Promise<{ id: string; key: string }> {
  const res = await call(admin, "POST", `/tenants/${tenantId}/api-keys`, { name: `k-${rand()}`, role });
  expect(res.statusCode, res.body).toBe(201);
  return { id: res.json().data.id, key: res.json().data.api_key };
}

/** Bearer request: no cookie, no CSRF header. */
function bearer(key: string, method: HTTPMethods, url: string, payload?: unknown) {
  return api.inject({
    method,
    url: `${V1}${url}`,
    headers: { authorization: `Bearer ${key}` },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

beforeAll(async () => {
  pool = createPool({ connectionString: dbUrl("DATABASE_URL_APP"), applicationName: "wl-api-test" });
  raw = roleAppPool();
  const services = createServices({
    pool, keyring, production: false, sessionTtlHours: 1, allowedOrigins: [], allowDevDestinations: false,
    limits: { registerPerIpMax: 10_000 },
  });
  api = buildApp({ logLevel: "silent", readinessChecks: {}, services });
  await api.ready();
});
afterAll(async () => { await api.close(); await Promise.all([pool.end(), raw.end()]); });

describe("API key bearer authentication", () => {
  it("a viewer key reads its own workspace's events without any cookie", async () => {
    const admin = await signUp("bearer-admin");
    const tid = await newWorkspace(admin);
    const k = await createKey(admin, tid, "viewer");

    const res = await bearer(k.key, "GET", `/tenants/${tid}/events`);
    expect(res.statusCode, res.body).toBe(200);
    expect(Array.isArray(res.json().data)).toBe(true);
  });

  it("a key cannot read another workspace (404), even with a valid key", async () => {
    const admin = await signUp("bearer-other");
    const mine = await newWorkspace(admin);
    const theirs = await newWorkspace(admin);
    const k = await createKey(admin, mine, "admin");

    const res = await bearer(k.key, "GET", `/tenants/${theirs}/events`);
    expect(res.statusCode).toBe(404);
  });

  it("a revoked key is refused (401)", async () => {
    const admin = await signUp("bearer-revoke");
    const tid = await newWorkspace(admin);
    const k = await createKey(admin, tid, "admin");
    expect((await bearer(k.key, "GET", `/tenants/${tid}/events`)).statusCode).toBe(200);

    const del = await call(admin, "DELETE", `/tenants/${tid}/api-keys/${k.id}`);
    expect(del.statusCode).toBe(204);
    expect((await bearer(k.key, "GET", `/tenants/${tid}/events`)).statusCode).toBe(401);
  });

  it("a made-up or tampered key is refused (401)", async () => {
    const admin = await signUp("bearer-fake");
    const tid = await newWorkspace(admin);
    const k = await createKey(admin, tid, "admin");
    const tampered = k.key.slice(0, -2) + (k.key.endsWith("aa") ? "bb" : "aa");

    expect((await bearer("wlk_aaaaaaaaaaaa_" + "x".repeat(43), "GET", `/tenants/${tid}/events`)).statusCode).toBe(401);
    expect((await bearer(tampered, "GET", `/tenants/${tid}/events`)).statusCode).toBe(401);
  });

  it("a viewer key cannot replay (403), and a key cannot act as a user (no admin actions)", async () => {
    const admin = await signUp("bearer-roles");
    const tid = await newWorkspace(admin);
    const viewer = await createKey(admin, tid, "viewer");

    const replay = await bearer(viewer.key, "POST", `/tenants/${tid}/events/${randomUUID()}/replay`, {});
    expect(replay.statusCode).toBe(403);

    const adminKey = await createKey(admin, tid, "admin");
    const makeKey = await bearer(adminKey.key, "POST", `/tenants/${tid}/api-keys`, { name: "x", role: "viewer" });
    expect([401, 403]).toContain(makeKey.statusCode);
    expect(makeKey.statusCode).not.toBe(201);
  });

  it("a bearer request stamps last_used_at", async () => {
    const admin = await signUp("bearer-touch");
    const tid = await newWorkspace(admin);
    const k = await createKey(admin, tid, "viewer");
    const read = () =>
      asTenant(raw, tid, null, async (c) => {
        const r = await c.query<{ last_used_at: string | null }>("SELECT last_used_at FROM api_keys WHERE id = $1", [k.id]);
        return r.rows[0]?.last_used_at ?? null;
      });

    expect(await read()).toBeNull();
    expect((await bearer(k.key, "GET", `/tenants/${tid}/events`)).statusCode).toBe(200);
    expect(await read()).not.toBeNull();
  });
});
