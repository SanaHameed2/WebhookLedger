import { pino } from "pino";
import { createPool, pingDb } from "@wl/db";
import { keyringFromEnv } from "@wl/domain";
import { loadConfig } from "./config.js";
import { createHealthServer } from "./health.js";
import { createBullRedis } from "./redis.js";
import { checkEvictionPolicy } from "./redis-policy.js";
import { createRuntime } from "./runtime.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const log = pino({ level: config.LOG_LEVEL, base: { service: "worker" } });

  let keyring;
  try {
    keyring = keyringFromEnv(process.env, config.SECRETS_KEK_ACTIVE_ID);
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : "Invalid encryption key"}. The worker needs the same SECRETS_KEK_* values as the API to sign deliveries.`);
  }

  const pool = createPool({ connectionString: config.DATABASE_URL_WORKER, applicationName: "wl-worker" });
  const redis = createBullRedis(config.REDIS_URL);

  let lastRedisWarn = 0;
  redis.on("error", (err: NodeJS.ErrnoException) => {
    const now = Date.now();
    if (now - lastRedisWarn < 30_000) return; // at most one line per 30 s while Redis is down
    lastRedisWarn = now;
    log.warn({ dependency: "redis", code: err.code ?? err.name }, "redis connection error (retrying)");
  });
  redis.on("ready", () => log.info({ dependency: "redis" }, "redis connected"));
  pool.on("error", (err) => log.error({ dependency: "postgres", code: (err as NodeJS.ErrnoException).code }, "idle postgres client error"));

  const policy = await checkEvictionPolicy(redis).catch(() => null);
  if (policy && !policy.ok) {
    log.error({ policy: policy.policy }, policy.message);
    if (config.NODE_ENV === "production") throw new Error(policy.message);
  } else if (policy) {
    log.info({ policy: policy.policy }, policy.message);
  }

  const runtime = createRuntime({
    pool,
    redis,
    keyring,
    log,
    settings: { backoff: { baseMs: config.BACKOFF_BASE_MS, capMs: config.BACKOFF_CAP_MS, minMs: config.BACKOFF_MIN_MS }, leaseMs: config.DELIVERY_LEASE_MS },
    concurrency: config.WORKER_CONCURRENCY,
    allowPrivateNetworks: config.ALLOW_DEV_DESTINATIONS,
    relayIntervalMs: config.RELAY_INTERVAL_MS,
    relayBatchSize: config.RELAY_BATCH_SIZE,
  });
  runtime.start();

  const health = createHealthServer({
    postgres: () => pingDb(pool),
    redis: async () => {
      if ((await redis.ping()) !== "PONG") throw new Error("bad ping");
    },
  });
  health.listen(config.WORKER_HEALTH_PORT, () => log.info({ port: config.WORKER_HEALTH_PORT }, "worker health server up"));
  log.info({ concurrency: config.WORKER_CONCURRENCY }, "worker started: outbox relay and delivery processor running");

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutting down");
    health.close();
    await runtime.stop(); // stop the relay, let in-flight deliveries finish
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
