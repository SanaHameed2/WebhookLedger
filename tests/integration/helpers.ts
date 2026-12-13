import { randomUUID } from "node:crypto";
import pg from "pg";

/**
 * Connection string for a role. When TEST_DATABASE_NAME is set (local dev: webhookledger_test) the database
 * name is swapped so tests never touch the development database. CI leaves it unset and uses its own database.
 */
export function dbUrl(name: "DATABASE_URL_OWNER" | "DATABASE_URL_APP" | "DATABASE_URL_WORKER"): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required for integration tests`);
  const testDb = process.env["TEST_DATABASE_NAME"];
  if (!testDb) return v;
  const u = new URL(v);
  u.pathname = `/${testDb}`;
  return u.toString();
}

export const owner = () => new pg.Pool({ connectionString: dbUrl("DATABASE_URL_OWNER"), max: 2 });
export const app = () => new pg.Pool({ connectionString: dbUrl("DATABASE_URL_APP"), max: 2 });
export const worker = () => new pg.Pool({ connectionString: dbUrl("DATABASE_URL_WORKER"), max: 2 });

/** Run `fn` as a runtime role with the same tenant-context mechanism the application uses. */
export async function asTenant<T>(pool: pg.Pool, tenantId: string | null, userId: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (tenantId) await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    if (userId) await c.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export interface Fixture {
  userId: string;
  tenantId: string;
  sourceId: string;
  eventId: string;
}

/** Seeds one fully-formed tenant as the owner (bypasses RLS on purpose; this is test setup). */
export async function seedTenant(o: pg.Pool, label: string): Promise<Fixture> {
  const sfx = randomUUID().slice(0, 8);
  const u = await o.query<{ id: string }>(
    "INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [`${label}-${sfx}@example.test`]);
  const t = await o.query<{ id: string }>(
    "INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id", [label, `${label}-${sfx}`]);
  const userId = u.rows[0]!.id, tenantId = t.rows[0]!.id;
  await o.query("INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'admin')", [tenantId, userId]);
  const s = await o.query<{ id: string }>(
    "INSERT INTO event_sources (tenant_id, name, destination_url) VALUES ($1, 'src', 'https://example.test/hook') RETURNING id", [tenantId]);
  const sourceId = s.rows[0]!.id;
  const e = await o.query<{ id: string }>(
    `INSERT INTO events (tenant_id, source_id, idempotency_key, event_type, payload, payload_sha256, source_timestamp)
     VALUES ($1, $2, 'k1', 'test.event', '{"a":1}', decode(repeat('ab', 32), 'hex'), now()) RETURNING id`,
    [tenantId, sourceId]);
  return { userId, tenantId, sourceId, eventId: e.rows[0]!.id };
}
