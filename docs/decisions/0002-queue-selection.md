# ADR-0002: BullMQ on Redis as the scheduling queue

**Status:** Accepted

## Context
We need delayed jobs, custom backoff, concurrency control and stalled-job recovery. Requirement names Redis + BullMQ.

## Decision
BullMQ for scheduling. **PostgreSQL remains the source of truth** for event state, attempts and the dead-letter state; Redis only holds *when to run next*. Redis must run with `maxmemory-policy noeviction` and AOF.

## Alternatives considered
- **Postgres-only queue (SKIP LOCKED / pg-boss):** one fewer system, strong transactional guarantees; but weaker delayed-job ergonomics and higher DB load at volume. A legitimate alternative.
- **SQS / RabbitMQ:** stronger durability SLAs, but a new infrastructure dependency and diverges from the stated stack.

## Consequences
+ Mature delayed/retry semantics.
- BullMQ has no native DLQ and per-key ordering (Groups) is a paid feature: see ADR-0006 and the documented ordering non-guarantee.
- Redis loss must be survivable: guaranteed by outbox + reconciler (ADR-0004), to be proven by an integration test in M4.
