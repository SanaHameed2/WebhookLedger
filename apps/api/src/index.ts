import { Redis } from "ioredis";
import { createPool, pingDb } from "@wl/db";
import { createKeyring } from "@wl/domain";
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
  const redis = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });

  const services = createServices({
    pool,
    keyring,
    production: config.NODE_ENV === "production",
    sessionTtlHours: config.SESSION_TTL_HOURS,
    allowedOrigins: config.WEB_ORIGINS,
    allowDevDestinations: config.ALLOW_DEV_DESTINATIONS,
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

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down");
    await app.close();
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: config.API_HOST, port: config.API_PORT });
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
