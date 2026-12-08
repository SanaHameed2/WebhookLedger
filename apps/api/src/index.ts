import { Redis } from "ioredis";
import { createPool, pingDb } from "@wl/db";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool({ connectionString: config.DATABASE_URL_APP, applicationName: "wl-api" });
  const redis = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect().catch(() => undefined); // readiness reports the failure; boot is not blocked

  const app = buildApp({
    logLevel: config.LOG_LEVEL,
    readinessChecks: {
      postgres: () => pingDb(pool),
      redis: async () => {
        if ((await redis.ping()) !== "PONG") throw new Error("bad ping");
      },
    },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down");
    await app.close(); // stop accepting, drain in-flight requests
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: config.API_HOST, port: config.API_PORT });
}

main().catch((err: unknown) => {
  // Logger not available yet if config is invalid; stderr is the only safe channel.
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
