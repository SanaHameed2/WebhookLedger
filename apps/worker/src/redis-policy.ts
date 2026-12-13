import type { Redis } from "ioredis";

export interface PolicyCheck {
  readonly ok: boolean;
  readonly policy: string | null;
  readonly message: string;
}

/**
 * BullMQ stores queue state in plain Redis keys. With any eviction policy other than `noeviction`, Redis may
 * delete those keys under memory pressure: jobs disappear silently. Managed Redis often forbids CONFIG GET;
 * in that case we cannot verify and say so instead of guessing.
 */
export async function checkEvictionPolicy(redis: Redis): Promise<PolicyCheck> {
  try {
    const reply = (await redis.call("CONFIG", "GET", "maxmemory-policy")) as unknown;
    const policy = Array.isArray(reply) && typeof reply[1] === "string" ? reply[1] : null;
    if (policy === "noeviction") return { ok: true, policy, message: "Redis maxmemory-policy is noeviction" };
    return {
      ok: false,
      policy,
      message: `Redis maxmemory-policy is "${policy ?? "unknown"}" but BullMQ requires "noeviction"; queued jobs can be evicted silently. Set it in redis.conf: maxmemory-policy noeviction`,
    };
  } catch {
    return { ok: true, policy: null, message: "Could not read Redis maxmemory-policy (CONFIG not permitted?); verify it is noeviction in your provider's settings" };
  }
}
