# Operational runbook

Status: **skeleton (M1).** Procedures are completed in M7 against real metrics and alerts. Documented now so nothing is invented later.

| Symptom | First checks | Notes |
|---|---|---|
| `/readyz` 503 | response `checks` names the failing dependency; then service logs filtered by `request_id` | `/healthz` stays 200 by design (liveness ≠ readiness) |
| Migration fails: roles missing | create roles per `docs/deployment.md` | |
| Trace one request | `x-request-id` / `x-correlation-id` response headers appear on every log line | |

Planned for M7: outbox lag, queue depth, dead-letter growth, breaker-open destinations, replay procedure, Redis-loss recovery.

## Data retention

The worker runs two hourly cleanup loops (also once at start):

- **Payloads:** `events.payload` is set to null and `payload_purged_at` is recorded once a `delivered` or `dead` event is older than the workspace's `payload_retention_days` (default 30, counted from receipt). Unfinished events keep their payload. A purged event cannot be replayed. This cannot be undone, except from a database backup.
- **Sessions:** expired and revoked sessions are deleted.

Delivery attempts, including response snippets, are kept.

**Audit log:** `audit_logs` is append-only (the database rejects UPDATE, DELETE and TRUNCATE) and is currently kept indefinitely. No automatic expiry is implemented. If its size or a privacy requirement makes expiry necessary, add it as a reviewed owner-run migration, for example monthly partitions that are dropped after an agreed period.

Apply migration `20270102000007_session_purge.sql` before deploying the worker that uses it.
