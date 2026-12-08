import { randomUUID } from "node:crypto";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import type { ApiErrorBody, ErrorCode, HealthResponse } from "@wl/shared";
import { loggerOptions } from "./logger.js";

declare module "fastify" {
  interface FastifyRequest {
    correlationId: string;
  }
}

export type ReadinessCheck = () => Promise<void>;

export interface AppDeps {
  logLevel: string;
  readinessChecks: Record<string, ReadinessCheck>;
  /** Per-check timeout so a hung dependency cannot hang the probe. */
  readinessTimeoutMs?: number;
}

const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

function statusToCode(status: number): ErrorCode {
  switch (status) {
    case 400: return "validation_error";
    case 401: return "unauthenticated";
    case 403: return "forbidden";
    case 404: return "not_found";
    case 409: return "conflict";
    case 413: return "payload_too_large";
    case 429: return "rate_limited";
    case 503: return "unavailable";
    default: return status >= 500 ? "internal_error" : "validation_error";
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e: unknown) => { clearTimeout(t); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logLevel === "silent" ? false : loggerOptions(deps.logLevel),
    // Accept a caller-provided request id only if it is well-formed (log-injection safe).
    genReqId: (req) => {
      const h = req.headers["x-request-id"];
      return typeof h === "string" && SAFE_ID.test(h) ? h : randomUUID();
    },
    bodyLimit: 1_048_576, // global ceiling; ingest enforces the per-source limit (M3)
    trustProxy: false, // set explicitly per deployment (docs/deployment.md)
  });

  app.decorateRequest("correlationId", "");

  app.addHook("onRequest", async (req, reply) => {
    const c = req.headers["x-correlation-id"];
    req.correlationId = typeof c === "string" && SAFE_ID.test(c) ? c : req.id;
    // Every log line for this request carries both ids.
    req.log = req.log.child({ correlation_id: req.correlationId });
    void reply.header("x-request-id", req.id);
    void reply.header("x-correlation-id", req.correlationId);
  });

  app.setNotFoundHandler((req, reply) => {
    const body: ApiErrorBody = { error: { code: "not_found", message: "Route not found", request_id: req.id } };
    return reply.status(404).send(body);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, "unhandled error");
    else req.log.info({ code: err.code, status }, "request rejected");
    const body: ApiErrorBody = {
      error: {
        code: statusToCode(status),
        // 5xx: never leak internals. 4xx messages come from our own validation and are safe.
        message: status >= 500 ? "Internal server error" : err.message,
        request_id: req.id,
      },
    };
    return reply.status(status).send(body);
  });

  // Liveness: process is up and event loop responsive. Deliberately no dependency checks,
  // otherwise a DB blip restarts every API pod.
  app.get("/healthz", async () => ({ status: "ok" }) satisfies HealthResponse);

  // Readiness: can this instance serve traffic right now?
  app.get("/readyz", async (_req, reply) => {
    const timeout = deps.readinessTimeoutMs ?? 2_000;
    const checks: Record<string, "ok" | "fail"> = {};
    await Promise.all(
      Object.entries(deps.readinessChecks).map(async ([name, check]) => {
        try {
          await withTimeout(check(), timeout);
          checks[name] = "ok";
        } catch (e) {
          app.log.warn({ check: name, err: e instanceof Error ? e.message : "unknown" }, "readiness check failed");
          checks[name] = "fail";
        }
      }),
    );
    const ok = Object.values(checks).every((v) => v === "ok");
    const body: HealthResponse = { status: ok ? "ok" : "degraded", checks };
    return reply.status(ok ? 200 : 503).send(body);
  });

  return app;
}
