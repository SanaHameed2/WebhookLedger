import { Redis } from "ioredis";
import { createPool, pingDb } from "@wl/db";
import { createKeyring } from "@wl/domain";
import { FailOpenLimiter, RedisFixedWindowLimiter } from "@wl/queue";
import { startWorker, type WorkerHandle } from "@wl/worker";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createServices } from "./services.js";

async function main(): Promise<void> {
  const config = loadConfig();

  let keyring;
  try {
    keyring = createKeyring(config.SECRETS_KEK_ACTIVE_ID, config.SECRETS_KEKS);
  } catch (e) {
    throw new Error(
      `${e instanceof Error ? e.message : "Invalid encryption key"}. Set SECRETS_KEK_V1 in .env, e.g. generate one with: ` +
        `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
    );
  }

  const pool = createPool({ connectionString: config.DATABASE_URL_APP, applicationName: "wl-api" });
  // enableOfflineQueue:false => commands fail fast while Redis is down instead of queueing (keeps ingest and /readyz snappy).
  const redis = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });

  const loggerHolder: { log?: ReturnType<typeof buildApp>["log"] } = {};
  let lastLimiterWarn = 0;
  const ingestLimiter = new FailOpenLimiter(new RedisFixedWindowLimiter(redis), (err) => {
    const now = Date.now();
    if (now - lastLimiterWarn < 30_000) return;
    lastLimiterWarn = now;
    loggerHolder.log?.warn({ dependency: "redis", err: err instanceof Error ? err.message : "unknown" }, "rate limiter unavailable: failing open");
  });

  const services = createServices({
    pool,
    keyring,
    production: config.NODE_ENV === "production",
    sessionTtlHours: config.SESSION_TTL_HOURS,
    allowedOrigins: config.WEB_ORIGINS,
    allowDevDestinations: config.ALLOW_DEV_DESTINATIONS,
    ingestLimiter,
    ingest: {
      toleranceSec: config.INGEST_TIMESTAMP_TOLERANCE_SEC,
      maxPendingPerTenant: config.INGEST_MAX_PENDING_PER_TENANT,
      tenantLimitPerMin: config.INGEST_TENANT_LIMIT_PER_MIN,
    },
  });

  const app = buildApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    services,
    readinessChecks: {
      postgres: () => pingDb(pool),
      redis: async () => {
        if ((await redis.ping()) !== "PONG") throw new Error("bad ping");
      },
    },
  });

  loggerHolder.log = app.log;

  // Without these handlers ioredis prints "Unhandled error event" on every retry and an
  // idle-client error from pg would crash the process.
  let lastRedisWarn = 0;
  redis.on("error", (err: NodeJS.ErrnoException) => {
    const now = Date.now();
    if (now - lastRedisWarn < 30_000) return; // at most one line per 30 s while Redis is down
    lastRedisWarn = now;
    app.log.warn({ dependency: "redis", code: err.code ?? err.name }, "redis connection error (retrying)");
  });
  redis.on("ready", () => app.log.info({ dependency: "redis" }, "redis connected"));
  pool.on("error", (err) => app.log.error({ dependency: "postgres", code: (err as NodeJS.ErrnoException).code }, "idle postgres client error"));

  void redis.connect().catch(() => undefined); // /readyz reports the failure; boot is not blocked

  let workerHandle: WorkerHandle | null = null;

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down");
    await app.close();
    if (workerHandle) {
      await workerHandle.stop();
    }
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: config.API_HOST, port: config.API_PORT });

  if (config.RUN_WORKER_INLINE) {
    workerHandle = await startWorker({ startHealthServer: false });
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});