import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createServices } from "../../apps/api/src/services.js";
import { createPool } from "../../packages/db/src/index.js";
import { createKeyring, open, secretAad } from "../../packages/domain/src/index.js";
import { app as roleAppPool, asTenant } from "./helpers.js";

type HTTPMethods = "DELETE" | "GET" | "HEAD" | "PATCH" | "POST" | "PUT" | "OPTIONS";

const PASSWORD = "correct-horse-battery-staple";
const rand = () => randomBytes(4).toString("hex");
const V1 = "/api/v1";

const keyring = createKeyring("v1", { v1: randomBytes(32).toString("base64") });
let pool: ReturnType<typeof createPool>;
let raw: pg.Pool; // direct wl_app pool for assertions that look below the HTTP layer
let api: ReturnType<typeof buildApp>;

interface Client { cookie: string; csrf: string; userId: string; email: string }

async function signUp(label: string): Promise<Client> {
  const email = `${label}-${rand()}@example.test`;
  const res = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email, password: PASSWORD, display_name: label } });
  expect(res.statusCode, res.body).toBe(201);
  const c = res.cookies[0];
  return { cookie: `${c?.name}=${c?.value}`, csrf: res.json().data.csrf_token, userId: res.json().data.user.id, email };
}

function call(c: Client, method: HTTPMethods, url: string, payload?: unknown, csrf?: string | null) {
  const headers: Record<string, string> = { cookie: c.cookie };
  if (csrf !== null) headers["x-csrf-token"] = csrf ?? c.csrf;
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

const SRC = { name: "Billing", destination_url: "https://hooks.example.com/webhook" };

beforeAll(async () => {
  pool = createPool({ connectionString: process.env["DATABASE_URL_APP"] ?? "", applicationName: "wl-api-test" });
  raw = roleAppPool();
  const services = createServices({
    pool, keyring, production: false, sessionTtlHours: 1, allowedOrigins: [], allowDevDestinations: false,
    limits: { registerPerIpMax: 10_000 },
  });
  api = buildApp({ logLevel: "silent", readinessChecks: {}, services });
  await api.ready();
});
afterAll(async () => { await api.close(); await Promise.all([pool.end(), raw.end()]); });

describe("authentication", () => {
  it("registers, sets an HttpOnly session cookie and returns a CSRF token but no secrets", async () => {
    const email = `reg-${rand()}@example.test`;
    const res = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email, password: PASSWORD } });
    expect(res.statusCode).toBe(201);
    expect(res.cookies[0]?.httpOnly).toBe(true);
    expect(res.cookies[0]?.sameSite).toBe("Lax");
    expect(res.json().data.csrf_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.body).not.toContain(PASSWORD);
    expect(res.body).not.toContain("password_hash");
  });

  it("rejects weak passwords and unknown fields without echoing input", async () => {
    const weak = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email: `w-${rand()}@example.test`, password: "Sh0rt-pw" } });
    expect(weak.statusCode).toBe(400);
    expect(weak.json().error.code).toBe("validation_error");
    expect(weak.body).not.toContain("Sh0rt-pw");
    const extra = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email: `x-${rand()}@example.test`, password: PASSWORD, is_admin: true } });
    expect(extra.statusCode).toBe(400);
  });

  it("rejects a duplicate email", async () => {
    const u = await signUp("dup");
    const res = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email: u.email.toUpperCase(), password: PASSWORD } });
    expect(res.statusCode).toBe(409);
  });

  it("login failure is identical for unknown email and wrong password", async () => {
    const u = await signUp("login");
    const wrong = await api.inject({ method: "POST", url: `${V1}/auth/login`, payload: { email: u.email, password: "wrong-password-123" } });
    const unknown = await api.inject({ method: "POST", url: `${V1}/auth/login`, payload: { email: `nobody-${rand()}@example.test`, password: "wrong-password-123" } });
    expect([wrong.statusCode, unknown.statusCode]).toEqual([401, 401]);
    expect(wrong.json().error.message).toBe(unknown.json().error.message);
    const ok = await api.inject({ method: "POST", url: `${V1}/auth/login`, payload: { email: u.email, password: PASSWORD } });
    expect(ok.statusCode).toBe(200);
  });

  it("throttles repeated failed logins for one account", async () => {
    const email = `throttle-${rand()}@example.test`;
    const attempt = () => api.inject({ method: "POST", url: `${V1}/auth/login`, payload: { email, password: "wrong-password-123" } });
    for (let i = 0; i < 10; i++) expect((await attempt()).statusCode).toBe(401);
    const blocked = await attempt();
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("requires a session, and a valid CSRF token for mutations", async () => {
    const u = await signUp("csrf");
    expect((await api.inject({ method: "GET", url: `${V1}/auth/me` })).statusCode).toBe(401);
    expect((await call(u, "GET", "/auth/me")).statusCode).toBe(200); // GET needs no CSRF
    const body = { name: "X", slug: `x-${rand()}` };
    expect((await call(u, "POST", "/tenants", body, null)).statusCode).toBe(403);
    expect((await call(u, "POST", "/tenants", body, "not-the-token")).statusCode).toBe(403);
    expect((await call(u, "POST", "/tenants", body)).statusCode).toBe(201);
  });

  it("logout revokes the session server-side", async () => {
    const u = await signUp("logout");
    expect((await call(u, "POST", "/auth/logout")).statusCode).toBe(204);
    expect((await call(u, "GET", "/auth/me")).statusCode).toBe(401); // old cookie is dead
  });

  it("rejects cookies that are made up", async () => {
    const res = await api.inject({ method: "GET", url: `${V1}/auth/me`, headers: { cookie: "wl_session=" + randomBytes(32).toString("base64url") } });
    expect(res.statusCode).toBe(401);
  });
});

describe("workspace isolation", () => {
  it("another user's workspace is invisible (404), across every route family", async () => {
    const a = await signUp("owner-a");
    const b = await signUp("owner-b");
    const tenantA = await newWorkspace(a);
    await newWorkspace(b);
    const src = await call(a, "POST", `/tenants/${tenantA}/sources`, SRC);
    const sourceA = src.json().data.id;

    for (const [method, url, payload] of [
      ["GET", `/tenants/${tenantA}`, undefined],
      ["GET", `/tenants/${tenantA}/members`, undefined],
      ["GET", `/tenants/${tenantA}/sources`, undefined],
      ["GET", `/tenants/${tenantA}/sources/${sourceA}`, undefined],
      ["POST", `/tenants/${tenantA}/sources`, { ...SRC, name: "evil" }],
      ["POST", `/tenants/${tenantA}/sources/${sourceA}/secrets/rotate`, {}],
      ["GET", `/tenants/${tenantA}/audit-logs`, undefined],
      ["POST", `/tenants/${tenantA}/members`, { email: b.email, role: "admin" }],
    ] as const) {
      const res = await call(b, method, url, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    const mine = await call(b, "GET", "/tenants");
    expect(mine.json().data.map((t: { id: string }) => t.id)).not.toContain(tenantA);
    // A's source is untouched.
    expect((await call(a, "GET", `/tenants/${tenantA}/sources/${sourceA}`)).statusCode).toBe(200);
  });

  it("a source id from another workspace cannot be reached through your own workspace", async () => {
    const a = await signUp("x-a");
    const b = await signUp("x-b");
    const tA = await newWorkspace(a);
    const tB = await newWorkspace(b);
    const sA = (await call(a, "POST", `/tenants/${tA}/sources`, SRC)).json().data.id;
    expect((await call(b, "GET", `/tenants/${tB}/sources/${sA}`)).statusCode).toBe(404);
    expect((await call(b, "PATCH", `/tenants/${tB}/sources/${sA}`, { name: "hijack" })).statusCode).toBe(404);
    expect((await call(b, "DELETE", `/tenants/${tB}/sources/${sA}`)).statusCode).toBe(404);
    expect((await call(b, "POST", `/tenants/${tB}/sources/${sA}/secrets/rotate`, {})).statusCode).toBe(404);
  });

  it("malformed ids are 404, not 500", async () => {
    const u = await signUp("badid");
    expect((await call(u, "GET", "/tenants/not-a-uuid/sources")).statusCode).toBe(404);
  });
});

describe("RBAC", () => {
  it("enforces the permission matrix over HTTP", async () => {
    const admin = await signUp("rb-admin");
    const operator = await signUp("rb-op");
    const viewer = await signUp("rb-view");
    const t = await newWorkspace(admin);
    await addMember(admin, t, operator, "operator");
    await addMember(admin, t, viewer, "viewer");
    const sid = (await call(admin, "POST", `/tenants/${t}/sources`, SRC)).json().data.id;

    // reads
    for (const c of [admin, operator, viewer]) {
      expect((await call(c, "GET", `/tenants/${t}/sources`)).statusCode).toBe(200);
      expect((await call(c, "GET", `/tenants/${t}/members`)).statusCode).toBe(200);
    }
    // audit: operator+ only
    expect((await call(viewer, "GET", `/tenants/${t}/audit-logs`)).statusCode).toBe(403);
    expect((await call(operator, "GET", `/tenants/${t}/audit-logs`)).statusCode).toBe(200);
    // writes: admin only
    for (const c of [operator, viewer]) {
      expect((await call(c, "POST", `/tenants/${t}/sources`, { ...SRC, name: "n2" })).statusCode).toBe(403);
      expect((await call(c, "PATCH", `/tenants/${t}/sources/${sid}`, { name: "renamed" })).statusCode).toBe(403);
      expect((await call(c, "DELETE", `/tenants/${t}/sources/${sid}`)).statusCode).toBe(403);
      expect((await call(c, "POST", `/tenants/${t}/sources/${sid}/secrets/rotate`, {})).statusCode).toBe(403);
      expect((await call(c, "POST", `/tenants/${t}/members`, { email: admin.email, role: "viewer" })).statusCode).toBe(403);
      expect((await call(c, "PATCH", `/tenants/${t}`, { name: "Renamed" })).statusCode).toBe(403);
    }
    expect((await call(admin, "PATCH", `/tenants/${t}`, { name: "Renamed" })).statusCode).toBe(200);
  });

  it("a workspace always keeps at least one admin", async () => {
    const a = await signUp("last-a");
    const b = await signUp("last-b");
    const t = await newWorkspace(a);
    expect((await call(a, "PATCH", `/tenants/${t}/members/${a.userId}`, { role: "viewer" })).statusCode).toBe(409);
    expect((await call(a, "DELETE", `/tenants/${t}/members/${a.userId}`)).statusCode).toBe(409);
    await addMember(a, t, b, "admin");
    expect((await call(a, "PATCH", `/tenants/${t}/members/${a.userId}`, { role: "viewer" })).statusCode).toBe(200);
    // b is now the only admin and cannot remove themselves
    expect((await call(b, "DELETE", `/tenants/${t}/members/${b.userId}`)).statusCode).toBe(409);
  });

  it("members cannot be added twice, and unknown emails are 404", async () => {
    const a = await signUp("m-a");
    const b = await signUp("m-b");
    const t = await newWorkspace(a);
    await addMember(a, t, b, "viewer");
    expect((await call(a, "POST", `/tenants/${t}/members`, { email: b.email, role: "viewer" })).statusCode).toBe(409);
    expect((await call(a, "POST", `/tenants/${t}/members`, { email: `ghost-${rand()}@example.test`, role: "viewer" })).statusCode).toBe(404);
  });
});

describe("sources and signing secrets", () => {
  let admin: Client, t: string, sourceId: string, secretV1: string;

  beforeAll(async () => {
    admin = await signUp("src-admin");
    t = await newWorkspace(admin);
  });

  it("creates a source and returns the signing secret exactly once", async () => {
    const res = await call(admin, "POST", `/tenants/${t}/sources`, SRC);
    expect(res.statusCode, res.body).toBe(201);
    sourceId = res.json().data.id;
    secretV1 = res.json().data.signing_secret;
    expect(secretV1).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(res.json().data.ingest_path).toBe(`/api/v1/ingest/${sourceId}`);

    for (const url of [`/tenants/${t}/sources`, `/tenants/${t}/sources/${sourceId}`]) {
      const read = await call(admin, "GET", url);
      expect(read.body, url).not.toContain(secretV1);
      expect(read.body, url).not.toContain("ciphertext");
      expect(read.body, url).not.toContain("signing_secret");
    }
  });

  it("stores the secret encrypted, bound to its row, and decryptable only with the right context", async () => {
    const row = await asTenant(raw, t, admin.userId, (c) =>
      c.query("SELECT ciphertext, nonce, key_id FROM source_secrets WHERE source_id = $1 AND version = 1", [sourceId]));
    const { ciphertext, nonce, key_id } = row.rows[0];
    expect(Buffer.from(ciphertext).includes(Buffer.from(secretV1))).toBe(false);
    expect(open(keyring, { ciphertext, nonce, keyId: key_id }, secretAad(t, sourceId, 1))).toBe(secretV1);
    expect(() => open(keyring, { ciphertext, nonce, keyId: key_id }, secretAad(t, sourceId, 2))).toThrow();
  });

  it("rejects unsafe destinations on create and update (SSRF)", async () => {
    for (const url of ["http://example.com/x", "https://169.254.169.254/latest/meta-data", "https://localhost/hook", "https://10.0.0.5/x", "https://[::1]/x", "https://user:pw@example.com/x", "https://2130706433/x"]) {
      const res = await call(admin, "POST", `/tenants/${t}/sources`, { name: `bad-${rand()}`, destination_url: url });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.details[0].path).toBe("destination_url");
    }
    const patch = await call(admin, "PATCH", `/tenants/${t}/sources/${sourceId}`, { destination_url: "https://192.168.1.1/x" });
    expect(patch.statusCode).toBe(400);
  });

  it("rejects duplicate names among live sources, allows reuse after delete", async () => {
    expect((await call(admin, "POST", `/tenants/${t}/sources`, SRC)).statusCode).toBe(409);
    const tmp = await call(admin, "POST", `/tenants/${t}/sources`, { ...SRC, name: "temp" });
    const tmpId = tmp.json().data.id;
    expect((await call(admin, "DELETE", `/tenants/${t}/sources/${tmpId}`)).statusCode).toBe(204);
    expect((await call(admin, "GET", `/tenants/${t}/sources/${tmpId}`)).statusCode).toBe(404);
    expect((await call(admin, "POST", `/tenants/${t}/sources`, { ...SRC, name: "temp" })).statusCode).toBe(201);
  });

  it("updates settings and validates ranges", async () => {
    const ok = await call(admin, "PATCH", `/tenants/${t}/sources/${sourceId}`, { status: "paused", max_attempts: 5 });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().data).toMatchObject({ status: "paused", max_attempts: 5 });
    expect((await call(admin, "PATCH", `/tenants/${t}/sources/${sourceId}`, { max_attempts: 99 })).statusCode).toBe(400);
    expect((await call(admin, "PATCH", `/tenants/${t}/sources/${sourceId}`, {})).statusCode).toBe(400);
    expect((await call(admin, "PATCH", `/tenants/${t}/sources/${sourceId}`, { id: "x" })).statusCode).toBe(400);
  });

  it("rotates without downtime: old and new secrets are both valid during the overlap", async () => {
    const rot = await call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/rotate`, { overlap_hours: 24 });
    expect(rot.statusCode, rot.body).toBe(201);
    expect(rot.json().data.version).toBe(2);
    expect(rot.json().data.signing_secret).not.toBe(secretV1);

    const verifiable = await asTenant(raw, null, null, (c) => c.query("SELECT r_version, r_status FROM resolve_source_secrets($1) ORDER BY r_version", [sourceId]));
    expect(verifiable.rows).toEqual([{ r_version: 1, r_status: "previous" }, { r_version: 2, r_status: "active" }]);

    const meta = await call(admin, "GET", `/tenants/${t}/sources/${sourceId}`);
    expect(meta.json().data.secrets.map((s: { version: number; status: string }) => [s.version, s.status])).toEqual([[2, "active"], [1, "previous"]]);
    expect(meta.body).not.toContain("ciphertext");
  });

  it("revokes the previous secret on demand, but never the active one", async () => {
    expect((await call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/2/revoke`)).statusCode).toBe(409);
    expect((await call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/1/revoke`)).statusCode).toBe(204);
    expect((await call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/1/revoke`)).statusCode).toBe(204); // idempotent
    expect((await call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/99/revoke`)).statusCode).toBe(404);
    const rows = await asTenant(raw, null, null, (c) => c.query("SELECT r_version FROM resolve_source_secrets($1)", [sourceId]));
    expect(rows.rows).toEqual([{ r_version: 2 }]);
  });

  it("rotation with zero overlap revokes the old secret immediately", async () => {
    const rot = await call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/rotate`, { overlap_hours: 0 });
    expect(rot.json().data.version).toBe(3);
    const rows = await asTenant(raw, null, null, (c) => c.query("SELECT r_version FROM resolve_source_secrets($1)", [sourceId]));
    expect(rows.rows).toEqual([{ r_version: 3 }]);
  });

  it("concurrent rotations serialise: distinct versions and exactly one active secret", async () => {
    const [r1, r2] = await Promise.all([
      call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/rotate`, {}),
      call(admin, "POST", `/tenants/${t}/sources/${sourceId}/secrets/rotate`, {}),
    ]);
    expect([r1.statusCode, r2.statusCode]).toEqual([201, 201]);
    expect(r1.json().data.version).not.toBe(r2.json().data.version);
    const active = await asTenant(raw, t, admin.userId, (c) => c.query("SELECT count(*)::int AS n FROM source_secrets WHERE source_id = $1 AND status = 'active'", [sourceId]));
    expect(active.rows[0].n).toBe(1);
  });
});

describe("audit trail", () => {
  it("records who did what, never records secrets, and paginates without gaps or duplicates", async () => {
    const admin = await signUp("aud-admin");
    const t = await newWorkspace(admin);
    const created = await call(admin, "POST", `/tenants/${t}/sources`, SRC);
    const secret = created.json().data.signing_secret as string;
    const sid = created.json().data.id as string;
    const rotated = await call(admin, "POST", `/tenants/${t}/sources/${sid}/secrets/rotate`, {});
    const rotatedSecret = rotated.json().data.signing_secret as string;
    await call(admin, "PATCH", `/tenants/${t}/sources/${sid}`, { name: "Renamed" });
    await call(admin, "PATCH", `/tenants/${t}`, { name: "Acme 2" });

    const ids: string[] = [];
    const actions: string[] = [];
    let cursor: string | null = null;
    let dump = "";
    do {
      const res = await call(admin, "GET", `/tenants/${t}/audit-logs?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(res.statusCode, res.body).toBe(200);
      dump += res.body;
      for (const row of res.json().data) { ids.push(row.id); actions.push(row.action); }
      cursor = res.json().meta.next_cursor;
    } while (cursor);

    expect(new Set(ids).size).toBe(ids.length);
    expect(actions).toEqual(expect.arrayContaining(["tenant.create", "source.create", "source.secret.rotate", "source.update", "tenant.update"]));
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain(rotatedSecret);
    expect(dump).not.toContain("whsec_");
  });

  it("rejects tampered cursors", async () => {
    const admin = await signUp("aud-cur");
    const t = await newWorkspace(admin);
    expect((await call(admin, "GET", `/tenants/${t}/audit-logs?cursor=garbage`)).statusCode).toBe(400);
  });

  it("account events are not visible through any workspace", async () => {
    const admin = await signUp("aud-acct");
    const t = await newWorkspace(admin);
    const res = await call(admin, "GET", `/tenants/${t}/audit-logs?limit=100`);
    expect(res.json().data.map((r: { action: string }) => r.action)).not.toContain("user.register");
  });
});