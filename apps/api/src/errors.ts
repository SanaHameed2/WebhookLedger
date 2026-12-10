import type { ErrorCode } from "@wl/shared";

/** Expected, client-visible failure. Anything else that reaches the error handler is a 500 with a generic message. */
export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details: unknown;
  readonly retryAfterSec: number | undefined;

  constructor(statusCode: number, code: ErrorCode, message: string, details?: unknown, retryAfterSec?: number) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.retryAfterSec = retryAfterSec;
  }
}

export const unauthenticated = () => new ApiError(401, "unauthenticated", "Authentication required");
export const forbidden = () => new ApiError(403, "forbidden", "Insufficient permissions");
export const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found`);

export function pgCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined;
}
