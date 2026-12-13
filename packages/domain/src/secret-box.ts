import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Envelope-style authenticated encryption for signing secrets (AES-256-GCM).
 *  - Each key in the keyring has an id; the id used is stored next to the ciphertext, so the active
 *    key can change (rotation) while old rows stay readable.
 *  - `aad` binds a ciphertext to its row (tenant:source:version). Copying a ciphertext to another
 *    row makes decryption fail instead of silently working.
 *  - Stored ciphertext = encrypted bytes || 16-byte GCM tag. Nonce is random 96-bit per seal.
 */
const ALGO = "aes-256-gcm";
const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretBoxError";
  }
}

export interface Keyring {
  readonly activeKeyId: string;
  readonly keys: ReadonlyMap<string, Buffer>;
}

export interface SealedSecret {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly keyId: string;
}

/** Keys are base64 of exactly 32 bytes. Fails fast, never echoes key material. */
export function createKeyring(activeKeyId: string, base64Keys: Readonly<Record<string, string>>): Keyring {
  const keys = new Map<string, Buffer>();
  for (const [id, b64] of Object.entries(base64Keys)) {
    const buf = Buffer.from(b64, "base64");
    if (buf.length !== KEY_LEN || buf.toString("base64") !== b64) {
      throw new SecretBoxError(`Encryption key "${id}" must be base64 of exactly ${KEY_LEN} bytes`);
    }
    keys.set(id, buf);
  }
  if (!keys.has(activeKeyId)) throw new SecretBoxError(`Active encryption key "${activeKeyId}" is not configured`);
  return { activeKeyId, keys };
}

export function seal(ring: Keyring, plaintext: string, aad: string): SealedSecret {
  const key = ring.keys.get(ring.activeKeyId);
  if (!key) throw new SecretBoxError("Active key missing");
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv(ALGO, key, nonce, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext: Buffer.concat([enc, cipher.getAuthTag()]), nonce, keyId: ring.activeKeyId };
}

export function open(ring: Keyring, sealed: SealedSecret, aad: string): string {
  const key = ring.keys.get(sealed.keyId);
  if (!key) throw new SecretBoxError(`Unknown encryption key id "${sealed.keyId}"`);
  if (sealed.nonce.length !== NONCE_LEN || sealed.ciphertext.length < TAG_LEN) throw new SecretBoxError("Malformed sealed secret");
  const tag = sealed.ciphertext.subarray(sealed.ciphertext.length - TAG_LEN);
  const enc = sealed.ciphertext.subarray(0, sealed.ciphertext.length - TAG_LEN);
  try {
    const decipher = createDecipheriv(ALGO, key, sealed.nonce, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    // Deliberately uniform: do not reveal whether key, aad, tag or data was wrong.
    throw new SecretBoxError("Decryption failed");
  }
}

/** 256-bit signing secret, shown to the user exactly once. */
export function generateSigningSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function secretAad(tenantId: string, sourceId: string, version: number): string {
  return `${tenantId}:${sourceId}:${version}`;
}

/**
 * Builds the keyring from environment variables named SECRETS_KEK_<ID> (ID lower-cased; empty values ignored),
 * e.g. SECRETS_KEK_V1 -> key id "v1". Used by every process that must decrypt signing secrets.
 */
export function keyringFromEnv(env: Readonly<Record<string, string | undefined>>, activeKeyId: string): Keyring {
  const keys: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const m = /^SECRETS_KEK_(.+)$/.exec(name);
    if (!m || m[1] === "ACTIVE_ID" || !value) continue;
    keys[(m[1] ?? "").toLowerCase()] = value;
  }
  return createKeyring(activeKeyId, keys);
}
