import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const ok = async () => undefined;
const fail = async () => { throw new Error("db password=hunter2 connection refused"); };
const hang = () => new Promise<void>(() => undefined);

describe("health endpoints", () => {
  it("/healthz is up even when dependencies are down", async () => {
    const app = buildApp({ logLevel: "silent", readinessChecks: { postgres: fail } });
    const res = await app.inject("/healthz");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("/readyz returns 200 when all checks pass", async () => {
    const app = buildApp({ logLevel: "silent", readinessChecks: { postgres: ok, redis: ok } });
    const res = await app.inject("/readyz");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok", checks: { postgres: "ok", redis: "ok" } });
  });

  it("/readyz returns 503 and names the failing dependency without leaking the error", async () => {
    const app = buildApp({ logLevel: "silent", readinessChecks: { postgres: fail, redis: ok } });
    const res = await app.inject("/readyz");
    expect(res.statusCode).toBe(503);
    expect(res.json().checks).toEqual({ postgres: "fail", redis: "ok" });
    expect(res.body).not.toContain("hunter2");
  });

  it("/readyz times out a hung dependency", async () => {
    const app = buildApp({ logLevel: "silent", readinessChecks: { redis: hang }, readinessTimeoutMs: 50 });
    const res = await app.inject("/readyz");
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.redis).toBe("fail");
  });
});

describe("request / correlation ids", () => {
  const app = buildApp({ logLevel: "silent", readinessChecks: {} });

  it("generates ids when absent", async () => {
    const res = await app.inject("/healthz");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers["x-correlation-id"]).toBe(res.headers["x-request-id"]);
  });

  it("honours well-formed inbound ids", async () => {
    const res = await app.inject({ url: "/healthz", headers: { "x-request-id": "req-12345678", "x-correlation-id": "corr-12345678" } });
    expect(res.headers["x-request-id"]).toBe("req-12345678");
    expect(res.headers["x-correlation-id"]).toBe("corr-12345678");
  });

  it("replaces malformed inbound ids (log-injection defence)", async () => {
    const res = await app.inject({ url: "/healthz", headers: { "x-request-id": "bad id\nwith newline" } });
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("error envelope", () => {
  it("404 uses the standard envelope", async () => {
    const app = buildApp({ logLevel: "silent", readinessChecks: {} });
    const res = await app.inject("/nope");
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: "not_found", request_id: res.headers["x-request-id"] });
  });

  it("500 never leaks internal error text", async () => {
    const app = buildApp({ logLevel: "silent", readinessChecks: {} });
    app.get("/boom", async () => { throw new Error("SELECT * FROM secrets password=hunter2"); });
    const res = await app.inject("/boom");
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("internal_error");
    expect(res.body).not.toContain("hunter2");
  });
});

describe("config", () => {
  const base = { DATABASE_URL_APP: "postgres://u:p@localhost:5432/db", REDIS_URL: "redis://localhost:6379" };

  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.API_PORT).toBe(3000);
    expect(c.LOG_LEVEL).toBe("info");
  });

  it("fails fast without echoing credential values", () => {
    expect(() => loadConfig({ DATABASE_URL_APP: "not a url with secret-xyz", REDIS_URL: "redis://x" })).toThrow(/DATABASE_URL_APP/);
    try { loadConfig({ DATABASE_URL_APP: "not a url with secret-xyz", REDIS_URL: "redis://x" }); }
    catch (e) { expect(String(e)).not.toContain("secret-xyz"); }
  });

  it("parses origins as a list", () => {
    expect(loadConfig({ ...base, WEB_ORIGINS: "http://a.test, http://b.test" }).WEB_ORIGINS).toEqual(["http://a.test", "http://b.test"]);
  });
});
