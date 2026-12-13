# Testing strategy

| Layer | Tooling | Runs where | State at M1 |
|---|---|---|---|
| Unit | Vitest | `pnpm test:unit` | state machine, API health/ids/error envelope/config, worker health |
| Integration | Vitest + real Postgres (+ Redis from M4) | CI service containers / local compose | `tests/integration/schema.test.ts`: RLS fail-closed, cross-tenant read/write denial, users directory, SECURITY DEFINER functions, idempotency, composite FKs, outbox uniqueness, last-admin, state-machine trigger **vs domain for all 30 ordered pairs**, audit append-only, grants per role |
| E2E | Playwright | M6 | not started |

## What has actually been executed

At the end of M1, in the authoring sandbox (no network, no Postgres, no Docker): strict `tsc` on `packages/domain` and an exhaustive 36-pair check of the state machine. **Everything else, including the Vitest suites and all SQL, was written but not executed.** CI (`.github/workflows/ci.yml`) is the first place they run. First run may reveal defects; they will be fixed rather than hidden.

## Principles

- Test as the real runtime roles (`wl_app`, `wl_worker`), never as superuser, or RLS bugs are invisible.
- Assert failure paths (rollback, duplicates, rejected transitions), not only happy paths.
- No mocks for Postgres; Redis/destinations get real instances or an in-process HTTP server.

## Milestone 2 status

| Suite | Content | Executed so far |
|---|---|---|
| `packages/domain` unit | RBAC matrix, secret box (tamper/AAD/rotation), SSRF URL + IP policy, state machine | **Yes**: 34 tests, strict `tsc`, and mutation checks (removing the metadata-range block or the AAD check fails tests), run in the authoring sandbox via a minimal Vitest shim. Not yet run under real Vitest by the author |
| `apps/api` unit | rate limiter, tokens, CSRF derivation | Yes (shim), same caveat |
| `tests/integration/api.test.ts` | auth, CSRF, throttling, workspace isolation across all route families, RBAC over HTTP, last-admin rule, secret encryption at rest, rotation incl. concurrent rotations, SSRF rejection, audit content and pagination | **Not executed by the author** (needs real Postgres + argon2 + Fastify deps). First real run is yours or CI |

## Milestone 3 status

| Suite | Content | Executed so far |
|---|---|---|
| `packages/domain` hmac + json-limits | openssl-generated vector, every signed component, rotation, malformed headers, MAX_SIGNATURES, timestamp window, injective-encoding regression, JSON depth | **Yes** (shim): 60 domain tests total. Mutation checks: no-op compare, dropping the key from signed material, ignoring future timestamps, re-allowing dots: each fails tests |
| `apps/api` limiter unit | memory window, fail-open on error and on hang | **Yes** (shim) |
| `tests/integration/ingest.test.ts` | 202/200/409 semantics, 10-way concurrent duplicate, outbox atomicity via injected failure, forged/tampered/replayed/stale requests, indistinguishable unknown source, rotation + revocation, paused/deleted, payload rules, 413/415, per-source rate limit, per-tenant backpressure | **Not executed by the author** |
| `tests/integration/redis-limiter.test.ts` | counting, window roll, 50-way concurrency, TTL always set | **Not executed by the author**; skips itself when no Redis is reachable |

## Milestone 4a status

| Suite | Content | Executed so far |
|---|---|---|
| `packages/domain` retry, redact, keyringFromEnv | backoff ceiling/cap/jitter bounds/floor/Retry-After, status classification, dead-letter decision, secret redaction (incl. 5 MB hostile input), env keyring | **Yes** (shim). Found and fixed a lenient Retry-After parser (`Date.parse("-5")` was accepted). Mutations (jitter removed) fail tests |
| `apps/worker` safe DNS lookup | public passes in both Node callback shapes; any internal address blocks, also hidden among public ones; IP literals; ENOTFOUND; resolver errors | **Yes** (shim). Mutation "check only the first address" fails a test |
| `tests/integration/delivery.test.ts` | end-to-end signed delivery verified with the source secret, retries, dead-letter + audit, permanent 4xx, 429, timeout, SSRF at delivery, deleted source, 3-way racing consumers, replay generation, concurrent relays | **Not executed by the author** (needs Postgres, Redis, undici, BullMQ). Skips itself when Redis is unreachable |

### Test database

Integration tests can run against their own database so they never write into the development database.
Set `TEST_DATABASE_NAME=webhookledger_test` in `.env`, then once: `pnpm db:test:setup` and `pnpm db:migrate:test`.
`pnpm db:test:reset` drops and recreates it. CI does not set the variable and uses its own database.
