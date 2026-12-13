# ADR-0006: Retry, backoff and dead-letter behaviour

**Status:** Accepted. Implemented in M4a with one change (see Amendment).

## Context
Destinations fail transiently or permanently; naive retries cause retry storms.

## Decision
Full-jitter exponential backoff `random(0, min(cap, base·2^n))`, per-source `max_attempts`, per-destination circuit breaker and rate limit. Exhaustion sets `events.status='dead'` — **the database state is the dead-letter queue** (queryable, replayable, audited). A `deliveries-dlq` BullMQ queue mirrors dead events for visibility/metrics only. Permanent errors (e.g. SSRF-blocked, 4xx other than 408/429) go dead without exhausting retries. Replay increments `delivery_generation`.

## Alternatives considered
- **BullMQ failed set as DLQ:** not queryable by tenant, evicted by retention settings, not part of Postgres transactions.
- **Equal jitter / decorrelated jitter:** viable; full jitter chosen for best spreading under correlated failures.

## Consequences
+ Dead letters are first-class, tenant-scoped, auditable.
- Two representations (DB + mirror queue) must stay consistent; DB wins on conflict.

## Amendment (M4a)

- **The `deliveries-dlq` mirror queue was dropped.** Nothing consumes it, so it would only be an unbounded set of waiting jobs, and BullMQ offers no size cap for it. The database state (`events.status = 'dead'` + `dead_at` + an `event.dead_lettered` audit row) is the dead-letter queue; metrics (M7) read it from Postgres.
- **Retries are scheduled by us, not by BullMQ.** Retry state lives in Postgres (`retrying`, `next_attempt_at`, `delivery_attempts`); a delayed job with id `eventId_generation_attemptNo` is added *after* the transaction commits. If that add fails, the M4b reconciler recreates the job. BullMQ's own `attempts` is only a safety net for infrastructure errors *before* the claim.
- Job id = `eventId_generation_attemptNo`. The consumer's claim is `UPDATE ... WHERE attempt_count = attemptNo - 1 AND status IN ('queued','retrying')`, so any duplicate or stale job for an attempt that already ran is a no-op.
- Permanent failures (other 4xx, 3xx, SSRF-blocked, deleted source, no secret, purged payload) skip the retry budget and go straight to `dead`.
