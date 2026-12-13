/**
 * Retry policy for webhook delivery. Pure functions: randomness and time are injected so behaviour is testable.
 *
 * Backoff = "full jitter" (AWS Architecture Blog): delay ~ Uniform(0, min(cap, base * 2^(n-1))).
 * Jitter spreads retries of many failing events over time, which is what prevents a retry storm when a
 * destination recovers. A small floor (minMs) stops a near-zero draw from hammering a struggling endpoint.
 */
export interface BackoffPolicy {
  readonly baseMs: number;
  readonly capMs: number;
  readonly minMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 10_000, capMs: 3_600_000, minMs: 1_000 };

/** Upper bound of the delay after `attemptsDone` attempts: min(cap, base * 2^(attemptsDone-1)). */
export function backoffCeilingMs(attemptsDone: number, policy: BackoffPolicy): number {
  const n = Math.max(1, Math.floor(attemptsDone));
  return Math.min(policy.capMs, policy.baseMs * 2 ** Math.min(n - 1, 30));
}

/**
 * Delay before the next attempt. `random` returns a value in [0, 1).
 * A destination-provided Retry-After is respected (never retry earlier than it asks), but capped by capMs.
 */
export function nextDelayMs(attemptsDone: number, policy: BackoffPolicy, random: () => number, retryAfterMs?: number): number {
  const ceiling = backoffCeilingMs(attemptsDone, policy);
  const jittered = Math.max(policy.minMs, Math.floor(random() * (ceiling + 1)));
  if (retryAfterMs === undefined) return jittered;
  return Math.max(jittered, Math.min(retryAfterMs, policy.capMs));
}

/** Retry-After as delta-seconds or an HTTP date. Returns milliseconds, or undefined when absent/invalid. */
export function parseRetryAfterMs(header: string | undefined, nowMs: number): number | undefined {
  if (header === undefined) return undefined;
  const v = header.trim();
  if (/^[0-9]{1,9}$/.test(v)) return Number(v) * 1000;
  // Only the standard IMF-fixdate ("Fri, 11 Dec 2026 10:01:00 GMT"). Date.parse alone is far too lenient:
  // it turns strings like "-5" or "2" into dates.
  if (!/^[A-Za-z]{3}, [0-9]{2} [A-Za-z]{3} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(v)) return undefined;
  const date = Date.parse(v);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - nowMs);
}

export type FailureKind = "retryable" | "permanent";

export function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * Which failures are worth retrying.
 *  - retryable: 408, 425, 429 and every 5xx (the destination may recover).
 *  - permanent: other 4xx (the request itself is rejected) and 3xx (redirects are never followed: following
 *    them would be an SSRF vector, and a moved endpoint needs a configuration change anyway).
 * Permanent failures go straight to the dead-letter state; the user fixes the cause and replays.
 */
export function failureKindForStatus(status: number): FailureKind {
  if (status === 408 || status === 425 || status === 429) return "retryable";
  if (status >= 500) return "retryable";
  return "permanent";
}

/** Stable, low-cardinality labels (used for grouping failures in the dashboard and later triage). */
export function errorClassForStatus(status: number): string {
  if (status === 408 || status === 429) return `http_${status}`;
  if (status >= 500) return "http_5xx";
  if (status >= 400) return "http_4xx";
  if (status >= 300) return "http_3xx";
  return "http_other";
}

export type NextStep = "retry" | "dead";

/** After a failed attempt: dead-letter on permanent failure or when the attempt budget of this generation is spent. */
export function decideAfterFailure(kind: FailureKind, attemptsInGeneration: number, maxAttempts: number): NextStep {
  if (kind === "permanent") return "dead";
  return attemptsInGeneration >= maxAttempts ? "dead" : "retry";
}
