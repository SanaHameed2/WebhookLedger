import { ApiError } from "./errors.js";

export interface Cursor {
  t: string;
  id: string;
}

const PG_TIMESTAMPTZ_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidTimestamp(raw: string): boolean {
  if (!PG_TIMESTAMPTZ_RE.test(raw)) return false;
  const normalized = raw
    .replace(" ", "T")
    .replace(/([+-]\d{2})$/, "$1:00")
    .replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  return !Number.isNaN(Date.parse(normalized));
}

export function encodeCursor(t: string, id: string): string {
  if (!isValidTimestamp(t) || !UUID_RE.test(id)) {
    throw new ApiError(400, "validation_error", "Invalid cursor");
  }
  return Buffer.from(JSON.stringify({ t, id }), "utf8").toString("base64url");
}

export function decodeCursor(raw: string): Cursor {
  if (!raw || raw.length > 300) {
    throw new ApiError(400, "validation_error", "Invalid cursor");
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const keys = Object.keys(parsed);
    if (
      keys.length !== 2 ||
      typeof parsed["t"] !== "string" ||
      typeof parsed["id"] !== "string"
    ) {
      throw new Error("shape");
    }
    const t = parsed["t"];
    const id = parsed["id"];
    if (!isValidTimestamp(t) || !UUID_RE.test(id)) {
      throw new Error("values");
    }
    return { t, id };
  } catch {
    throw new ApiError(400, "validation_error", "Invalid cursor");
  }
}