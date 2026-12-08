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
| Durable persistence before acknowledging ingest | Designed (M3) |
| Duplicate detection by DB unique constraint | **Schema implemented & tested in CI (M1)**; ingest path M3 |
| Atomic event + outbox write | Schema ready; ingest M3 |
| At-least-once delivery to destinations | Designed (M4). **Exactly-once is not claimed** |
| Idempotent consumer (CAS on generation/status; `UNIQUE(event_id, attempt_no)`) | Constraint implemented; worker M4 |
| Tenant isolation at DB level (RLS, fail-closed) | **Implemented, tested against real roles in CI** |
| Worker crash recovery (BullMQ stall + DB lease reaper) | Designed (M4) |
| Concurrent replay protection (`UNIQUE(aggregate_id, generation, type)` + CAS) | Constraint implemented; replay endpoint M5 |
| Per-key ordering | **Not provided.** `source_timestamp`/`source_sequence` are passed to the destination |
| Multi-region, KMS, payload encryption at rest | Out of scope (documented gaps) |

## Implementation status (end of M1)

| Area | Done | Not yet |
|---|---|---|
| Monorepo, strict TS, lint config | ✔ | |
| Migrations (11 tables incl. sessions/api_keys/source_secrets), RLS, triggers, roles, grants | ✔ written | Applied/verified only by CI or your local `docker compose` (see testing-strategy) |
| API skeleton: request/correlation ids, error envelope, `/healthz`, `/readyz`, redacting logger | ✔ | Auth, tenants, sources (M2) |
| Worker skeleton: config, health server, graceful shutdown | ✔ | Relay, processors, reaper (M4) |
| Web shell reading real `/readyz` | ✔ | Everything else (M5) |
| Dockerfiles, compose, CI | ✔ written | Not executed by the author (no Docker in the authoring sandbox) |

## Deviations from the reviewed proposal

1. Integration tests use real Postgres/Redis from env URLs (CI service containers / local compose) instead of Testcontainers: simpler, same realism, needs no Docker-in-Docker.
2. `users` got RLS plus `register_user`/`get_login_credentials` functions (proposal omitted it; see ADR-0005).
3. Worker uses explicit RLS policies instead of BYPASSRLS (ADR-0005).
4. IDs use a SQL `uuid_generate_v7()` function (no extension; works on managed PG ≥ 13).
5. Added `erasableSyntaxOnly` to TS config so code stays portable to Node-native TypeScript.
