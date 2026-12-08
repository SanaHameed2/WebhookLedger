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
