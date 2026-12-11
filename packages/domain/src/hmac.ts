import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook signing protocol, version "v1".
 *
 *   signature = HMAC-SHA256(secret, `${timestamp}.${idempotencyKey}.${rawBody}`)   (hex)
 *   header    = "X-Ledger-Signature: v1=<hex>[,v1=<hex>...]"   (several values allow sender-side rotation)
 *
 * Verification happens on the RAW request bytes, before any JSON parsing, and compares in constant time.
 * Timestamp and idempotency key are part of the signed material, so neither can be altered or replayed
 * under a different key without invalidating the signature.
 *
 * The encoding is injective ONLY because the timestamp is digits and the idempotency key may not contain
 * "." : the first two dots always delimit the fields. Without that rule (key "a.b" + body "c") and
 * (key "a" + body "b.c") would share one signature. See IDEMPOTENCY_KEY.
 */
export const SIGNATURE_VERSION = "v1";
export const MAX_SIGNATURES = 4;

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const TIMESTAMP = /^[0-9]{1,12}$/;

/** Allowed idempotency keys: 1-255 chars, URL-safe, and NO "." (protocol requirement, see above). */
export const IDEMPOTENCY_KEY = /^[A-Za-z0-9_:~+=/@-]{1,255}$/;

export function computeSignature(secret: string, timestamp: string, idempotencyKey: string, rawBody: Uint8Array): string {
  if (!TIMESTAMP.test(timestamp) || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new RangeError("timestamp must be digits and idempotency key must match IDEMPOTENCY_KEY");
  }
  return createHmac("sha256", secret)
    .update(`${timestamp}.${idempotencyKey}.`)
    .update(rawBody)
    .digest("hex");
}

/** Headers a sender must attach. Used by tests and by documentation examples. */
export function signRequest(secret: string, timestamp: string, idempotencyKey: string, rawBody: Uint8Array): Record<string, string> {
  return {
    "x-ledger-timestamp": timestamp,
    "idempotency-key": idempotencyKey,
    "x-ledger-signature": `${SIGNATURE_VERSION}=${computeSignature(secret, timestamp, idempotencyKey, rawBody)}`,
  };
}

/** Extracts well-formed v1 signatures (at most MAX_SIGNATURES). Unknown versions and malformed values are ignored. */
export function parseSignatureHeader(header: string | undefined): Buffer[] {
  if (!header || header.length > 1024) return [];
  const out: Buffer[] = [];
  for (const part of header.split(",")) {
    const [version, value] = part.trim().split("=", 2);
    if (version !== SIGNATURE_VERSION || value === undefined || !HEX_SHA256.test(value)) continue;
    out.push(Buffer.from(value, "hex"));
    if (out.length === MAX_SIGNATURES) break;
  }
  return out;
}

/**
 * True when any provided signature matches the signature of any candidate secret
 * (active + previous during rotation). Every combination is evaluated; there is no early exit.
 */
export function verifySignature(
  secrets: readonly string[],
  timestamp: string,
  idempotencyKey: string,
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
): boolean {
  // Inputs outside the protocol alphabet can never be validly signed (and would make the encoding ambiguous).
  if (!TIMESTAMP.test(timestamp) || !IDEMPOTENCY_KEY.test(idempotencyKey)) return false;
  const provided = parseSignatureHeader(signatureHeader);
  let ok = false;
  for (const secret of secrets) {
    const expected = Buffer.from(computeSignature(secret, timestamp, idempotencyKey, rawBody), "hex");
    for (const sig of provided) {
      // Both are 32 bytes (parse guarantees it); timingSafeEqual throws on length mismatch.
      ok = timingSafeEqual(expected, sig) || ok;
    }
  }
  return ok;
}

/** Parses a unix-seconds timestamp and checks it is within +/- toleranceSec of now. Null when invalid or out of window. */
export function checkTimestamp(header: string | undefined, nowSec: number, toleranceSec: number): number | null {
  if (header === undefined || !TIMESTAMP.test(header)) return null;
  const ts = Number(header);
  return Math.abs(nowSec - ts) <= toleranceSec ? ts : null;
}

export function isTimestampShape(header: string | undefined): header is string {
  return header !== undefined && TIMESTAMP.test(header);
}
