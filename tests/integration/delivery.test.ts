import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { connectRedisOrNull } from "../../apps/api/src/security/redis-limiter.js";
import { createServices } from "../../apps/api/src/services.js";
import { processDelivery } from "../../apps/worker/src/delivery/processor.js";
import { createBullRedis } from "../../apps/worker/src/redis.js";
import { relayOnce } from "../../apps/worker/src/relay.js";
import { createRuntime, type Runtime } from "../../apps/worker/src/runtime.js";
import { silentLogger } from "../../apps/worker/src/silent-logger.js";
import { createPool } from "../../packages/db/src/index.js";
import { createKeyring, signRequest, verifySignature } from "../../packages/domain/src/index.js";
import { dbUrl, owner } from "./helpers.js";

const REDIS_URL = process.env["REDIS_URL"] ?? "redis://localhost:6379";
const probe = await connectRedisOrNull(REDIS_URL);
if (probe) await probe.quit();
else process.stderr.write("[delivery.test] Redis not reachable: skipping delivery tests\n");

const PASSWORD = "correct-horse-battery-staple";
const V1 = "/api/v1";
const rand = () => randomBytes(4).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- in-process destination ----------
interface Hit { headers: http.IncomingHttpHeaders; body: string }
interface Step { status?: number; delayMs?: number; headers?: Record<string, string> }

class Receiver {
  hits: Hit[] = [];
  script: Step[] = [];
  fallback: Step = { status: 200 };
  url = "";
  private server: http.Server;

  constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        this.hits.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        const step = this.script.shift() ?? this.fallback;
        const respond = () => {
          try {
            res.writeHead(step.status ?? 200, { "content-type": "text/plain", ...(step.headers ?? {}) }).end(step.status && step.status >= 400 ? "destination says no" : "ok");
          } catch { /* client already gone (timeout test) */ }
        };
        if (step.delayMs) setTimeout(respond, step.delayMs); else respond();
      });
    });
  }
  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/hook`;
  }
  reset(): void { this.hits = []; this.script = []; this.fallback = { status: 200 }; }
  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise<void>((r) => this.server.close(() => r())); }
}

async function waitFor<T>(fn: () => Promise<T | false | undefined>, label: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

// ---------- harness ----------
const keyring = createKeyring("v1", { v1: randomBytes(32).toString("base64") });
const receiver = new Receiver();
const mainTenants: string[] = [];
let o: pg.Pool;
let apiPool: ReturnType<typeof createPool>;
let workerPool: ReturnType<typeof createPool>;
let api: ReturnType<typeof buildApp>;
let main: Runtime;
const extra: Runtime[] = [];

const FAST = { backoff: { baseMs: 20, capMs: 100, minMs: 5 }, leaseMs: 60_000 };

function makeRuntime(tenants: string[], allowPrivateNetworks: boolean): Runtime {
  const rt = createRuntime({
    pool: workerPool, redis: createBullRedis(REDIS_URL), keyring, log: silentLogger(), settings: FAST, concurrency: 5,
    queueName: `deliveries-test-${rand()}`, allowPrivateNetworks, relayIntervalMs: 100, relayBatchSize: 50, tenantIds: tenants,
  });
  extra.push(rt);
  return rt;
}

interface Scenario { tenantId: string; sourceId: string; secret: string; admin: { cookie: string; csrf: string } }

async function newScenario(overrides: Record<string, unknown> = {}, register = true): Promise<Scenario> {
  const reg = await api.inject({ method: "POST", url: `${V1}/auth/register`, payload: { email: `del-${rand()}@example.test`, password: PASSWORD } });
  const c = reg.cookies[0];
  const admin = { cookie: `${c?.name}=${c?.value}`, csrf: reg.json().data.csrf_token as string };
  const headers = { cookie: admin.cookie, "x-csrf-token": admin.csrf };
  const t = await api.inject({ method: "POST", url: `${V1}/tenants`, headers, payload: { name: "Delivery", slug: `del-${rand()}` } });
  const tenantId = t.json().data.id as string;
  const s = await api.inject({ method: "POST", url: `${V1}/tenants/${tenantId}/sources`, headers, payload: { name: "dest", destination_url: receiver.url, ...overrides } });
  expect(s.statusCode, s.body).toBe(201);
  if (register) mainTenants.push(tenantId);
  return { tenantId, sourceId: s.json().data.id, secret: s.json().data.signing_secret, admin };
}

async function ingest(sc: Scenario, envelope: Record<string, unknown> = { type: "invoice.paid", data: { id: rand() } }): Promise<{ eventId: string; envelope: Record<string, unknown> }> {
  const raw = JSON.stringify(envelope);
  const key = `evt_${rand()}`;
  const res = await api.inject({
    method: "POST", url: `${V1}/ingest/${sc.sourceId}`,
    headers: { "content-type": "application/json", ...signRequest(sc.secret, String(Math.floor(Date.now() / 1000)), key, Buffer.from(raw)) },
    payload: raw,
  });
  expect(res.statusCode, res.body).toBe(202);
  return { eventId: res.json().data.event_id as string, envelope };
}

const eventRow = async (id: string) =>
  (await o.query("SELECT status, attempt_count, delivery_generation, last_error_class, delivered_at, dead_at FROM events WHERE id = $1", [id])).rows[0];
const attemptsOf = async (id: string) =>
  (await o.query("SELECT attempt_no, delivery_generation, trigger, outcome, http_status, error_class, worker_id FROM delivery_attempts WHERE event_id = $1 ORDER BY attempt_no", [id])).rows;
const untilStatus = async (id: string, status: string, rt: Runtime = main) => {
  try {
    return await waitFor(
      async () => { const r = await eventRow(id); return r?.status === status ? r : false; },
      `event ${id} to be ${status}`,
    );
  } catch (e) {
    const counts = await rt.queue.getJobCounts("waiting", "active", "delayed", "failed", "completed").catch((err: unknown) => String(err));
    const job = await rt.queue.getJob(`${id}_1_1`).catch((err: unknown) => String(err));
    const client = await rt.queue.client;
    const stream = await (client as unknown as { xrevrange: (...args: unknown[]) => Promise<unknown> })
      .xrevrange(`bull:${rt.queue.name}:events`, "+", "-", "COUNT", 25)
      .catch((err: unknown) => String(err));
    throw new Error(
      `${(e as Error).message}\n  queue: ${rt.queue.name}\n  event: ${JSON.stringify(await eventRow(id))}\n  attempts: ${JSON.stringify(await attemptsOf(id))}\n  counts: ${JSON.stringify(counts)}\n  job_1_1: ${JSON.stringify(job && typeof job === "object" ? { id: job.id, opts: job.opts, attemptsMade: job.attemptsMade, failedReason: job.failedReason } : job)}\n  stream: ${JSON.stringify(stream)}`,
    );
  }
};

describe.skipIf(!probe)("delivery pipeline (Postgres + BullMQ + Redis + HTTP receiver)", () => {
  beforeAll(async () => {
    await receiver.start();
    o = owner();
    apiPool = createPool({ connectionString: dbUrl("DATABASE_URL_APP"), applicationName: "wl-delivery-test-api" });
    workerPool = createPool({ connectionString: dbUrl("DATABASE_URL_WORKER"), applicationName: "wl-delivery-test-worker" });
    api = buildApp({
      logLevel: "silent", readinessChecks: {},
      services: createServices({ pool: apiPool, keyring, production: false, sessionTtlHours: 1, allowedOrigins: [], allowDevDestinations: true, limits: { registerPerIpMax: 10_000 } }),
    });
    await api.ready();
    main = makeRuntime(mainTenants, true);
    main.start();
  });

  afterAll(async () => {
    for (const rt of extra) {
      await rt.queue.obliterate({ force: true }).catch(() => undefined);
      await rt.stop().catch(() => undefined);
    }
    await api.close();
    await Promise.all([apiPool.end(), workerPool.end(), o.end()]);
    await receiver.stop();
  });

  it("delivers a signed webhook end to end and records exactly one successful attempt", async () => {
    receiver.reset();
    const sc = await newScenario();
    const { eventId, envelope } = await ingest(sc, { type: "invoice.paid", data: { id: "inv_1", amount: 4200 }, sequence: 42 });
    await untilStatus(eventId, "delivered");

    expect(receiver.hits.length).toBe(1);
    const hit = receiver.hits[0] as Hit;
    // The destination can verify the delivery with the secret it was given: same protocol as ingest.
    expect(verifySignature([sc.secret], String(hit.headers["x-ledger-timestamp"]), String(hit.headers["idempotency-key"]), Buffer.from(hit.body), String(hit.headers["x-ledger-signature"]))).toBe(true);
    expect(hit.headers["idempotency-key"]).toBe(eventId);
    expect(hit.headers["x-ledger-event-id"]).toBe(eventId);
    expect(hit.headers["x-ledger-event-type"]).toBe("invoice.paid");
    expect(hit.headers["x-ledger-delivery-attempt"]).toBe("1");
    expect(hit.headers["x-ledger-sequence"]).toBe("42"); // ordering metadata is passed through, not enforced
    expect(String(hit.headers["x-ledger-source-timestamp"])).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(JSON.parse(hit.body)).toEqual(envelope);
    expect(JSON.stringify(hit.headers)).not.toContain(sc.secret); // the secret itself never travels

    const rows = await attemptsOf(eventId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempt_no: 1, delivery_generation: 1, trigger: "auto", outcome: "success", http_status: 200 });
    expect(String(rows[0].worker_id)).toMatch(/^worker-/);
    const outbox = await o.query("SELECT published_at FROM outbox_events WHERE aggregate_id = $1", [eventId]);
    expect(outbox.rows[0].published_at).not.toBeNull();
  });

  it("retries transient failures with backoff until the destination recovers", async () => {
    receiver.reset();
    receiver.script = [{ status: 500 }, { status: 503 }];
    const sc = await newScenario();
    const { eventId } = await ingest(sc);
    const row = await untilStatus(eventId, "delivered");
    expect(row.attempt_count).toBe(3);
    const rows = await attemptsOf(eventId);
    expect(rows.map((r) => [r.attempt_no, r.http_status, r.outcome])).toEqual([[1, 500, "http_error"], [2, 503, "http_error"], [3, 200, "success"]]);
    expect(rows[0].error_class).toBe("http_5xx");
    expect(receiver.hits).toHaveLength(3);
    expect(receiver.hits.map((h) => h.headers["x-ledger-delivery-attempt"])).toEqual(["1", "2", "3"]);
  });

  it("dead-letters after max_attempts, audits it, and stops calling the destination", async () => {
    receiver.reset();
    receiver.fallback = { status: 500 };
    const sc = await newScenario({ max_attempts: 3 });
    const { eventId } = await ingest(sc);
    const row = await untilStatus(eventId, "dead");
    expect(row.last_error_class).toBe("http_5xx");
    expect(row.dead_at).not.toBeNull();
    expect((await attemptsOf(eventId)).map((r) => r.attempt_no)).toEqual([1, 2, 3]);
    const audit = await o.query("SELECT actor_type, metadata FROM audit_logs WHERE resource_id = $1 AND action = 'event.dead_lettered'", [eventId]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ actor_type: "system", metadata: { error_class: "http_5xx", attempts: 3, generation: 1 } });
    await sleep(500);
    expect(receiver.hits).toHaveLength(3); // no further attempts once dead
  });

  it("does not retry permanent failures (4xx): dead after exactly one attempt", async () => {
    receiver.reset();
    receiver.fallback = { status: 400 };
    const sc = await newScenario();
    const { eventId } = await ingest(sc);
    const row = await untilStatus(eventId, "dead");
    expect(row.last_error_class).toBe("http_4xx");
    expect(await attemptsOf(eventId)).toHaveLength(1);
    expect(receiver.hits).toHaveLength(1);
  });

  it("treats 429 as retryable and records its error class", async () => {
    receiver.reset();
    receiver.script = [{ status: 429, headers: { "retry-after": "0" } }];
    const sc = await newScenario();
    const { eventId } = await ingest(sc);
    await untilStatus(eventId, "delivered");
    const rows = await attemptsOf(eventId);
    expect(rows.map((r) => [r.http_status, r.error_class])).toEqual([[429, "http_429"], [200, null]]);
  });

  it("times out a slow destination, records it, and succeeds on the retry", async () => {
    receiver.reset();
    receiver.script = [{ status: 200, delayMs: 2500 }];
    const sc = await newScenario({ timeout_ms: 1000 });
    const { eventId } = await ingest(sc);
    await untilStatus(eventId, "delivered");
    const rows = await attemptsOf(eventId);
    expect(rows[0]).toMatchObject({ outcome: "timeout", error_class: "timeout", http_status: null });
    expect(rows[1]).toMatchObject({ outcome: "success" });
  });

  it("blocks internal destinations at delivery time (SSRF) without ever contacting them", async () => {
    receiver.reset();
    const strictTenants: string[] = [];
    const strict = makeRuntime(strictTenants, false); // production-like: private networks NOT allowed
    strict.start();
    const sc = await newScenario({}, false);
    strictTenants.push(sc.tenantId);
    // Simulate a destination that became internal after configuration (stale row, DNS change, direct DB write).
    await o.query("UPDATE event_sources SET destination_url = 'https://10.0.0.5/hook' WHERE id = $1", [sc.sourceId]);
    const { eventId } = await ingest(sc);
    const row = await untilStatus(eventId, "dead", strict);
    expect(row.last_error_class).toBe("ssrf_blocked");
    const rows = await attemptsOf(eventId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "ssrf_blocked", error_class: "ssrf_blocked" });
    expect(receiver.hits).toHaveLength(0);
  });

  it("dead-letters events whose source was deleted before delivery", async () => {
    receiver.reset();
    const sc = await newScenario({}, false); // not yet visible to the relay
    const { eventId } = await ingest(sc);
    const del = await api.inject({ method: "DELETE", url: `${V1}/tenants/${sc.tenantId}/sources/${sc.sourceId}`, headers: { cookie: sc.admin.cookie, "x-csrf-token": sc.admin.csrf } });
    expect(del.statusCode).toBe(204);
    mainTenants.push(sc.tenantId);
    const row = await untilStatus(eventId, "dead");
    expect(row.last_error_class).toBe("source_unavailable");
    expect(receiver.hits).toHaveLength(0);
  });

  it("is an idempotent consumer: two workers racing on the same attempt deliver exactly once", async () => {
    receiver.reset();
    const sc = await newScenario({}, false); // keep the background relay away from this event
    const { eventId } = await ingest(sc);
    await o.query("UPDATE events SET status = 'queued' WHERE id = $1", [eventId]); // what the relay would have done
    const job = { eventId, tenantId: sc.tenantId, generation: 1, attemptNo: 1 };
    const results = await Promise.all([processDelivery(job, main.deps), processDelivery(job, main.deps), processDelivery(job, main.deps)]);
    expect(results.map((r) => r.kind).sort()).toEqual(["delivered", "stale", "stale"]);
    expect(receiver.hits).toHaveLength(1);
    expect(await attemptsOf(eventId)).toHaveLength(1);
    // a late duplicate of an already-completed attempt is also ignored
    expect((await processDelivery(job, main.deps)).kind).toBe("stale");
    expect(receiver.hits).toHaveLength(1);
  });

  it("replay: a new delivery generation delivers again and is labelled as a replay", async () => {
    receiver.reset();
    const sc = await newScenario();
    const { eventId } = await ingest(sc);
    await untilStatus(eventId, "delivered");
    // What the replay endpoint (M5) will do in one transaction.
    await o.query("UPDATE events SET status = 'queued', delivery_generation = 2 WHERE id = $1", [eventId]);
    await o.query("INSERT INTO outbox_events (tenant_id, aggregate_id, generation) VALUES ($1, $2, 2)", [sc.tenantId, eventId]);
    await waitFor(async () => (await attemptsOf(eventId)).length === 2, "second attempt");
    await untilStatus(eventId, "delivered");
    const rows = await attemptsOf(eventId);
    expect(rows.map((r) => [r.attempt_no, r.delivery_generation, r.trigger])).toEqual([[1, 1, "auto"], [2, 2, "replay"]]);
    expect(receiver.hits).toHaveLength(2);
  });

  it("concurrent relays publish every outbox row once (SKIP LOCKED) and the destination sees one delivery", async () => {
    receiver.reset();
    const sc = await newScenario();
    const { eventId } = await ingest(sc);
    const published = await Promise.all([main.relay(), main.relay(), main.relay()]);
    expect(published.reduce((a, b) => a + b, 0) <= 1).toBe(true);
    await untilStatus(eventId, "delivered");
    await sleep(400);
    expect(receiver.hits).toHaveLength(1);
    const outbox = await o.query("SELECT publish_attempts FROM outbox_events WHERE aggregate_id = $1", [eventId]);
    expect(outbox.rows[0].publish_attempts).toBe(1);
  });

  it("relay ordering: a worker that picks the job up instantly still finds the event queued", async () => {
    receiver.reset();
    const sc = await newScenario({}, false);
    const { eventId } = await ingest(sc);
    const results: string[] = [];
    // The worst case for the race: the job is processed inside enqueue(), before the relay returns.
    const published = await relayOnce(
      { pool: workerPool, log: silentLogger(), enqueue: async (job) => { results.push((await processDelivery(job, main.deps)).kind); } },
      { tenantIds: [sc.tenantId] },
    );
    expect(published).toBe(1);
    expect(results).toEqual(["delivered"]);
    expect(receiver.hits).toHaveLength(1);
    expect((await eventRow(eventId)).status).toBe("delivered");
  });
});