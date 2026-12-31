# WebhookLedger & Ops Relay

A multi-tenant service that receives signed webhooks, stores them, delivers them to your destination, retries failures, and lets you replay them from a dashboard.

**Live demo**

- Dashboard: https://webhookledger-web.onrender.com
- API: https://webhookledger.onrender.com (health: `/healthz`, readiness: `/readyz`)

The free hosting plan sleeps when idle, so the first request can take up to a minute.

Fastify · PostgreSQL (row-level security) · Redis/BullMQ · React · TypeScript (strict)

![Dashboard: stats, sources and delivery attempts](docs/dashboard.png)

## What it does

- **Signed ingest:** HMAC-SHA256 with a timestamp window and idempotency keys. `202` is sent only after the event is committed.
- **Reliable delivery:** transactional outbox, at-least-once delivery, backoff with jitter, dead-letter state. Exactly-once is not claimed.
- **Recovery:** lease reaper, reconciler, per-destination circuit breaker and rate limit.
- **Safety:** tenant isolation in the database, role-based access, encrypted signing secrets, SSRF checks, redirects never followed.
- **Dashboard:** workspaces, sources (pause, rotate secret, delete), events, attempts, replay and stats.

## How it works

```
sender ──signed POST──▶ API ──▶ PostgreSQL (events + outbox)
                                     │
                         worker: outbox relay → BullMQ → destination
```

PostgreSQL is the source of truth; Redis only schedules. In the free deployment the worker runs inside the API process (`RUN_WORKER_INLINE=true`).

## Deployment

| Part | Service |
|---|---|
| API + worker | Render Web Service (Docker, `apps/api/Dockerfile`) |
| Dashboard | Render Static Site (`apps/web`), `/api/*` rewritten to the API |
| PostgreSQL | Neon (free) |
| Redis | Redis Cloud (free, `noeviction`) |

## Run locally

Requirements: Node 22.12 or newer, pnpm 10, PostgreSQL 17 and Redis (on Windows, Memurai). Redis must use `maxmemory-policy noeviction`.

1. Copy `.env.example` to `.env` and set `SECRETS_KEK_V1`.
2. Create the database roles `wl_owner`, `wl_app`, `wl_worker` and the `webhookledger` database (see `db/init/00-roles.sh`).
3. `pnpm install`, then `pnpm db:migrate`.
4. Run `pnpm dev:api`, `pnpm dev:worker` and `pnpm dev:web` in separate terminals.
5. Open http://localhost:5173, create an account, a workspace and a source.

To test delivery locally, set `ALLOW_DEV_DESTINATIONS=true` (development only), use `http://localhost:4000/hook` as the destination, and run `node scripts/test-event.mjs <sourceId> <signingSecret>`.

A `docker-compose.yml` is included, but its full runtime boot has not been verified.

## Verification

- CI on GitHub: lint, typecheck, unit tests, integration tests (PostgreSQL 17 and Redis 7) and Docker image builds pass on `main`.
- Local: 117 unit tests and 112 integration tests pass.
- Deployed: `/readyz` reports `postgres` and `redis` as `ok`. A signed event was delivered to an external receiver with `HTTP 200`.
- Retries, replay and the circuit breaker were checked by hand: a destination that was down got retried until it came back.

## Not included yet

API keys, a members screen in the dashboard, automated UI tests, and payload encryption at rest.

## Documentation

[architecture](docs/architecture.md) · [database schema](docs/database-schema.md) · [API](docs/api-documentation.md) · [security](docs/security.md) · [testing](docs/testing-strategy.md) · [deployment](docs/deployment.md) · [runbook](docs/operational-runbook.md) · [decisions](docs/decisions/)
