import { z } from "zod";

export const TenantRole = z.enum(["admin", "operator", "viewer"]);
export type TenantRole = z.infer<typeof TenantRole>;

export const EventStatus = z.enum(["received", "queued", "processing", "retrying", "delivered", "dead"]);
export type EventStatus = z.infer<typeof EventStatus>;

/** Success envelope. `meta` carries pagination cursors etc. */
export interface ApiSuccess<T, M = Record<string, unknown>> {
  data: T;
  meta?: M;
}

export const ErrorCode = z.enum([
  "validation_error",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "idempotency_conflict",
  "payload_too_large",
  "rate_limited",
  "unavailable",
  "internal_error",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    request_id: string;
    details?: unknown;
  };
}

export const HealthResponse = z.object({
  status: z.enum(["ok", "degraded"]),
  checks: z.record(z.enum(["ok", "fail"])).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

// ---------- request contracts (shared by API validation and the dashboard) ----------
export const Email = z.string().trim().toLowerCase().email().max(254);
export const Password = z.string().min(12, "Use at least 12 characters").max(128);
export const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "Lowercase letters, digits and dashes; 2-63 characters");
export const Name = z.string().trim().min(1).max(120);

export const RegisterBody = z.object({ email: Email, password: Password, display_name: Name.optional() }).strict();
export const LoginBody = z.object({ email: Email, password: z.string().min(1).max(128) }).strict();

export const CreateTenantBody = z.object({ name: Name, slug: Slug }).strict();
export const UpdateTenantBody = z
  .object({ name: Name, payload_retention_days: z.number().int().min(1).max(365) })
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, "Provide at least one field");

export const AddMemberBody = z.object({ email: Email, role: TenantRole }).strict();
export const UpdateMemberBody = z.object({ role: TenantRole }).strict();

export const SourceStatus = z.enum(["active", "paused", "disabled"]);
export type SourceStatus = z.infer<typeof SourceStatus>;

const sourceFields = {
  name: Name,
  destination_url: z.string().min(1).max(2048),
  max_attempts: z.number().int().min(1).max(20),
  timeout_ms: z.number().int().min(1000).max(30000),
  rate_limit_per_min: z.number().int().min(1).max(100000),
  max_payload_bytes: z.number().int().min(1024).max(1048576),
};
export const CreateSourceBody = z
  .object({ ...sourceFields, max_attempts: sourceFields.max_attempts.optional(), timeout_ms: sourceFields.timeout_ms.optional(),
            rate_limit_per_min: sourceFields.rate_limit_per_min.optional(), max_payload_bytes: sourceFields.max_payload_bytes.optional() })
  .strict();
export const UpdateSourceBody = z
  .object({ ...sourceFields, status: SourceStatus })
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, "Provide at least one field");

export const RotateSecretBody = z.object({ overlap_hours: z.number().int().min(0).max(168).default(24) }).strict();

// ---------- M5a: events, replay, stats, audit filters ----------

export const AuditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(300).optional(),
  action: z.string().trim().min(1).max(100).optional(),
  resource_id: z.string().uuid().optional(),
});

// from/to require an explicit offset (e.g. Z or +05:30) to avoid guessing timezones.
// Query params are NOT strict; unknown params are stripped.
export const EventListQuery = z
  .object({
    status: EventStatus.optional(),
    source_id: z.string().uuid().optional(),
    // event id (uuid), exact idempotency key, or exact event type
    q: z.string().trim().min(1).max(255).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(300).optional(),
  })
  .refine(
    (q) => q.from === undefined || q.to === undefined || Date.parse(q.from) < Date.parse(q.to),
    { message: "from must be earlier than to", path: ["from"] },
  );

// Empty body is allowed (parsed as {}).
export const ReplayBody = z.object({ confirm_delivered: z.boolean().default(false) }).strict();

// Only mapped server constants reach SQL.
export const StatsQuery = z.object({ window: z.enum(["24h", "7d"]).default("24h") });

// ---------- ingest envelope (the signed request body) ----------
export const IngestEnvelope = z
  .object({
    type: z.string().regex(/^[A-Za-z0-9._:-]{1,255}$/, "1-255 characters: letters, digits, . _ : -"),
    data: z.record(z.string(), z.unknown()),
    sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type IngestEnvelope = z.infer<typeof IngestEnvelope>;
