import { describe, expect, it } from "vitest";
import { BLOCKED_ADDRESS_CODE, makeSafeLookup, type Resolver } from "./safe-lookup.js";

const resolverOf = (...addresses: string[]): Resolver => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

/** Calls the lookup function the way Node does and returns what the callback received. */
function run(lookup: ReturnType<typeof makeSafeLookup>, host: string, all: boolean): Promise<{ err: NodeJS.ErrnoException | null; result: unknown }> {
  return new Promise((resolve) => {
    lookup(host, { all } as never, ((err: NodeJS.ErrnoException | null, address: unknown, family?: number) => {
      resolve({ err, result: all ? address : { address, family } });
    }) as never);
  });
}

describe("safe DNS lookup (DNS-rebinding defence)", () => {
  it("passes public addresses through, in both callback shapes Node uses", async () => {
    const l = makeSafeLookup(resolverOf("93.184.216.34"), { allowPrivate: false });
    expect(await run(l, "example.com", false)).toEqual({ err: null, result: { address: "93.184.216.34", family: 4 } });
    expect(await run(l, "example.com", true)).toEqual({ err: null, result: [{ address: "93.184.216.34", family: 4 }] });
  });

  it("blocks a hostname that resolves to a private, loopback, link-local or metadata address", async () => {
    for (const ip of ["10.0.0.5", "127.0.0.1", "192.168.1.10", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      const l = makeSafeLookup(resolverOf(ip), { allowPrivate: false });
      for (const all of [false, true]) {
        const { err } = await run(l, "evil.example.com", all);
        expect(err?.code, `${ip} all=${all}`).toBe(BLOCKED_ADDRESS_CODE);
      }
    }
  });

  it("blocks when a private address is hidden among public ones", async () => {
    const l = makeSafeLookup(resolverOf("93.184.216.34", "10.0.0.5"), { allowPrivate: false });
    expect((await run(l, "mixed.example.com", true)).err?.code).toBe(BLOCKED_ADDRESS_CODE);
    expect((await run(l, "mixed.example.com", false)).err?.code).toBe(BLOCKED_ADDRESS_CODE);
  });

  it("treats an IP-literal host like any other (the resolver returns the literal)", async () => {
    const l = makeSafeLookup(resolverOf("169.254.169.254"), { allowPrivate: false });
    expect((await run(l, "169.254.169.254", false)).err?.code).toBe(BLOCKED_ADDRESS_CODE);
  });

  it("reports ENOTFOUND when nothing resolves and propagates resolver errors", async () => {
    expect((await run(makeSafeLookup(resolverOf(), { allowPrivate: false }), "nx.example.com", false)).err?.code).toBe("ENOTFOUND");
    const failing: Resolver = async () => { throw Object.assign(new Error("dns down"), { code: "EAI_AGAIN" }); };
    expect((await run(makeSafeLookup(failing, { allowPrivate: false }), "x.example.com", false)).err?.code).toBe("EAI_AGAIN");
  });

  it("allowPrivate (development only) lets loopback through", async () => {
    const l = makeSafeLookup(resolverOf("127.0.0.1"), { allowPrivate: true });
    expect(await run(l, "localhost", false)).toEqual({ err: null, result: { address: "127.0.0.1", family: 4 } });
  });
});
