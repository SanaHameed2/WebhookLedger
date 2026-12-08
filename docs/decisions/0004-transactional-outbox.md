# ADR-0004: Transactional outbox for event → queue handoff

**Status:** Accepted

## Context
Writing the event to Postgres and the job to Redis are two systems; a crash between them either loses the job or enqueues a job with no event (dual-write problem).

## Decision
The ingest transaction inserts `events` and `outbox_events` atomically. A relay in the worker claims unpublished rows with `FOR UPDATE SKIP LOCKED`, adds BullMQ jobs with deterministic `jobId = eventId:generation`, then marks them published. `UNIQUE (aggregate_id, generation, type)` prevents double scheduling (incl. concurrent replay). A reconciler republishes events stuck in `queued/retrying` with no live job (Redis data loss).

## Alternatives considered
- **Enqueue inside the request after commit:** loses jobs on crash.
- **CDC (Debezium/logical replication):** powerful but heavy operational footprint for this scope.
- **LISTEN/NOTIFY only:** not durable; may be added later purely as a latency wake-up.

## Consequences
+ No silent inconsistency; at-least-once publication.
- Publication latency = poll interval (~500 ms) unless wake-up added.
- **Semantics are at-least-once.** A crash after `add` but before commit re-publishes; consumers are idempotent (ADR-0003). Exactly-once is explicitly NOT claimed. Destinations may receive duplicates after a worker crash mid-request and must dedupe on `X-Ledger-Event-Id`.
