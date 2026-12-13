import { z } from "zod";

const flag = z.enum(["true", "false"]).default("false").transform((v) => v === "true");
const int = (def: number, min: number, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def);

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    DATABASE_URL_WORKER: z.string().url(),
    REDIS_URL: z.string().url(),
    WORKER_HEALTH_PORT: int(3001, 1, 65535),
    SECRETS_KEK_ACTIVE_ID: z.string().min(1).default("v1"),
    WORKER_CONCURRENCY: int(10, 1, 200),
    DELIVERY_LEASE_MS: int(120_000, 30_000),
    BACKOFF_BASE_MS: int(10_000, 10),
    BACKOFF_CAP_MS: int(3_600_000, 100),
    BACKOFF_MIN_MS: int(1_000, 1),
    RELAY_INTERVAL_MS: int(500, 50),
    RELAY_BATCH_SIZE: int(50, 1, 500),
    /** Development only: allow http:// and private destinations. Refused in production. */
    ALLOW_DEV_DESTINATIONS: flag,
  })
  .superRefine((v, ctx) => {
    if (v.NODE_ENV === "production" && v.ALLOW_DEV_DESTINATIONS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ALLOW_DEV_DESTINATIONS"], message: "must be false in production" });
    }
  });
export type WorkerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid worker configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}
