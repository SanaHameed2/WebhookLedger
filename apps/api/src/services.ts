import type { Pool } from "@wl/db";
import type { Keyring, UrlPolicyOptions } from "@wl/domain";
import { MemoryFixedWindowLimiter, type AsyncLimiter } from "./security/limiter.js";
import { RateLimiter } from "./security/rate-limit.js";

export interface Services {
  readonly pool: Pool;
  readonly keyring: Keyring;
  readonly limiters: {
    readonly loginPerAccount: RateLimiter;
    readonly loginPerIp: RateLimiter;
    readonly registerPerIp: RateLimiter;
  };
  /** Rate limiting for authenticated ingest traffic (per source and per tenant). */
  readonly ingestLimiter: AsyncLimiter;
  readonly ingest: {
    /** Accepted clock skew / replay window for the signed timestamp. */
    readonly toleranceSec: number;
    /** Ingest answers 503 once a tenant has this many unpublished outbox rows (backpressure). */
    readonly maxPendingPerTenant: number;
    readonly tenantLimitPerMin: number;
  };
  readonly settings: {
    readonly cookieSecure: boolean;
    readonly sessionTtlSec: number;
    readonly allowedOrigins: readonly string[];
    readonly urlPolicy: UrlPolicyOptions;
  };
}

export interface ServicesInput {
  pool: Pool;
  keyring: Keyring;
  production: boolean;
  sessionTtlHours: number;
  allowedOrigins: readonly string[];
  /** Development only: allow http:// and private destinations. Rejected by config in production. */
  allowDevDestinations: boolean;
  /** Overrides for tests only. */
  limits?: { registerPerIpMax?: number; loginPerIpMax?: number };
  ingestLimiter?: AsyncLimiter;
  ingest?: { toleranceSec?: number; maxPendingPerTenant?: number; tenantLimitPerMin?: number };
}

export function createServices(i: ServicesInput): Services {
  const fifteenMin = 15 * 60_000;
  return {
    pool: i.pool,
    keyring: i.keyring,
    limiters: {
      loginPerAccount: new RateLimiter(10, fifteenMin),
      loginPerIp: new RateLimiter(i.limits?.loginPerIpMax ?? 100, fifteenMin),
      registerPerIp: new RateLimiter(i.limits?.registerPerIpMax ?? 10, 60 * 60_000),
    },
    ingestLimiter: i.ingestLimiter ?? new MemoryFixedWindowLimiter(),
    ingest: {
      toleranceSec: i.ingest?.toleranceSec ?? 300,
      maxPendingPerTenant: i.ingest?.maxPendingPerTenant ?? 50_000,
      tenantLimitPerMin: i.ingest?.tenantLimitPerMin ?? 6_000,
    },
    settings: {
      cookieSecure: i.production,
      sessionTtlSec: i.sessionTtlHours * 3600,
      allowedOrigins: i.allowedOrigins,
      urlPolicy: i.allowDevDestinations ? { allowHttp: true, allowPrivateNetworks: true } : {},
    },
  };
}
