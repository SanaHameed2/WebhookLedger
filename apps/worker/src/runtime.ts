import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Pool } from "@wl/db";
import type { Keyring } from "@wl/domain";
import { createHttpDeliverer, type HttpDeliverer } from "./delivery/http.js";
import { deliveryJobId, processDelivery, type DeliveryDeps, type DeliveryJob, type DeliverySettings } from "./delivery/processor.js";
import type { Resolver } from "./delivery/safe-lookup.js";
import { startLoop, type Loop } from "./loop.js";
import { reapOnce } from "./reaper.js";
import { reconcileOnce } from "./reconciler.js";
import { relayOnce } from "./relay.js";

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
  readonly reaperIntervalMs?: number;
  readonly reaperBatchSize?: number;
  readonly reconcilerIntervalMs?: number;
  readonly reconcilerBatchSize?: number;
  readonly reconcilerStaleAfterMs?: number;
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
  /** One lease reaper pass; returns the number of expired leases reaped. */
  reap(): Promise<number>;
  /** One outbox reconciler pass; returns the number of orphaned events re-enqueued. */
  reconcile(): Promise<number>;
  /** Starts the background relay, reaper, and reconciler loops. */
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
  };

  const workerConnection = o.redis.duplicate({ maxRetriesPerRequest: null });
  const worker = new Worker<DeliveryJob>(
    queueName,
    async (job) => (await processDelivery(job.data, deps)).kind,
    { connection: workerConnection, concurrency: o.concurrency, lockDuration: 60_000 },
  );
  worker.on("error", (err) => log.error({ err: err.message }, "bullmq worker error"));
  worker.on("failed", (job, err) => log.error({ job_id: job?.id, err: err.message }, "delivery job failed before the claim"));

  const relay = () =>
    relayOnce({ pool: o.pool, enqueue, log }, { batchSize: o.relayBatchSize, ...(o.tenantIds ? { tenantIds: o.tenantIds } : {}) });

  const reap = () =>
    reapOnce({
      pool: o.pool,
      settings: o.settings,
      log,
      batchSize: o.reaperBatchSize ?? 100,
      ...(o.tenantIds ? { tenantIds: o.tenantIds } : {}),
      ...(o.now ? { now: o.now } : {}),
    });

  const reconcile = () =>
    reconcileOnce({
      pool: o.pool,
      enqueue,
      log,
      staleAfterMs: o.reconcilerStaleAfterMs ?? 60_000,
      batchSize: o.reconcilerBatchSize ?? 100,
      ...(o.tenantIds ? { tenantIds: o.tenantIds } : {}),
      ...(o.now ? { now: o.now } : {}),
    });

  const loops: Loop[] = [];

  return {
    queue,
    worker,
    deps,
    relay,
    reap,
    reconcile,
    start() {
      loops.push(startLoop("outbox-relay", o.relayIntervalMs, async () => (await relay()) >= o.relayBatchSize, log));
      loops.push(
        startLoop(
          "lease-reaper",
          o.reaperIntervalMs ?? 15_000,
          async () => (await reap()) >= (o.reaperBatchSize ?? 100),
          log,
        ),
      );
      loops.push(
        startLoop(
          "outbox-reconciler",
          o.reconcilerIntervalMs ?? 30_000,
          async () => (await reconcile()) >= (o.reconcilerBatchSize ?? 100),
          log,
        ),
      );
    },
    async stop() {
      await Promise.all(loops.map((l) => l.stop())); // stop publishing first
      await worker.close(); // waits for in-flight jobs
      await workerConnection.quit().catch(() => undefined);
      await queue.close();
      if (!o.http) await http.close();
    },
  };
}