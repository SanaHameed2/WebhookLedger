# Architecture

## System

```
Sources ──HMAC POST──▶ API ──TX(events+outbox)──▶ PostgreSQL (source of truth)
Dashboard ──cookie──▶ API                              ▲  │ SKIP LOCKED
                                         Worker: outbox relay → BullMQ(Redis) → delivery → destination
                                                 lease reaper · reconciler · retention
```

Postgres is the source of truth. Redis only schedules; losing Redis delays work but loses no events (outbox + reconciler, ADR-0004).

## Layering

`domain` (pure) ← `shared` (contracts) ← `db` (I/O) ← `apps/*`. HTTP handlers stay thin; domain logic never imports a framework or driver.

## Guarantees

| Guarantee | Status |
|---|---|
| Durable persistence before acknowledging ingest | **Implemented (M3)**: 202 is sent only after COMMIT |
| Duplicate detection by DB unique constraint | **Implemented (M3)**, incl. 10-way concurrent race test |
| Atomic event + outbox write | **Implemented (M3)**, with an injected-failure rollback test |
| At-least-once delivery to destinations | **Implemented (M4a)**. **Exactly-once is not claimed** |
| Idempotent consumer (CAS on generation/attempt/status; `UNIQUE(event_id, attempt_no)`) | **Implemented (M4a)**, tested with 3 racing workers |
| Tenant isolation at DB level (RLS, fail-closed) | **Implemented, tested against real roles in CI** |
| Worker crash recovery (BullMQ stall + DB lease reaper) | Lease is set at claim (M4a); **reaper is M4b** |
| Concurrent replay protection (`UNIQUE(aggregate_id, generation, type)` + CAS) | Constraint implemented; replay endpoint M5 |
| Per-key ordering | **Not provided.** `source_timestamp`/`source_sequence` are passed to the destination |
| Multi-region, KMS, payload encryption at rest | Out of scope (documented gaps) |

## Implementation status

| Area | Done | Not yet |
|---|---|---|
| Monorepo, strict TS, lint config | ✔ | |
| Migrations (11 tables incl. sessions/api_keys/source_secrets), RLS, triggers, roles, grants | ✔ written | Applied/verified only by CI or your local `docker compose` (see testing-strategy) |
| API skeleton: request/correlation ids, error envelope, `/healthz`, `/readyz`, redacting logger | ✔ | Auth, tenants, sources (M2) |
| Worker skeleton: config, health server, graceful shutdown | ✔ | Relay, processors, reaper (M4) |
| Web shell reading real `/readyz` | ✔ | Everything else (M5) |
| Dockerfiles, compose, CI | ✔ | CI (lint, typecheck, unit, integration, 4 image builds) was green at the end of M1. `docker compose up` runtime boot not yet observed |
| **M2** Auth: register/login/logout, server-side sessions, CSRF, login throttling | ✔ written | see testing-strategy for what has actually been executed |
| **M2** Workspaces, members, RBAC matrix (domain) enforced per route, last-admin rule | ✔ written | |
| **M4a** Outbox relay (SKIP LOCKED), BullMQ delivery worker, SSRF-safe HTTP, full-jitter retries, permanent-vs-transient classification, dead-letter state + audit, replay-generation handling | ✔ written | Lease reaper, reconciler, circuit breaker, per-destination limits are M4b |
| **M3** Signed ingest (HMAC v1, timestamp window, idempotency, 409 on key reuse), transactional outbox write, rate limits, backpressure | ✔ written | Outbox rows are not consumed until the M4 relay exists |
| **M2** Sources CRUD, destination URL SSRF policy, AES-256-GCM secrets, zero-downtime rotation, audit trail | ✔ written | DNS-resolution SSRF checks arrive with delivery (M4) |

## Deviations from the reviewed proposal

1. Integration tests use real Postgres/Redis from env URLs (CI service containers / local compose) instead of Testcontainers: simpler, same realism, needs no Docker-in-Docker.
2. `users` got RLS plus `register_user`/`get_login_credentials` functions (proposal omitted it; see ADR-0005).
3. Worker uses explicit RLS policies instead of BYPASSRLS (ADR-0005).
4. IDs use a SQL `uuid_generate_v7()` function (no extension; works on managed PG ≥ 13).
5. Added `erasableSyntaxOnly` to TS config so code stays portable to Node-native TypeScript.
