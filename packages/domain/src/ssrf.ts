/**
 * SSRF defence primitives (pure, no DNS, no I/O).
 *  - validateDestinationUrl: config-time check of a customer-supplied URL.
 *  - isBlockedIp: reused at DELIVERY time on every address DNS returns (M4), because a hostname that was
 *    public at configuration time can later resolve to an internal address (DNS rebinding).
 * Hostnames cannot be fully judged without DNS; this module is necessary, not sufficient.
 */

export function parseIPv4(s: string): [number, number, number, number] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return null; // reject leading zeros (octal ambiguity)
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

function blockedV4(o: readonly number[]): boolean {
  const a = o[0] ?? 0, b = o[1] ?? 0, c = o[2] ?? 0;
  return (
    a === 0 ||                                  // "this" network
    a === 10 ||                                 // private
    a === 127 ||                                // loopback
    (a === 100 && b >= 64 && b <= 127) ||       // CGNAT
    (a === 169 && b === 254) ||                 // link-local incl. cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||        // private
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol / TEST-NET-1
    (a === 192 && b === 88 && c === 99) ||      // 6to4 relay
    (a === 192 && b === 168) ||                 // private
    (a === 198 && (b === 18 || b === 19)) ||    // benchmarking
    (a === 198 && b === 51 && c === 100) ||     // TEST-NET-2
    (a === 203 && b === 0 && c === 113) ||      // TEST-NET-3
    a >= 224                                    // multicast, reserved, broadcast
  );
}

export function parseIPv6(s: string): Uint8Array | null {
  if (s.includes("%") || s.length === 0) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string, allowDottedTail: boolean): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i] ?? "";
      if (g.includes(".")) {
        if (!allowDottedTail || i !== groups.length - 1) return null;
        const v4 = parseIPv4(g);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
      }
    }
    return out;
  };
  let groups: number[];
  if (halves.length === 2) {
    const head = parseGroups(halves[0] ?? "", false);
    const tail = parseGroups(halves[1] ?? "", true);
    if (!head || !tail) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    const all = parseGroups(s, true);
    if (!all || all.length !== 8) return null;
    groups = all;
  }
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

function blockedV6(b: Uint8Array): boolean {
  const at = (i: number) => b[i] ?? 0;
  const zeros = (from: number, to: number) => { for (let i = from; i < to; i++) if (at(i) !== 0) return false; return true; };
  if (zeros(0, 15) && (at(15) === 0 || at(15) === 1)) return true;                 // :: and ::1
  if (zeros(0, 10) && at(10) === 0xff && at(11) === 0xff) return blockedV4([at(12), at(13), at(14), at(15)]); // ::ffff:a.b.c.d
  if (zeros(0, 12)) return true;                                                    // deprecated IPv4-compatible
  if (at(0) === 0 && at(1) === 0x64 && at(2) === 0xff && at(3) === 0x9b && zeros(4, 12))
    return blockedV4([at(12), at(13), at(14), at(15)]);                             // NAT64 64:ff9b::/96
  if (at(0) === 0x20 && at(1) === 0x02) return blockedV4([at(2), at(3), at(4), at(5)]); // 6to4
  if (at(0) === 0x20 && at(1) === 0x01 && at(2) === 0 && at(3) === 0) return true;  // Teredo
  if (at(0) === 0x20 && at(1) === 0x01 && at(2) === 0x0d && at(3) === 0xb8) return true; // documentation
  if ((at(0) & 0xfe) === 0xfc) return true;                                         // unique local fc00::/7
  if (at(0) === 0xfe && (at(1) & 0xc0) === 0x80) return true;                       // link-local fe80::/10
  if (at(0) === 0xfe && (at(1) & 0xc0) === 0xc0) return true;                       // site-local fec0::/10
  if (at(0) === 0xff) return true;                                                  // multicast
  return false;
}

/** True when the address must never be contacted. Unparseable input is treated as blocked (fail closed). */
export function isBlockedIp(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return blockedV4(v4);
  const v6 = parseIPv6(ip.replace(/^\[|\]$/g, ""));
  if (v6) return blockedV6(v6);
  return true;
}

export type UrlRejection =
  | "invalid_url"
  | "too_long"
  | "scheme_not_allowed"
  | "credentials_not_allowed"
  | "host_not_allowed"
  | "private_address"
  | "port_not_allowed";

export type UrlCheck = { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: UrlRejection };

export interface UrlPolicyOptions {
  /** Permit http:// (development only). */
  readonly allowHttp?: boolean;
  /** Skip host/IP/port restrictions (development only, e.g. a webhook receiver on localhost). Never in production. */
  readonly allowPrivateNetworks?: boolean;
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa", ".lan", ".intranet"];

export function validateDestinationUrl(raw: string, opts: UrlPolicyOptions = {}): UrlCheck {
  if (raw.length > 2048) return { ok: false, reason: "too_long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  const isHttps = url.protocol === "https:";
  const isHttp = url.protocol === "http:";
  if (!isHttps && !(isHttp && opts.allowHttp === true)) return { ok: false, reason: "scheme_not_allowed" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "credentials_not_allowed" };
  if (opts.allowPrivateNetworks === true) return { ok: true, url };

  // WHATWG parsing already normalises decimal/hex/octal IPv4 forms (https://2130706433 -> 127.0.0.1).
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "") return { ok: false, reason: "host_not_allowed" };

  const isV6 = host.startsWith("[");
  const isV4 = parseIPv4(host) !== null;
  if (isV6 || isV4) {
    if (isBlockedIp(host)) return { ok: false, reason: "private_address" };
  } else {
    if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return { ok: false, reason: "host_not_allowed" };
    if (!host.includes(".")) return { ok: false, reason: "host_not_allowed" }; // single-label intranet names
  }

  const port = url.port === "" ? (isHttps ? 443 : 80) : Number(url.port);
  const allowed = isHttps ? [443, 8443] : [80, 8080];
  if (!allowed.includes(port)) return { ok: false, reason: "port_not_allowed" };
  return { ok: true, url };
}
