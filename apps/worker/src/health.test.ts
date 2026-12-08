import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createHealthServer } from "./health.js";

let server: ReturnType<typeof createHealthServer> | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function get(path: string, checks: Parameters<typeof createHealthServer>[0]) {
  server = createHealthServer(checks, 100);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
}

describe("worker health server", () => {
  it("liveness ignores dependencies", async () => {
    const r = await get("/healthz", { redis: async () => { throw new Error("down"); } });
    expect(r.status).toBe(200);
  });
  it("readiness is 200 when all checks pass", async () => {
    const r = await get("/readyz", { postgres: async () => undefined });
    expect(r).toEqual({ status: 200, body: { status: "ok", checks: { postgres: "ok" } } });
  });
  it("readiness is 503 when a check fails or hangs", async () => {
    const r = await get("/readyz", { postgres: async () => undefined, redis: () => new Promise<void>(() => undefined) });
    expect(r.status).toBe(503);
    expect((r.body as { checks: Record<string, string> }).checks.redis).toBe("fail");
  });
});
