import type { Pool } from "@wl/db";
import type { Keyring, UrlPolicyOptions } from "@wl/domain";
import { RateLimiter } from "./security/rate-limit.js";

export interface Services {
  readonly pool: Pool;
  readonly keyring: Keyring;
  readonly limiters: {
    readonly loginPerAccount: RateLimiter;
    readonly loginPerIp: RateLimiter;
    readonly registerPerIp: RateLimiter;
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
    settings: {
      cookieSecure: i.production,
      sessionTtlSec: i.sessionTtlHours * 3600,
      allowedOrigins: i.allowedOrigins,
      urlPolicy: i.allowDevDestinations ? { allowHttp: true, allowPrivateNetworks: true } : {},
    },
  };
}
