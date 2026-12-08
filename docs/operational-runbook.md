# Operational runbook

Status: **skeleton (M1).** Procedures are completed in M7 against real metrics and alerts. Documented now so nothing is invented later.

| Symptom | First checks | Notes |
|---|---|---|
| `/readyz` 503 | response `checks` names the failing dependency; then service logs filtered by `request_id` | `/healthz` stays 200 by design (liveness ≠ readiness) |
| Migration fails: roles missing | create roles per `docs/deployment.md` | |
| Trace one request | `x-request-id` / `x-correlation-id` response headers appear on every log line | |

Planned for M7: outbox lag, queue depth, dead-letter growth, breaker-open destinations, replay procedure, Redis-loss recovery.
