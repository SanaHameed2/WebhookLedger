import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const newToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

export const sha256 = (s: string): Buffer => createHash("sha256").update(s).digest();

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * CSRF token derived from the session id (the SHA-256 of the cookie token). Stateless, stable across tabs
 * and reloads. An attacker without the HttpOnly session cookie cannot compute it.
 */
export function csrfFor(sessionId: Buffer): string {
  return createHmac("sha256", sessionId).update("wl-csrf-v1").digest("base64url");
}
