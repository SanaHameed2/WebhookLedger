# WebhookLedger & Ops Relay

A multi-tenant service that receives signed webhooks, stores them, delivers them to your destination, retries failures, and lets you replay them from a dashboard. Workspaces can also be called from other systems with an API key.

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
- **Dashboard:** workspaces, members, sources (pause, rotate secret, delete), events, attempts, replay, stats, and API keys (admin only).
- **API keys:** `Authorization: Bearer wlk_...` authenticates read routes (events list, detail, attempts, stats) and replay, within the key's role. Keys are shown once, stored as SHA-256 hashes only, can be revoked, and record `last used`. Replays made with a key are audited as `api_key`.

## How it works

```
sender ──signed POST──▶ API ──▶ PostgreSQL (events + outbox)
                                     │
                         worker: outbox relay → BullMQ → destination
```

PostgreSQL is the source of truth; Redis only schedules. The worker normally runs as its own process. In the free deployment it runs inside the API process instead (`RUN_WORKER_INLINE=true`). Leave that unset if you start `pnpm dev:worker` yourself.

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
3. `pnpm install`, `pnpm --filter @wl/worker... build`, then `pnpm db:migrate`.
4. Run `pnpm dev:api`, `pnpm dev:worker` and `pnpm dev:web` in separate terminals.
5. Open http://localhost:5173, create an account, a workspace and a source.

To test delivery locally, set `ALLOW_DEV_DESTINATIONS=true` (development only), use `http://localhost:4000/hook` as the destination, and run `node scripts/test-event.mjs <sourceId> <signingSecret>`.

Calling the API with a key:

```bash
curl -H "Authorization: Bearer wlk_..." https://webhookledger.onrender.com/api/v1/tenants/<workspaceId>/events
```

When the schema changes, apply the new migrations (`pnpm db:migrate`) to every database before deploying the code that uses them.

A `docker-compose.yml` is included, but its full runtime boot has not been verified.

### Browser test

With PostgreSQL and Redis running, and `SECRETS_KEK_V1` and `ALLOW_DEV_DESTINATIONS=true` in `.env`:

```bash
pnpm exec playwright install chromium
pnpm test:e2e
```

Playwright starts the API, worker and dashboard. Outside CI it reuses any that are already running.

## Verification

- CI on GitHub: lint, typecheck, unit tests, integration tests (PostgreSQL 17 and Redis 7), the Playwright browser test and Docker image builds pass on `main`.
- Local: 121 unit tests and 124 integration tests pass.
- Deployed: `/readyz` reports `postgres` and `redis` as `ok`. A signed event was delivered to an external receiver with `HTTP 200`. A bearer API key reads events from the live API.
- Retries, replay and the circuit breaker were checked by hand: a destination that was down got retried until it came back.
- Browser end-to-end test (Playwright): register, workspace, source, signed event, visible in the dashboard.

## Not included yet

API keys for write routes beyond replay, an API key scope per source, automated UI tests beyond the single Playwright flow, and payload encryption at rest.

## Documentation

[architecture](docs/architecture.md) · [database schema](docs/database-schema.md) · [API](docs/api-documentation.md) · [security](docs/security.md) · [testing](docs/testing-strategy.md) · [deployment](docs/deployment.md) · [runbook](docs/operational-runbook.md) · [decisions](docs/decisions/)
