import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { sha256Of } from "../../apps/api/src/security/api-keys.js";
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

async function addMember(admin: Client, tenantId: string, user: Client, role: string) {
  const res = await call(admin, "POST", `/tenants/${tenantId}/members`, { email: user.email, role });
  expect(res.statusCode, res.body).toBe(201);
}

async function createKey(admin: Client, tenantId: string, name = "ci-bot", role = "operator") {
  const res = await call(admin, "POST", `/tenants/${tenantId}/api-keys`, { name, role });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data as { id: string; api_key: string; prefix: string; role: string };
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

describe("API keys (admin only)", () => {
  it("an admin creates a key once; the list never shows the secret or its hash", async () => {
    const admin = await signUp("admin");
    const tid = await newWorkspace(admin);
    const created = await createKey(admin, tid);

    expect(created.api_key.startsWith(`wlk_${created.prefix}_`)).toBe(true);

    const list = await call(admin, "GET", `/tenants/${tid}/api-keys`);
    expect(list.statusCode).toBe(200);
    const rows = list.json().data as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.id === created.id);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("api_key");
    expect(row).not.toHaveProperty("key_hash");
    expect(JSON.stringify(list.json())).not.toContain(created.api_key);
  });

  it("stores only the SHA-256 of the key in the database", async () => {
    const admin = await signUp("hash");
    const tid = await newWorkspace(admin);
    const created = await createKey(admin, tid);

    const stored = await asTenant(raw, tid, admin.userId, async (c) => {
      const r = await c.query<{ key_hash: Buffer }>("SELECT key_hash FROM api_keys WHERE id = $1", [created.id]);
      return r.rows[0]?.key_hash;
    });
    expect(stored?.equals(sha256Of(created.api_key))).toBe(true);
  });

  it("a viewer or operator cannot create or list keys (403)", async () => {
    const admin = await signUp("admin2");
    const tid = await newWorkspace(admin);
    const viewer = await signUp("viewer");
    await addMember(admin, tid, viewer, "viewer");
    const operator = await signUp("operator");
    await addMember(admin, tid, operator, "operator");

    for (const u of [viewer, operator]) {
      const create = await call(u, "POST", `/tenants/${tid}/api-keys`, { name: "x", role: "viewer" });
      expect(create.statusCode, create.body).toBe(403);
      const list = await call(u, "GET", `/tenants/${tid}/api-keys`);
      expect(list.statusCode, list.body).toBe(403);
    }
  });

  it("a non-member cannot see or revoke another workspace's key (404)", async () => {
    const admin = await signUp("owner");
    const tid = await newWorkspace(admin);
    const created = await createKey(admin, tid);

    const stranger = await signUp("stranger");
    const list = await call(stranger, "GET", `/tenants/${tid}/api-keys`);
    expect(list.statusCode).toBe(404);
    const revoke = await call(stranger, "DELETE", `/tenants/${tid}/api-keys/${created.id}`);
    expect(revoke.statusCode).toBe(404);
  });

  it("revoking a key sets revoked_at; a second revoke is 404", async () => {
    const admin = await signUp("revoke");
    const tid = await newWorkspace(admin);
    const created = await createKey(admin, tid);

    const first = await call(admin, "DELETE", `/tenants/${tid}/api-keys/${created.id}`);
    expect(first.statusCode).toBe(204);

    const list = await call(admin, "GET", `/tenants/${tid}/api-keys`);
    const row = (list.json().data as Array<{ id: string; revoked_at: string | null }>).find((r) => r.id === created.id);
    expect(row?.revoked_at).not.toBeNull();

    const second = await call(admin, "DELETE", `/tenants/${tid}/api-keys/${created.id}`);
    expect(second.statusCode).toBe(404);
  });

  it("rejects an unknown role", async () => {
    const admin = await signUp("badrole");
    const tid = await newWorkspace(admin);
    const res = await call(admin, "POST", `/tenants/${tid}/api-keys`, { name: "x", role: "superuser" });
    expect(res.statusCode).toBe(400);
  });
});
