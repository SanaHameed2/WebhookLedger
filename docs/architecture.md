# Architecture

## System

```
Sources ──HMAC POST──▶ API ──TX(events+outbox)──▶ PostgreSQL (source of truth)
Dashboard ──cookie──▶ API                              ▲  │ SKIP LOCKED
                                         Worker: outbox relay → BullMQ(Redis) → delivery → destination
                                                 lease reaper* · reconciler* · retention*

* planned or not confirmed: reaper and reconciler are M4b; no status is recorded for retention
```

Postgres is the source of truth and Redis only schedules (ADR-0004). Accepted events are persisted in Postgres, so losing Redis does not lose the event record. **Automatic re-scheduling of jobs lost from Redis needs the reconciler (M4b), which is not implemented yet.**

## Layering

`domain` (pure) ← `shared` (contracts) ← `db` (I/O) ← `apps/*`. HTTP handlers stay thin; domain logic never imports a framework or driver.

## Guarantees

"Implemented" means the code is written. CI was last recorded green at the end of M1, so tests for later milestones are listed as written, not as passing. See testing-strategy for what has been executed.

| Guarantee | Status |
|---|---|
| Durable persistence before acknowledging ingest | **Implemented (M3)**: 202 is sent only after COMMIT |
| Duplicate detection by DB unique constraint | **Implemented (M3)**; 10-way concurrent race test written |
| Atomic event + outbox write | **Implemented (M3)**; injected-failure rollback test written |
| At-least-once delivery to destinations | **Implemented (M4a)** on the normal path; recovery from lost jobs or dead workers depends on M4b. **Exactly-once is not claimed** |
| Idempotent consumer (CAS on generation/attempt/status; `UNIQUE(event_id, attempt_no)`) | **Implemented (M4a)**; 3-worker race test written |
| Tenant isolation at DB level (RLS, fail-closed) | **Implemented**; tests against real roles run in CI (confirm the latest run) |
| Worker crash recovery (BullMQ stall + DB lease reaper) | **Partial**: lease is set at claim (M4a); reaper is M4b |
| Concurrent replay protection (`UNIQUE(aggregate_id, generation, type)` + CAS) | Constraint implemented; replay endpoint M5 |
| Per-key ordering | **Not provided.** `source_timestamp`/`source_sequence` are passed to the destination |
| Multi-region, KMS, payload encryption at rest | Out of scope (documented gaps) |

## Implementation status

| Area | Done | Not yet |
|---|---|---|
| Monorepo, strict TS, lint config | ✔ | |
| Migrations (11 tables incl. sessions/api_keys/source_secrets), RLS, triggers, roles, grants | ✔ written | Applied/verified only by CI or local `docker compose` |
| API skeleton: request/correlation ids, error envelope, `/healthz`, `/readyz`, redacting logger | ✔ | |
| Worker skeleton: config, health server, graceful shutdown | ✔ | |
| Web shell reading real `/readyz` | ✔ | Everything else (M5) |
| Dockerfiles, compose, CI | ✔ | CI (lint, typecheck, unit, integration, 4 image builds) was green at the end of M1. `docker compose up` runtime boot not yet observed |
| **M2** Auth: register/login/logout, server-side sessions, CSRF, login throttling | ✔ written | |
| **M2** Workspaces, members, RBAC matrix (domain) enforced per route, last-admin rule | ✔ written | |
| **M2** Sources CRUD, destination URL SSRF policy, AES-256-GCM secrets, zero-downtime rotation, audit trail | ✔ written | |
| **M3** Signed ingest (HMAC v1, timestamp window, idempotency, 409 on key reuse), transactional outbox write, rate limits, backpressure | ✔ written | |
| **M4a** Outbox relay (SKIP LOCKED), BullMQ delivery worker, SSRF-safe HTTP, full-jitter retries, permanent-vs-transient classification, dead-letter state + audit, replay-generation handling | ✔ written | DNS-resolution SSRF checks (incl. rebinding and redirects) to be confirmed |
| **M4b** Lease reaper, reconciler, circuit breaker, per-destination limits | | Not implemented |
| **M5** Replay endpoint, dashboard | | Not implemented |

## Deviations from the reviewed proposal

1. Integration tests use real Postgres/Redis from env URLs (CI service containers / local compose) instead of Testcontainers: simpler, same realism, needs no Docker-in-Docker.
2. `users` got RLS plus `register_user`/`get_login_credentials` functions (proposal omitted it; see ADR-0005).
3. Worker uses explicit RLS policies instead of BYPASSRLS (ADR-0005).
4. IDs use a SQL `uuid_generate_v7()` function (no extension; works on managed PG ≥ 13).
5. Added `erasableSyntaxOnly` to TS config so code stays portable to Node-native TypeScript.