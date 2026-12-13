import { Redis } from "ioredis";

/** BullMQ requires maxRetriesPerRequest: null on every connection it uses. */
export function createBullRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}
