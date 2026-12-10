import pg from "pg";

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export interface PoolOptions {
  connectionString: string;
  max?: number;
  applicationName: string;
}

export function createPool(opts: PoolOptions): Pool {
  return new pg.Pool({
    connectionString: opts.connectionString,
    max: opts.max ?? 10,
    application_name: opts.applicationName,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // Fail runaway queries instead of holding pooled connections.
    statement_timeout: 15_000,
  });
}

export interface TenantContext {
  tenantId: string;
  /** Set when a human actor is acting; used by membership policies. */
  userId?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` inside ONE transaction with the Postgres tenant context set.
 * RLS policies read `app.tenant_id`; set_config(..., is_local=true) scopes it to
 * this transaction only, so it cannot leak across pooled connections and works
 * under PgBouncer transaction pooling. Without this helper a query on a tenant
 * table returns 0 rows (fail closed).
 */
export async function withTenant<T>(
  pool: Pool,
  ctx: TenantContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(ctx.tenantId)) throw new Error("withTenant: tenantId must be a UUID");
  if (ctx.userId !== undefined && !UUID_RE.test(ctx.userId)) throw new Error("withTenant: userId must be a UUID");
  return withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.tenantId]);
    await client.query("SELECT set_config('app.user_id', $1, true)", [ctx.userId ?? ""]);
    return fn(client);
  });
}

/**
 * Transaction with only a user context (no tenant): used to list "my workspaces", check membership
 * and run account-level writes. Tenant tables stay invisible (fail closed).
 */
export async function withUser<T>(pool: Pool, userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(userId)) throw new Error("withUser: userId must be a UUID");
  return withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    return fn(client);
  });
}

/** Transaction without tenant context (auth flows, SECURITY DEFINER calls, worker). */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function pingDb(pool: Pool): Promise<void> {
  await pool.query("SELECT 1");
}
