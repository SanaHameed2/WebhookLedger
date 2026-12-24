import { hash, verify } from "@node-rs/argon2";

// Argon2id (2) OWASP minimum profile: 19 MiB, 2 iterations, 1 lane.
const OPTIONS = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const hashPassword = (password: string): Promise<string> => hash(password, OPTIONS);

let dummyHashPromise: Promise<string> | undefined;

function getDummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = hash("timing-equalisation-dummy", OPTIONS).catch((err) => {
      dummyHashPromise = undefined;
      throw err;
    });
  }
  return dummyHashPromise;
}

export async function verifyPassword(stored: string | null, password: string): Promise<boolean> {
  if (password.length === 0) return false;
  const target = stored ?? (await getDummyHash());
  try {
    const ok = await verify(target, password);
    return stored !== null && ok;
  } catch {
    return false;
  }
}