import { createHash, randomBytes } from "node:crypto";

export const API_KEY_RE = /^wlk_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;

/**
 * Format: wlk_<12-char public prefix>_<43-char secret>. The prefix is stored in clear for lookup;
 * only the SHA-256 of the full key is stored, so a database leak does not reveal usable keys.
 * The full key is returned exactly once, at creation.
 */
export function createApiKey(): { key: string; prefix: string; hash: Buffer } {
  const prefix = randomBytes(9).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  const key = `wlk_${prefix}_${secret}`;
  return { key, prefix, hash: sha256Of(key) };
}

export function parseApiKey(raw: string): { prefix: string } | null {
  const m = API_KEY_RE.exec(raw);
  return m ? { prefix: m[1] as string } : null;
}

export function sha256Of(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}
