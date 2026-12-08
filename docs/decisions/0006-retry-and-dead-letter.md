# ADR-0006: Retry, backoff and dead-letter behaviour

**Status:** Accepted (implementation in M4)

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
