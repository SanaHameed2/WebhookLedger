import { randomUUID } from "node:crypto";
import { DelayedError, Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Pool } from "@wl/db";
import type { Keyring } from "@wl/domain";
import { FailOpenLimiter, RedisFixedWindowLimiter } from "@wl/queue";
import { createHttpDeliverer, type HttpDeliverer } from "./delivery/http.js";
import { DestinationBreaker, DestinationGate, RedisBreakerStore } from "./delivery/gate.js";
import { deliveryJobId, processDelivery, type DeliveryDeps, type DeliveryJob, type DeliverySettings } from "./delivery/processor.js";
import type { Resolver } from "./delivery/safe-lookup.js";
import { startLoop, type Loop } from "./loop.js";
import { reapOnce, REAPER_BATCH_SIZE, REAPER_INTERVAL_MS, type ReaperResult } from "./reaper.js";
import { reconcileOnce, RECONCILE_BATCH_SIZE, RECONCILE_INTERVAL_MS, type EnsureOutcome, type ReconcileResult } from "./reconciler.js";
import { relayOnce } from "./relay.js";
import { purgePayloads, purgeSessions, RETENTION_BATCH_SIZE, RETENTION_INTERVAL_MS } from "./retention.js";

export const DELIVERY_QUEUE = "deliveries";

export interface RuntimeOptions {
  readonly pool: Pool;
  /** Must be created with maxRetriesPerRequest: null (BullMQ requirement). */
  readonly redis: Redis;
  readonly keyring: Keyring;
  readonly log: Logger;
  readonly settings: DeliverySettings;
  readonly concurrency: number;
  readonly queueName?: string;
  readonly allowPrivateNetworks: boolean;
  readonly resolver?: Resolver;
  readonly relayIntervalMs: number;
  readonly relayBatchSize: number;
  /** Max deliveries per minute to one destination (tenant + host). Default 600. */
  readonly destinationRatePerMin?: number;
  /** Tests only: restrict the relay, reaper, and reconciler to specific tenants. */
  readonly tenantIds?: readonly string[];
  readonly random?: () => number;
  readonly now?: () => number;
  readonly http?: HttpDeliverer;
}

export interface Runtime {
  readonly queue: Queue<DeliveryJob>;
  readonly worker: Worker<DeliveryJob>;
  readonly deps: DeliveryDeps;
  /** One relay pass; returns the number of outbox rows published. */
  relay(): Promise<number>;
  /** One lease reaper pass. */
  reapOnce(): Promise<ReaperResult>;
  /** One reconciler pass. */
  reconcileOnce(): Promise<ReconcileResult>;
  /** Starts the background relay, reaper, reconciler, and retention loops. */
  start(): void;
  stop(): Promise<void>;
}

export function createRuntime(o: RuntimeOptions): Runtime {
  const queueName = o.queueName ?? DELIVERY_QUEUE;
  const log = o.log;

  const queue = new Queue<DeliveryJob>(queueName, {
    connection: o.redis,
    defaultJobOptions: {
      // Retries of failed DELIVERIES are scheduled by us (state in Postgres). These BullMQ attempts only cover
      // infrastructure errors before the claim (e.g. Postgres briefly unreachable); after a claim a re-run is a no-op.
      attempts: 5,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: true,
      removeOnFail: { count: 1000 },
    },
  });

  const enqueue = async (job: DeliveryJob, delayMs: number): Promise<void> => {
    await queue.add("deliver", job, { jobId: deliveryJobId(job), ...(delayMs > 0 ? { delay: delayMs } : {}) });
  };

  const http = o.http ?? createHttpDeliverer({ allowPrivateNetworks: o.allowPrivateNetworks, ...(o.resolver ? { resolver: o.resolver } : {}) });

  // Breaker and rate limit use their own short-timeout connection. The BullMQ connection retries forever, so a
  // gate call on it would hang while Redis is down. enableOfflineQueue:false makes calls fail fast instead.
  const gateRedis = o.redis.duplicate({ maxRetriesPerRequest: 1, enableOfflineQueue: false });
  gateRedis.on("error", () => undefined); // reported by the gate itself, once per failure burst
  const gateErr = (err: unknown): void =>
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "destination gate unavailable: allowing delivery");
  const gate = new DestinationGate(
    new DestinationBreaker(new RedisBreakerStore(gateRedis), {
      threshold: 5,
      windowMs: 60_000,
      openMs: 30_000,
      jitterMs: 5_000,
      random: o.random ?? Math.random,
    }),
    new FailOpenLimiter(new RedisFixedWindowLimiter(gateRedis), gateErr),
    o.destinationRatePerMin ?? 600,
    gateErr,
  );

  const deps: DeliveryDeps = {
    pool: o.pool,
    keyring: o.keyring,
    http,
    enqueue,
    random: o.random ?? Math.random,
    now: o.now ?? Date.now,
    workerId: `worker-${randomUUID().slice(0, 8)}`,
    settings: o.settings,
    log,
    gate,
  };

  const workerConnection = o.redis.duplicate({ maxRetriesPerRequest: null });
  const worker = new Worker<DeliveryJob>(
    queueName,
    async (job, token) => {
      const result = await processDelivery(job.data, deps);
      if (result.kind === "deferred") {
        // Park the job until the destination is admissible again. No attempt was consumed, so no
        // attempt row is written and the retry budget is untouched.
        await job.moveToDelayed(Date.now() + result.delayMs, token);
        throw new DelayedError();
      }
      return result.kind;
    },
    { connection: workerConnection, concurrency: o.concurrency, lockDuration: 60_000 },
  );
  worker.on("error", (err) => log.error({ err: err.message }, "bullmq worker error"));
  worker.on("failed", (job, err) => log.error({ job_id: job?.id, err: err.message }, "delivery job failed before the claim"));

  // Reaper and reconciler get explicit deps (matches their ReaperDeps / ReconcileDeps signatures).
  const reaperDeps = {
    pool: o.pool,
    log,
    backoff: o.settings.backoff,
    random: o.random ?? Math.random,
    enqueue,
    ...(o.tenantIds ? { tenantIds: o.tenantIds } : {}),
  };

  const ensureJob = async (job: DeliveryJob, delayMs: number): Promise<EnsureOutcome> => {
    const existing = await queue.getJob(deliveryJobId(job));
    if (!existing) {
      await enqueue(job, delayMs);
      return "created";
    }
    const state = await existing.getState();
    if (state === "failed" || state === "completed") {
      await existing.remove();
      await enqueue(job, delayMs);
      return "recreated";
    }
    return "present";
  };

  const relay = () =>
    relayOnce({ pool: o.pool, enqueue, log }, { batchSize: o.relayBatchSize, ...(o.tenantIds ? { tenantIds: o.tenantIds } : {}) });

  const reap = () => reapOnce({ ...reaperDeps, batchSize: REAPER_BATCH_SIZE });

  const reconcile = () =>
    reconcileOnce({
      pool: o.pool,
      log,
      ensureJob,
      batchSize: RECONCILE_BATCH_SIZE,
      ...(o.tenantIds ? { tenantIds: o.tenantIds } : {}),
    });

  const retentionDeps = { pool: o.pool, log, ...(o.tenantIds ? { tenantIds: o.tenantIds } : {}) };

  const loops: Loop[] = [];

  return {
    queue,
    worker,
    deps,
    relay,
    reapOnce: reap,
    reconcileOnce: reconcile,
    start() {
      loops.push(startLoop("outbox-relay", o.relayIntervalMs, async () => (await relay()) >= o.relayBatchSize, log));
      loops.push(
        startLoop("lease-reaper", REAPER_INTERVAL_MS, async () => {
          const r = await reap();
          return r.retried + r.dead >= REAPER_BATCH_SIZE;
        }, log),
      );
      loops.push(
        startLoop("outbox-reconciler", RECONCILE_INTERVAL_MS, async () => (await reconcile()).created >= RECONCILE_BATCH_SIZE, log),
      );
      // Separate loops: a failure in one must not block the other.
      loops.push(startLoop("payload-retention", RETENTION_INTERVAL_MS, async () => (await purgePayloads(retentionDeps)) >= RETENTION_BATCH_SIZE, log));
      loops.push(startLoop("session-cleanup", RETENTION_INTERVAL_MS, async () => (await purgeSessions(retentionDeps)) >= RETENTION_BATCH_SIZE, log));
    },
    async stop() {
      await Promise.all(loops.map((l) => l.stop())); // stop publishing first
      await worker.close(); // waits for in-flight jobs
      await workerConnection.quit().catch(() => undefined);
      await gateRedis.quit().catch(() => undefined);
      await queue.close();
      if (!o.http) await http.close();
    },
  };
}