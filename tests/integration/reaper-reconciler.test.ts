import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeliveryJob } from "../../apps/worker/src/delivery/processor.js";
import { reapOnce } from "../../apps/worker/src/reaper.js";
import { reconcileOnce } from "../../apps/worker/src/reconciler.js";
import { silentLogger } from "../../apps/worker/src/silent-logger.js";
import { createPool, type Pool } from "../../packages/db/src/index.js";
import { dbUrl, owner, seedTenant } from "./helpers.js";

const BACKOFF = { baseMs: 20, capMs: 100, minMs: 5 };
const HUGE = 100_000; // leftovers from other test files must never crowd out our rows

let o: pg.Pool;
let workerPool: Pool;

beforeAll(() => {
  o = owner();
  workerPool = createPool({ connectionString: dbUrl("DATABASE_URL_WORKER"), applicationName: "wl-reaper-test" });
});
afterAll(async () => {
  await Promise.all([o.end(), workerPool.end()]);
});

async function walkTo(id: string, path: string[]): Promise<void> {
  for (const st of path) await o.query("UPDATE events SET status = $2::event_status WHERE id = $1", [id, st]);
}

/** A claimed attempt whose worker then died: processing, attempt 1, lease in the past. */
async function claimedThenCrashed(id: string): Promise<void> {
  await walkTo(id, ["queued", "processing"]);
  await o.query("UPDATE events SET attempt_count = 1, lease_expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
}

const rowOf = async (id: string) =>
  (await o.query("SELECT status, attempt_count, delivery_generation, last_error_class FROM events WHERE id = $1", [id])).rows[0];

describe("lease reaper (worker crash recovery)", () => {
  it("expired lease: records the crashed attempt and schedules a retry job", async () => {
    const f = await seedTenant(o, "reap-retry");
    await claimedThenCrashed(f.eventId);

    const jobs: Array<{ job: DeliveryJob; delayMs: number }> = [];
    const result = await reapOnce({
      pool: workerPool, log: silentLogger(), backoff: BACKOFF, random: () => 0.5, batchSize: HUGE,
      enqueue: async (job, delayMs) => { jobs.push({ job, delayMs }); },
    });
    expect(result.retried).toBeGreaterThanOrEqual(1);

    const mine = jobs.filter((j) => j.job.eventId === f.eventId);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.job).toEqual({ eventId: f.eventId, tenantId: f.tenantId, generation: 1, attemptNo: 2 });

    expect(await rowOf(f.eventId)).toMatchObject({
      status: "retrying", attempt_count: 1, last_error_class: "worker_crash_lease_expired",
    });
    const attempts = await o.query(
      "SELECT attempt_no, outcome, error_class, worker_id FROM delivery_attempts WHERE event_id = $1",
      [f.eventId],
    );
    expect(attempts.rows).toEqual([
      { attempt_no: 1, outcome: "internal_error", error_class: "worker_crash_lease_expired", worker_id: "reaper" },
    ]);
  });

  it("poison message: an event that keeps crashing is dead-lettered once its attempt budget is spent", async () => {
    const f = await seedTenant(o, "reap-poison");
    await o.query("UPDATE event_sources SET max_attempts = 1 WHERE id = $1", [f.sourceId]);
    await claimedThenCrashed(f.eventId);

    const jobs: DeliveryJob[] = [];
    await reapOnce({
      pool: workerPool, log: silentLogger(), backoff: BACKOFF, random: () => 0.5, batchSize: HUGE,
      enqueue: async (job) => { jobs.push(job); },
    });

    expect(jobs.filter((j) => j.eventId === f.eventId)).toHaveLength(0);
    expect((await rowOf(f.eventId)).status).toBe("dead");
    const audit = await o.query(
      "SELECT actor_type, metadata FROM audit_logs WHERE resource_id = $1 AND action = 'event.dead_lettered'",
      [f.eventId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_type: "system",
      metadata: { error_class: "worker_crash_lease_expired", attempts: 1, generation: 1 },
    });
  });

  it("a live lease is left alone: the reaper only touches expired leases", async () => {
    const f = await seedTenant(o, "reap-live");
    await walkTo(f.eventId, ["queued", "processing"]);
    await o.query("UPDATE events SET attempt_count = 1, lease_expires_at = now() + interval '10 minutes' WHERE id = $1", [f.eventId]);

    await reapOnce({
      pool: workerPool, log: silentLogger(), backoff: BACKOFF, random: () => 0.5, batchSize: HUGE,
      enqueue: async () => undefined,
    });
    expect((await rowOf(f.eventId)).status).toBe("processing");
  });
});

describe("reconciler (lost delivery jobs)", () => {
  it("a queued event whose job is missing gets its job restored", async () => {
    const f = await seedTenant(o, "recon-queued");
    await walkTo(f.eventId, ["queued"]);

    const ensured: Array<{ job: DeliveryJob; delayMs: number }> = [];
    const res = await reconcileOnce({
      pool: workerPool, log: silentLogger(), queuedStaleSec: 0, batchSize: HUGE,
      ensureJob: async (job, delayMs) => { ensured.push({ job, delayMs }); return "created"; },
    });

    expect(res.created).toBeGreaterThanOrEqual(1);
    const mine = ensured.filter((e) => e.job.eventId === f.eventId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toEqual({
      job: { eventId: f.eventId, tenantId: f.tenantId, generation: 1, attemptNo: 1 },
      delayMs: 0,
    });
  });

  it("a retrying event whose retry time has passed gets its job restored with the next attempt number", async () => {
    const f = await seedTenant(o, "recon-retry");
    await claimedThenCrashed(f.eventId);
    await o.query(
      "UPDATE events SET status = 'retrying', lease_expires_at = NULL, next_attempt_at = now() - interval '1 minute' WHERE id = $1",
      [f.eventId],
    );

    const ensured: DeliveryJob[] = [];
    await reconcileOnce({
      pool: workerPool, log: silentLogger(), retryingStaleSec: 0, queuedStaleSec: HUGE, batchSize: HUGE,
      ensureJob: async (job) => { ensured.push(job); return "created"; },
    });
    expect(ensured).toContainEqual({ eventId: f.eventId, tenantId: f.tenantId, generation: 1, attemptNo: 2 });
  });

  it("does not duplicate a job that is still present", async () => {
    const f = await seedTenant(o, "recon-present");
    await walkTo(f.eventId, ["queued"]);

    const res = await reconcileOnce({
      pool: workerPool, log: silentLogger(), queuedStaleSec: 0, batchSize: HUGE,
      ensureJob: async () => "present",
    });
    expect(res.created).toBe(0);
    expect(res.checked).toBeGreaterThanOrEqual(1);
  });
});