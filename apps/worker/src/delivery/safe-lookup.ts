import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import { isBlockedIp } from "@wl/domain";

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const BLOCKED_ADDRESS_CODE = "EWL_BLOCKED_ADDRESS";

export class BlockedAddressError extends Error {
  readonly code = BLOCKED_ADDRESS_CODE;
  constructor(hostname: string) {
    super(`Destination ${hostname} resolves to a blocked (internal) address`);
    this.name = "BlockedAddressError";
  }
}

export const systemResolver: Resolver = async (hostname) => {
  const all = await dnsLookup(hostname, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/**
 * `lookup` function handed to the HTTP client's connect options. It is the single place where a hostname
 * becomes an IP, and the connection is made to exactly the address returned here, so there is no gap
 * between "check" and "use" for DNS rebinding to exploit.
 *  - If ANY resolved address is blocked, the whole lookup fails (an attacker cannot hide a private address
 *    among public ones and hope the client picks it).
 *  - IP-literal hosts go through the same check.
 */
export function makeSafeLookup(resolve: Resolver, opts: { allowPrivate: boolean }): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname)
      .then((addresses) => {
        if (addresses.length === 0) {
          const err: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
          err.code = "ENOTFOUND";
          throw err;
        }
        if (!opts.allowPrivate && addresses.some((a) => isBlockedIp(a.address))) throw new BlockedAddressError(hostname);
        if (options.all) {
          callback(null, addresses.map((a) => ({ address: a.address, family: a.family })));
        } else {
          const first = addresses[0] as ResolvedAddress;
          callback(null, first.address, first.family);
        }
      })
      .catch((err: unknown) => {
        callback(err instanceof Error ? (err as NodeJS.ErrnoException) : new Error(String(err)), "", 0);
      });
  };
}
