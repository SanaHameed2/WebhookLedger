# Architecture

## System

```
Sources ──HMAC POST──▶ API ──TX(events+outbox)──▶ PostgreSQL (source of truth)
Dashboard ──cookie──▶ API                              ▲  │ SKIP LOCKED
                                         Worker: outbox relay → BullMQ(Redis) → delivery → destination
                                                 lease reaper · reconciler · retention*

* no implementation status is recorded for retention
```

Postgres is the source of truth. Redis only schedules; losing Redis delays work but loses no events (outbox + reconciler, ADR-0004).

## Layering

`domain` (pure) ← `shared` (contracts) ← `db` (I/O) ← `apps/*`. HTTP handlers stay thin; domain logic never imports a framework or driver.

## Verification

Last local run (Windows, PostgreSQL 17, Memurai as the Redis-compatible server, Node 24):

- Lint and typecheck passed.
- Unit tests: 117/117 passed.
- Integration tests: 112/112 passed in 9 files.

Checked by hand in the browser: a signed event was delivered, failed deliveries were retried until the receiver came back, and replay, source management and stats worked.

Not verified: CI on the latest commits (not pushed; last recorded green run was at the end of M1), runs against Redis itself, image builds for the latest code, and `docker compose up` runtime boot.

## Guarantees

| Guarantee | Status |
|---|---|
| Durable persistence before acknowledging ingest | **Implemented (M3)**: 202 is sent only after COMMIT |
| Duplicate detection by DB unique constraint | **Implemented (M3)**, concurrent race test passed |
| Atomic event + outbox write | **Implemented (M3)**, rollback test passed |
| At-least-once delivery to destinations | **Implemented (M4a, M4b)**. **Exactly-once is not claimed** |
| Idempotent consumer (CAS on generation/attempt/status; `UNIQUE(event_id, attempt_no)`) | **Implemented (M4a)**, racing-workers test passed |
| Tenant isolation at DB level (RLS, fail-closed) | **Implemented**, integration tests passed locally |
| Worker crash recovery (BullMQ stall + DB lease reaper) | **Implemented (M4b)**, expired-lease test passed |
| Concurrent replay protection (`UNIQUE(aggregate_id, generation, type)` + CAS) | **Implemented**, concurrent replay test passed |
| Per-key ordering | **Not provided.** `source_timestamp`/`source_sequence` are passed to the destination |
| Multi-region, KMS, payload encryption at rest | Out of scope (documented gaps) |

## Implementation status

| Area | Status | Notes |
|---|---|---|
| Monorepo, strict TS, lint config | Done | |
| Migrations, RLS, triggers, roles, grants | Done | Applied to the local test database |
| **M2** Auth, sessions, CSRF, login throttling, workspaces, RBAC, last-admin rule | Done | |
| **M2** Sources CRUD, destination URL SSRF policy, AES-256-GCM secrets, rotation, audit trail | Done | |
| **M3** Signed ingest, idempotency, transactional outbox, rate limits, backpressure | Done | |
| **M4a** Outbox relay, delivery worker, retries, dead-letter, replay generations | Done | Delivery-time SSRF blocking tested; redirects are not followed (unit test) |
| **M4b** Lease reaper, reconciler, circuit breaker, per-destination rate limit | Done | |
| **M5a** Events list, detail, attempts, stats, replay API | Done | |
| **M5** Web dashboard | Done, checked by hand | Login, workspaces, sources, events, detail, replay, stats. No automated UI tests |

## Deviations from the reviewed proposal

1. Integration tests use real Postgres/Redis from env URLs (CI service containers / local services) instead of Testcontainers: simpler, same realism, needs no Docker-in-Docker.
2. `users` got RLS plus `register_user`/`get_login_credentials` functions (proposal omitted it; see ADR-0005).
3. Worker uses explicit RLS policies instead of BYPASSRLS (ADR-0005).
4. IDs use a SQL `uuid_generate_v7()` function (no extension; works on managed PG ≥ 13).
5. Added `erasableSyntaxOnly` to TS config so code stays portable to Node-native TypeScript.