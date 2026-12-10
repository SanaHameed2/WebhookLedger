import { hash, verify } from "@node-rs/argon2";

// argon2id, OWASP minimum profile (19 MiB, 2 iterations, 1 lane). Raise memory/time as hardware allows.
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => hash(password, OPTIONS);

let dummy: Promise<string> | undefined;

/**
 * Verifies a password. When the account does not exist (`stored === null`) a verification against a
 * dummy hash is still performed so response time does not reveal whether the email is registered.
 */
export async function verifyPassword(stored: string | null, password: string): Promise<boolean> {
  dummy ??= hash("timing-equalisation-dummy", OPTIONS);
  const target = stored ?? (await dummy);
  try {
    const ok = await verify(target, password);
    return stored !== null && ok;
  } catch {
    return false;
  }
}
