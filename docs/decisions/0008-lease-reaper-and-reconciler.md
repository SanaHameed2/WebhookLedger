# ADR 0008: Lease Reaper and Outbox Reconciler

- **Status:** Accepted (M4b Part 1)
- **Date:** 2026-12-24
- **Context:** If a BullMQ worker crashes after claiming a delivery lease, `events` rows can stay stuck in `delivering` with an expired `lease_expires_at`. Separately, `pending`, `queued`, or `failed` events can lose their unpublished `outbox_events` entry and never re-enqueue.

## Decision

1. **Lease Reaper (`apps/worker/src/reaper.ts`):** Run `reapOnce` inside a transaction using `SELECT ... FOR UPDATE SKIP LOCKED` with parameterized tenant filtering (`$2::uuid[] IS NULL OR tenant_id = ANY($2::uuid[])`). Record a failed `delivery_attempts` row (`trigger = 'reaper'`, `error_class = 'lease_expired'`), clear lease columns, and either transition the event to `dead` (when attempts are exhausted) or schedule a retry with a new `outbox_events` row.
2. **Outbox Reconciler (`apps/worker/src/reconciler.ts`):** Run `reconcileOnce` to find stale events missing an unpublished `outbox_events` row and re-enqueue a `DeliveryJob` (`{ eventId, tenantId, generation, attemptNo }`) with the remaining delay derived from `next_attempt_at`.
3. **Runtime Integration (`apps/worker/src/runtime.ts`):** Expose `reap()` and `reconcile()` on `Runtime` and register `lease-reaper` (default `15_000ms`) and `outbox-reconciler` (default `30_000ms`) loops in `start()`, drained before `worker.close()` in `stop()`.

## Consequences

- Crash recovery and orphaned outbox jobs self-heal without manual DB intervention.
- Circuit breaker, per-destination rate limiting, and queue limiter moves remain deferred to M4b Part 2.