import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createServices } from "../../apps/api/src/services.js";
import { DestinationBreaker, RedisBreakerStore } from "../../apps/worker/src/delivery/gate.js";
import { createBullRedis } from "../../apps/worker/src/redis.js";
import { createRuntime, type Runtime } from "../../apps/worker/src/runtime.js";
import { silentLogger } from "../../apps/worker/src/silent-logger.js";
import { connectRedisOrNull } from "../../packages/queue/src/redis-limiter.js";
import { createPool, type Pool } from "../../packages/db/src/index.js";
import { createKeyring, signRequest } from "../../packages/domain/src/index.js";
import { dbUrl, owner } from "./helpers.js";

const REDIS_URL = process.env["REDIS_URL"] ?? "redis://localhost:6379";
const redisUp = (await connectRedisOrNull(REDIS_URL)) !== null;
if (!redisUp) process.stderr.write("[breaker-bullmq.test] Redis not reachable: skipping\n");

const PASSWORD = "correct-horse-battery-staple";
const V1 = "/api/v1";
const rand = () => randomBytes(4).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn: () => Promise<boolean>, label: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

class Receiver {
  hits = 0;
  status = 200;
  url = "";
  private readonly server = http.createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      this.hits++;
      res.writeHead(this.status, { "content-type": "text/plain" }).end("ok");
    });
  });
  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/hook`;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

const keyring = createKeyring("v1", { v1: randomBytes(32).toString("base64") });
const receiver = new Receiver();
let o: pg.Pool;
let apiPool: Pool;
let workerPool: Pool;
let api: ReturnType<typeof buildApp>;
let rt: Runtime | undefined;
const tenants: string[] = [];
let breakerRedis: ReturnType<typeof createBullRedis> | undefined;

interface Scenario { tenantId: string; sourceId: string; secret: string }

async function newScenario(): Promise<Scenario> {
  const reg = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email: `bq-${rand()}@example.test`, password: PASSWORD } });
  const c = reg.cookies[0];
  const headers = { cookie: `${c?.name}=${c?.value}`, "x-csrf-token": reg.json().data.csrf_token as string };
  const t = await api.inject({ method: "POST", url: `${V1}/tenants`, headers, payload: { name: "BullBreaker", slug: `bq-${rand()}` } });
  const tenantId = t.json().data.id as string;
  tenants.push(tenantId);
  const s = await api.inject({
    method: "POST", url: `${V1}/tenants/${tenantId}/sources`, headers,
    payload: { name: "dest", destination_url: receiver.url, max_attempts: 20 },
  });
  expect(s.statusCode, s.body).toBe(201);
  return { tenantId, sourceId: s.json().data.id as string, secret: s.json().data.signing_secret as string };
}

async function ingest(sc: Scenario): Promise<string> {
  const raw = JSON.stringify({ type: "invoice.paid", data: { id: rand() } });
  const key = `evt_${rand()}`;
  const res = await api.inject({
    method: "POST", url: `${V1}/ingest/${sc.sourceId}`,
    headers: { "content-type": "application/json", ...signRequest(sc.secret, String(Math.floor(Date.now() / 1000)), key, Buffer.from(raw)) },
    payload: raw,
  });
  expect(res.statusCode, res.body).toBe(202);
  return res.json().data.event_id as string;
}

async function untilStatus(eventId: string, status: string, ms = 15_000): Promise<void> {
  await waitUntil(async () => {
    const r = await o.query("SELECT status FROM events WHERE id = $1", [eventId]);
    return r.rows[0]?.status === status;
  }, `${eventId} to be ${status}`, ms);
}

async function breakerOpenMs(key: string): Promise<number> {
  if (!breakerRedis) throw new Error("breaker redis not ready");
  const breaker = new DestinationBreaker(new RedisBreakerStore(breakerRedis), {
    threshold: 5, windowMs: 60_000, openMs: 30_000, jitterMs: 0, random: () => 0,
  });
  return breaker.openForMs(key);
}

/** Waits until no delivery job is active or waiting (in-flight retries have finished). */
async function settle(rtQueue: Runtime["queue"]): Promise<void> {
  await waitUntil(async () => {
    const c = await rtQueue.getJobCounts("active", "waiting");
    return (c.active ?? 0) === 0 && (c.waiting ?? 0) === 0;
  }, "queue to settle");
}

const attemptCount = async (eventId: string): Promise<number> =>
  (await o.query("SELECT count(*)::int AS n FROM delivery_attempts WHERE event_id = $1", [eventId])).rows[0].n;

beforeAll(async () => {
  o = owner();
  breakerRedis = createBullRedis(REDIS_URL);
  apiPool = createPool({ connectionString: dbUrl("DATABASE_URL_APP"), applicationName: "wl-bullbreaker-api" });
  workerPool = createPool({ connectionString: dbUrl("DATABASE_URL_WORKER"), applicationName: "wl-bullbreaker-worker" });
  api = buildApp({
    logLevel: "silent", readinessChecks: {},
    services: createServices({
      pool: apiPool, keyring, production: false, sessionTtlHours: 1, allowedOrigins: [],
      allowDevDestinations: true, limits: { registerPerIpMax: 10_000 },
    }),
  });
  await api.ready();
  await receiver.start();
  if (redisUp) {
    rt = createRuntime({
      pool: workerPool,
      redis: createBullRedis(REDIS_URL),
      keyring,
      log: silentLogger(),
      settings: { backoff: { baseMs: 20, capMs: 100, minMs: 5 }, leaseMs: 60_000 },
      concurrency: 5,
      queueName: `deliveries-bullbreaker-${rand()}`,
      allowPrivateNetworks: true,
      relayIntervalMs: 100,
      relayBatchSize: 50,
      destinationRatePerMin: 100_000,
      random: () => 0,
      tenantIds: tenants,
    });
    rt.start();
  }
});

afterAll(async () => {
  if (rt) {
    await rt.queue.obliterate({ force: true }).catch(() => undefined);
    await rt.stop().catch(() => undefined);
  }
  await breakerRedis?.quit().catch(() => undefined);
  await api.close();
  await receiver.stop();
  await Promise.all([apiPool.end(), workerPool.end(), o.end()]);
});

describe.skipIf(!redisUp)("BullMQ worker: destination breaker defers without consuming attempts", () => {
  it("after five retryable failures the next job is parked as delayed, with no new attempt row and no contact", async () => {
    const runtime = rt;
    if (!runtime) throw new Error("runtime not started");
    receiver.status = 500;
    const sc = await newScenario();
    const breakerKey = `${sc.tenantId}:${new URL(receiver.url).host}`;

    // Five failing deliveries open the breaker for (tenant, host).
    const failing: string[] = [];
    for (let i = 0; i < 5; i++) failing.push(await ingest(sc));
    for (const id of failing) await untilStatus(id, "retrying");

    // Breaker is open only after the 5th retryable failure is recorded, and in-flight retries must finish first.
    await waitUntil(async () => (await breakerOpenMs(breakerKey)) > 0, "breaker to open");
    await settle(runtime.queue);

    const hitsBefore = receiver.hits;
    const probeEvent = await ingest(sc);
    await sleep(300);

    expect(receiver.hits).toBe(hitsBefore);
    expect(await attemptCount(probeEvent)).toBe(0);
    const counts = await runtime.queue.getJobCounts("delayed", "waiting", "active", "completed", "failed");
    expect(counts.delayed ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("the breaker recovers: after the open period a deferred event is delivered", async () => {
    receiver.status = 200;
    await sleep(31_000);
    const sc = await newScenario();
    const id = await ingest(sc);
    await untilStatus(id, "delivered", 20_000);
    expect(receiver.hits).toBeGreaterThan(0);
  }, 45_000);
});