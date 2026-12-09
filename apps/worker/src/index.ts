import { Redis } from "ioredis";
import { pino } from "pino";
import { createPool, pingDb } from "@wl/db";
import { loadConfig } from "./config.js";
import { createHealthServer } from "./health.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const log = pino({ level: config.LOG_LEVEL, base: { service: "worker" } });

  const pool = createPool({ connectionString: config.DATABASE_URL_WORKER, applicationName: "wl-worker" });
  // BullMQ requires maxRetriesPerRequest: null on its connections (used from M4).
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: true });

  let lastRedisWarn = 0;
  redis.on("error", (err: NodeJS.ErrnoException) => {
    const now = Date.now();
    if (now - lastRedisWarn < 30_000) return;
    lastRedisWarn = now;
    log.warn({ dependency: "redis", code: err.code ?? err.name }, "redis connection error (retrying)");
  });
  redis.on("ready", () => log.info({ dependency: "redis" }, "redis connected"));
  pool.on("error", (err) => log.error({ dependency: "postgres", code: (err as NodeJS.ErrnoException).code }, "idle postgres client error"));
  void redis.connect().catch(() => undefined);

  const health = createHealthServer({
    postgres: () => pingDb(pool),
    redis: async () => {
      if ((await redis.ping()) !== "PONG") throw new Error("bad ping");
    },
  });
  health.listen(config.WORKER_HEALTH_PORT, () => log.info({ port: config.WORKER_HEALTH_PORT }, "worker health server up"));

  // M4: outbox relay, BullMQ delivery processor, lease reaper, reconciler start here.
  log.info("worker started (no processors registered yet; implemented in M4)");

  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, "shutting down");
    health.close();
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