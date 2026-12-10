import { z } from "zod";
import { ApiError } from "./errors.js";

/** Validates and returns typed data. Error details carry paths and messages only, never the submitted values. */
export function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new ApiError(
      400,
      "validation_error",
      "Request validation failed",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return r.data;
}

const uuid = z.string().uuid();

/** Malformed ids are reported as 404: no oracle about id shapes, and no Postgres cast errors. */
export function uuidParam(value: unknown, what: string): string {
  const r = uuid.safeParse(value);
  if (!r.success) throw new ApiError(404, "not_found", `${what} not found`);
  return r.data;
}
