# WebhookLedger & Ops Relay

Multi-tenant webhook ingestion, delivery, retry, replay and reconciliation platform.
Fastify · PostgreSQL (RLS) · Redis/BullMQ · React · TypeScript strict.

> **Status: Milestone 1 of 8 (foundation).** Read [docs/architecture.md](docs/architecture.md) → *Implementation status* for exactly what exists today. Nothing below is claimed unless it is listed as implemented there.

## Quick start (new machine)

Requirements: Node ≥ 22.12, pnpm 10 (`corepack enable`), Docker.

```bash
cp .env.example .env
pnpm install                 # first run creates pnpm-lock.yaml: commit it (CI and Dockerfiles use --frozen-lockfile)
docker compose up --build    # postgres, redis, migrate (one-shot), api, worker, web
curl localhost:3000/readyz   # {"status":"ok","checks":{"postgres":"ok","redis":"ok"}}
open http://localhost:8080   # dashboard shell showing live readiness
```

Develop without containers for the apps:

```bash
docker compose up -d postgres redis
set -a; . ./.env; set +a
pnpm db:migrate
pnpm dev:api & pnpm dev:worker & pnpm dev:web
```

## Quality gates

```bash
pnpm build && pnpm typecheck && pnpm lint
pnpm test:unit
pnpm test:integration        # needs DATABASE_URL_{OWNER,APP,WORKER} + migrated DB (see CI job)
```

## Layout

| Path | Purpose |
|---|---|
| `apps/api` | HTTP API (Fastify) |
| `apps/worker` | Outbox relay, delivery, reaper, reconciler (processors arrive in M4) |
| `apps/web` | Operations dashboard (React + Tailwind) |
| `packages/domain` | Pure logic, no I/O: state machine now; HMAC, retry, SSRF rules, RBAC later |
| `packages/shared` | Zod contracts and API envelope types |
| `packages/db` | Pool, tenant-scoped transaction helper |
| `db/` | SQL migrations, role bootstrap, seed |
| `tests/` | Integration (real Postgres) and E2E (Playwright, M6) |
| `docs/` | Architecture, schema, security, ADRs, runbook |

## Documentation

[architecture](docs/architecture.md) · [database schema](docs/database-schema.md) · [API](docs/api-documentation.md) · [security](docs/security.md) · [testing](docs/testing-strategy.md) · [deployment](docs/deployment.md) · [runbook](docs/operational-runbook.md) · [ADRs](docs/decisions/)
