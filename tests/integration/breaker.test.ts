import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createServices } from "../../apps/api/src/services.js";
import { DestinationBreaker, DestinationGate, RedisBreakerStore } from "../../apps/worker/src/delivery/gate.js";
import { createHttpDeliverer, type HttpDeliverer } from "../../apps/worker/src/delivery/http.js";
import { processDelivery, type DeliveryDeps, type DeliveryJob } from "../../apps/worker/src/delivery/processor.js";
import { silentLogger } from "../../apps/worker/src/silent-logger.js";
import { connectRedisOrNull } from "../../packages/queue/src/redis-limiter.js";
import type { AsyncLimiter } from "../../packages/queue/src/limiter.js";
import { MemoryFixedWindowLimiter } from "../../packages/queue/src/limiter.js";
import { createPool, type Pool } from "../../packages/db/src/index.js";
import { createKeyring, signRequest } from "../../packages/domain/src/index.js";
import { dbUrl, owner } from "./helpers.js";

const REDIS_URL = process.env["REDIS_URL"] ?? "redis://localhost:6379";
const probe = await connectRedisOrNull(REDIS_URL);
if (!probe) process.stderr.write("[breaker.test] Redis not reachable: skipping breaker tests\n");
type RedisClient = NonNullable<typeof probe>;

const PASSWORD = "correct-horse-battery-staple";
const V1 = "/api/v1";
const rand = () => randomBytes(4).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- destination ----------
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

// ---------- harness ----------
const keyring = createKeyring("v1", { v1: randomBytes(32).toString("base64") });
const receiver = new Receiver();
const httpClients: HttpDeliverer[] = [];
let o: pg.Pool;
let apiPool: Pool;
let workerPool: Pool;
let api: ReturnType<typeof buildApp>;
let redis: RedisClient;

interface Scenario { tenantId: string; sourceId: string; secret: string }

async function newScenario(overrides: Record<string, unknown> = {}): Promise<Scenario> {
  const reg = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email: `brk-${rand()}@example.test`, password: PASSWORD } });
  const c = reg.cookies[0];
  const headers = { cookie: `${c?.name}=${c?.value}`, "x-csrf-token": reg.json().data.csrf_token as string };
  const t = await api.inject({ method: "POST", url: `${V1}/tenants`, headers, payload: { name: "Breaker", slug: `brk-${rand()}` } });
  const tenantId = t.json().data.id as string;
  const s = await api.inject({
    method: "POST", url: `${V1}/tenants/${tenantId}/sources`, headers,
    payload: { name: "dest", destination_url: receiver.url, ...overrides },
  });
  expect(s.statusCode, s.body).toBe(201);
  return { tenantId, sourceId: s.json().data.id as string, secret: s.json().data.signing_secret as string };
}

/** Ingests a signed event and walks it to 'queued', as the relay would. */
async function queuedEvent(sc: Scenario): Promise<string> {
  const raw = JSON.stringify({ type: "invoice.paid", data: { id: rand() } });
  const key = `evt_${rand()}`;
  const res = await api.inject({
    method: "POST", url: `${V1}/ingest/${sc.sourceId}`,
    headers: { "content-type": "application/json", ...signRequest(sc.secret, String(Math.floor(Date.now() / 1000)), key, Buffer.from(raw)) },
    payload: raw,
  });
  expect(res.statusCode, res.body).toBe(202);
  const eventId = res.json().data.event_id as string;
  await o.query("UPDATE events SET status = 'queued' WHERE id = $1", [eventId]);
  return eventId;
}

const job = (eventId: string, tenantId: string, attemptNo: number): DeliveryJob => ({ eventId, tenantId, generation: 1, attemptNo });

const keyOf = (tenantId: string): string => `${tenantId}:${new URL(receiver.url).host}`;

const attemptCount = async (eventId: string): Promise<number> =>
  (await o.query("SELECT count(*)::int AS n FROM delivery_attempts WHERE event_id = $1", [eventId])).rows[0].n;

function makeGate(opts: { openMs: number; ratePerMin: number; limiter?: AsyncLimiter }) {
  const breaker = new DestinationBreaker(new RedisBreakerStore(redis), {
    threshold: 5, windowMs: 60_000, openMs: opts.openMs, jitterMs: 0, random: () => 0,
  });
  const gate = new DestinationGate(breaker, opts.limiter ?? new MemoryFixedWindowLimiter(), opts.ratePerMin, () => undefined);
  return { breaker, gate };
}

function depsFor(gate: DestinationGate): DeliveryDeps {
  const httpClient = createHttpDeliverer({ allowPrivateNetworks: true });
  httpClients.push(httpClient);
  return {
    pool: workerPool,
    keyring,
    http: httpClient,
    enqueue: async () => undefined,
    random: () => 0,
    now: Date.now,
    workerId: "worker-breaker-test",
    settings: { backoff: { baseMs: 20, capMs: 100, minMs: 5 }, leaseMs: 60_000 },
    log: silentLogger(),
    gate,
  };
}

/** Five retryable failures against a failing destination: returns the scenario with the breaker open. */
async function openBreaker(openMs: number) {
  receiver.status = 500;
  const sc = await newScenario({ max_attempts: 20 });
  const { breaker, gate } = makeGate({ openMs, ratePerMin: 100_000 });
  const deps = depsFor(gate);
  const eventId = await queuedEvent(sc);
  for (let n = 1; n <= 5; n++) {
    const r = await processDelivery(job(eventId, sc.tenantId, n), deps);
    expect(r.kind, `failing attempt ${n}`).toBe("retry");
  }
  return { sc, eventId, breaker, gate, deps, key: keyOf(sc.tenantId) };
}

beforeAll(async () => {
  o = owner();
  apiPool = createPool({ connectionString: dbUrl("DATABASE_URL_APP"), applicationName: "wl-breaker-api" });
  workerPool = createPool({ connectionString: dbUrl("DATABASE_URL_WORKER"), applicationName: "wl-breaker-worker" });
  api = buildApp({
    logLevel: "silent", readinessChecks: {},
    services: createServices({
      pool: apiPool, keyring, production: false, sessionTtlHours: 1, allowedOrigins: [],
      allowDevDestinations: true, limits: { registerPerIpMax: 10_000 },
    }),
  });
  await api.ready();
  await receiver.start();
  if (probe) redis = probe;
});

afterAll(async () => {
  for (const h of httpClients) await h.close().catch(() => undefined);
  await api.close();
  await receiver.stop();
  if (probe) await redis.quit().catch(() => undefined);
  await Promise.all([apiPool.end(), workerPool.end(), o.end()]);
});

describe.skipIf(!probe)("destination breaker and rate limit (Redis + Postgres)", () => {
  it("five retryable failures open the breaker for this destination only", async () => {
    const s = await openBreaker(30_000);
    expect(await s.breaker.openForMs(s.key)).toBeGreaterThan(0);
    expect((await s.gate.admit(s.key)).admitted).toBe(false);

    // Another tenant, same host: its own breaker key, so it is not affected.
    receiver.status = 200;
    const other = await newScenario();
    const otherEvent = await queuedEvent(other);
    const r = await processDelivery(job(otherEvent, other.tenantId, 1), s.deps);
    expect(r.kind).toBe("delivered");
  });

  it("a deferred job consumes no attempt: no new attempt row, no contact with the destination", async () => {
    const s = await openBreaker(30_000);
    const hitsBefore = receiver.hits;
    const attemptsBefore = await attemptCount(s.eventId);
    expect(attemptsBefore).toBe(5);

    const r = await processDelivery(job(s.eventId, s.sc.tenantId, 6), s.deps);
    if (r.kind !== "deferred") throw new Error(`expected deferred, got ${r.kind}`);
    expect(r.delayMs).toBeGreaterThan(0);

    expect(receiver.hits).toBe(hitsBefore);
    expect(await attemptCount(s.eventId)).toBe(attemptsBefore);
    const ev = await o.query("SELECT status, attempt_count FROM events WHERE id = $1", [s.eventId]);
    expect(ev.rows[0]).toMatchObject({ status: "retrying", attempt_count: 5 });
  });

  it("recovery: once the open period passes, the destination is contacted again and the job delivers", async () => {
    const s = await openBreaker(300);
    expect((await s.gate.admit(s.key)).admitted).toBe(false);

    await sleep(400);
    receiver.status = 200;
    expect((await s.gate.admit(s.key)).admitted).toBe(true);
    const r = await processDelivery(job(s.eventId, s.sc.tenantId, 6), s.deps);
    expect(r.kind).toBe("delivered");
    expect((await o.query("SELECT status FROM events WHERE id = $1", [s.eventId])).rows[0]).toMatchObject({ status: "delivered" });
  });

  it("rate limit: deliveries beyond the per-destination budget are deferred without contacting the destination", async () => {
    receiver.status = 200;
    const sc = await newScenario();
    const { gate } = makeGate({ openMs: 30_000, ratePerMin: 2 });
    const deps = depsFor(gate);

    const ids = [await queuedEvent(sc), await queuedEvent(sc), await queuedEvent(sc)];
    const results = [];
    for (const id of ids) results.push(await processDelivery(job(id, sc.tenantId, 1), deps));

    expect(results.map((r) => r.kind)).toEqual(["delivered", "delivered", "deferred"]);
    const deferred = results[2];
    if (!deferred || deferred.kind !== "deferred") throw new Error("third delivery should be deferred");
    expect(deferred.delayMs).toBeGreaterThan(0);
    expect(receiver.hits).toBeGreaterThanOrEqual(2);
    expect(await attemptCount(ids[2] as string)).toBe(0);
  });
});