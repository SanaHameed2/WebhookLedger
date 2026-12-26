# WebhookLedger Handover

## Status

- M1 to M5 are implemented, including the web dashboard. API keys have no routes yet.
- Backend tests (local): unit 116/116, integration 112/112. Lint and typecheck passed on the dashboard code.
- Commits are local only (not pushed), so CI has not run on them. A git bundle is the backup.
- `docker compose up` has not been verified (this PC has 4 GB RAM).

## Run locally (Windows, without Docker)

PostgreSQL 17 and Memurai run as Windows services. Copy `.env.example` to `.env` and set `SECRETS_KEK_V1`.
For a local receiver set `ALLOW_DEV_DESTINATIONS=true` (development only).

1. `pnpm db:migrate`
2. `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web` (one window each), then open http://localhost:5173
3. Create a source with destination `http://localhost:4000/hook`
4. `node scripts/test-event.mjs <sourceId> <secret>`

Integration tests need `TEST_DATABASE_NAME=webhookledger_test` in `.env`; without it they write into the development database.

## Open items

- Push the branch and check CI.
- The lease reaper logged "skipped an event that settled concurrently" repeatedly for the same events on a
  development database polluted by test data. Not seen after recreating the database; cause not confirmed.
- The events list does not refresh by itself after a replay.
- Redirect handling on delivery has not been reviewed.
