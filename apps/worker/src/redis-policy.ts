import type { Redis } from "ioredis";

export interface PolicyCheck {
  readonly ok: boolean;
  readonly policy: string | null;
  readonly message: string;
}

/**
 * BullMQ stores queue state in plain Redis keys. With an eviction policy other than `noeviction`, Redis may
 * delete those keys under memory pressure. Managed Redis often hides or restricts CONFIG GET; when the policy
 * cannot be read we say so and let the operator verify it in the provider's settings.
 *  - policy === "noeviction"        -> ok
 *  - policy is readable, but other  -> not ok (fatal: jobs can be lost)
 *  - policy cannot be read (null)   -> ok, with a warning to verify manually
 */
export async function checkEvictionPolicy(redis: Redis): Promise<PolicyCheck> {
  let policy: string | null = null;
  try {
    const reply = (await redis.call("CONFIG", "GET", "maxmemory-policy")) as unknown;
    policy = Array.isArray(reply) && typeof reply[1] === "string" && reply[1].length > 0 ? reply[1] : null;
  } catch {
    policy = null;
  }

  if (policy === "noeviction") return { ok: true, policy, message: "Redis maxmemory-policy is noeviction" };
  if (policy === null) {
    return {
      ok: true,
      policy: null,
      message: "Could not read Redis maxmemory-policy (CONFIG restricted by provider); verify it is noeviction in the provider's settings",
    };
  }
  return {
    ok: false,
    policy,
    message: `Redis maxmemory-policy is "${policy}" but BullMQ requires "noeviction"; queued jobs can be evicted silently. Set it in redis.conf: maxmemory-policy noeviction`,
  };
}