import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { purgePayloads, purgeSessions } from "../../apps/worker/src/retention.js";
import { silentLogger } from "../../apps/worker/src/silent-logger.js";
import { createPool, type Pool } from "../../packages/db/src/index.js";
import { dbUrl, owner, seedTenant, type Fixture } from "./helpers.js";

let o: pg.Pool;
let workerPool: Pool;

beforeAll(() => {
  o = owner();
  workerPool = createPool({ connectionString: dbUrl("DATABASE_URL_WORKER"), applicationName: "wl-retention-test" });
});
afterAll(async () => {
  await Promise.all([o.end(), workerPool.end()]);
});

/** Retention is 30 days by default. */
async function seedAged(label: string, days: number, path: string[]): Promise<Fixture> {
  const f = await seedTenant(o, label);
  await o.query("UPDATE events SET received_at = now() - make_interval(days => $2) WHERE id = $1", [f.eventId, days]);
  for (const st of path) await o.query("UPDATE events SET status = $2::event_status WHERE id = $1", [f.eventId, st]);
  return f;
}
const rowOf = async (f: Fixture) =>
  (await o.query("SELECT payload IS NULL AS gone, payload_purged_at IS NOT NULL AS marked FROM events WHERE id = $1", [f.eventId])).rows[0];
const run = (f: Fixture) => purgePayloads({ pool: workerPool, log: silentLogger(), tenantIds: [f.tenantId] });

const DELIVERED = ["queued", "processing", "delivered"];

describe("retention", () => {
  it("removes the payload of an old delivered event, once", async () => {
    const f = await seedAged("ret-old", 31, DELIVERED);
    expect(await run(f)).toBe(1);
    expect(await rowOf(f)).toEqual({ gone: true, marked: true });
    expect(await run(f)).toBe(0);
  });

  it("removes the payload of an old dead event", async () => {
    const f = await seedAged("ret-dead", 31, ["queued", "processing", "dead"]);
    expect(await run(f)).toBe(1);
  });

  it("keeps a payload inside the retention period", async () => {
    const f = await seedAged("ret-new", 29, DELIVERED);
    expect(await run(f)).toBe(0);
    expect(await rowOf(f)).toEqual({ gone: false, marked: false });
  });

  it("follows the tenant's own retention period", async () => {
    const f = await seedAged("ret-long", 31, DELIVERED);
    await o.query("UPDATE tenants SET payload_retention_days = 90 WHERE id = $1", [f.tenantId]);
    expect(await run(f)).toBe(0);
  });

  it("never removes the payload of an unfinished event", async () => {
    const f = await seedAged("ret-pending", 400, ["queued", "processing", "retrying"]);
    expect(await run(f)).toBe(0);
    expect(await rowOf(f)).toEqual({ gone: false, marked: false });
  });

  it("deletes expired and revoked sessions and keeps live ones", async () => {
    const f = await seedTenant(o, "ret-sessions");
    await o.query(
      "INSERT INTO sessions (id, user_id, csrf_token_hash, expires_at, revoked_at) " +
        "SELECT decode(md5(random()::text || v.n), 'hex'), $1, '\\x00', now() + v.ttl, v.rev " +
        "FROM (VALUES ('a', interval '-1 hour', NULL::timestamptz), ('b', interval '1 hour', now()), ('c', interval '1 hour', NULL)) AS v(n, ttl, rev)",
      [f.userId],
    );
    await purgeSessions({ pool: workerPool, log: silentLogger(), batchSize: 100_000 });
    const left = await o.query("SELECT revoked_at, expires_at > now() AS live FROM sessions WHERE user_id = $1", [f.userId]);
    expect(left.rows).toEqual([{ revoked_at: null, live: true }]);
  });
});
