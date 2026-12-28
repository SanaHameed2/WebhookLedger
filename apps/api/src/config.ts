import { z } from "zod";

const csv = z
  .string()
  .default("")
  .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    API_HOST: z.string().default("0.0.0.0"),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    DATABASE_URL_APP: z.string().url(),
    REDIS_URL: z.string().url(),
    WEB_ORIGINS: csv,
    SENTRY_DSN: z.string().url().optional().or(z.literal("").transform(() => undefined)),
    SECRETS_KEK_ACTIVE_ID: z.string().min(1).default("v1"),
    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
    INGEST_TIMESTAMP_TOLERANCE_SEC: z.coerce.number().int().min(30).max(3600).default(300),
    INGEST_MAX_PENDING_PER_TENANT: z.coerce.number().int().min(1).default(50_000),
    INGEST_TENANT_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(6_000),
    /** Set true only behind a trusted reverse proxy, otherwise req.ip (rate limits, audit) is spoofable. */
    TRUST_PROXY: flag,
    /** Development convenience: allow http:// and private destination URLs. Refused in production. */
    ALLOW_DEV_DESTINATIONS: flag,
    /** Run BullMQ worker + outbox relay inline inside the API process (for single-service free tiers). */
    RUN_WORKER_INLINE: flag,
  })
  .superRefine((v, ctx) => {
    if (v.NODE_ENV === "production" && v.ALLOW_DEV_DESTINATIONS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ALLOW_DEV_DESTINATIONS"], message: "must be false in production" });
    }
  });

export type ApiConfig = z.infer<typeof schema> & {
  /** key id -> base64 key, collected from SECRETS_KEK_<ID> variables (empty values ignored). */
  SECRETS_KEKS: Record<string, string>;
};

function collectKeks(env: NodeJS.ProcessEnv): Record<string, string> {
  const keks: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const m = /^SECRETS_KEK_(.+)$/.exec(name);
    if (!m || m[1] === "ACTIVE_ID" || !value) continue;
    keks[(m[1] ?? "").toLowerCase()] = value;
  }
  return keks;
}

/** Fails fast at boot with a readable message; never echoes values (they may be credentials). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid API configuration: ${problems}`);
  }
  return { ...parsed.data, SECRETS_KEKS: collectKeks(env) };
}