import { describe, expect, it } from "vitest";
import type { Logger } from "pino";
import type { Pool } from "@wl/db";
import { reapOnce } from "../../apps/worker/src/reaper.js";
import { reconcileOnce } from "../../apps/worker/src/reconciler.js";
import type { DeliveryJob, DeliverySettings } from "../../apps/worker/src/delivery/processor.js";

const log = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  fatal: () => undefined,
  child: () => log,
} as unknown as Logger;

const settings: DeliverySettings = {
  backoff: { kind: "exponential", baseMs: 2_000, maxMs: 300_000 },
  leaseMs: 60_000,
};

describe("lease reaper and outbox reconciler", () => {
  it("reaps expired leases into a failed attempt and schedules retry or dead", async () => {
    const queries: string[] = [];
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM events") && sql.includes("FOR UPDATE SKIP LOCKED")) {
          return {
            rows: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                tenant_id: "22222222-2222-4222-8222-222222222222",
                delivery_generation: 1,
                attempt_count: 0,
              },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;

    const count = await reapOnce({ pool, settings, log, now: () => 1_700_000_000_000 });
    expect(count).toBe(1);
    expect(queries.some((q) => q.includes("INSERT INTO delivery_attempts"))).toBe(true);
    expect(queries.some((q) => q.includes("INSERT INTO outbox_events"))).toBe(true);
  });

  it("re-enqueues orphaned events missing an unpublished outbox row", async () => {
    const enqueued: Array<{ job: DeliveryJob; delayMs: number }> = [];
    const pool = {
      query: async () => ({
        rows: [
          {
            event_id: "33333333-3333-4333-8333-333333333333",
            tenant_id: "44444444-4444-4444-8444-444444444444",
            delivery_generation: 2,
            attempt_count: 1,
            next_attempt_at: null,
          },
        ],
      }),
    } as unknown as Pool;

    const count = await reconcileOnce({
      pool,
      log,
      now: () => 1_700_000_000_000,
      enqueue: async (job, delayMs) => {
        enqueued.push({ job, delayMs });
      },
    });

    expect(count).toBe(1);
    expect(enqueued).toEqual([
      {
        delayMs: 0,
        job: {
          eventId: "33333333-3333-4333-8333-333333333333",
          tenantId: "44444444-4444-4444-8444-444444444444",
          generation: 2,
          attemptNo: 2,
        },
      },
    ]);
  });
});