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
