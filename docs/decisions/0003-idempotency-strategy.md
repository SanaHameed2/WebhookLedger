# ADR-0003: Idempotency via database unique constraint

**Status:** Accepted

## Context
Sources retry and duplicate. We need a single authoritative duplicate decision that survives crashes, concurrent requests and multiple API instances.

## Decision
`UNIQUE (source_id, idempotency_key)` on `events`; ingest uses `INSERT … ON CONFLICT DO NOTHING RETURNING`. Same key + same payload hash → `200 duplicate:true`; same key + different hash → `409 idempotency_conflict`. Replay-attack protection = signed timestamp window (±5 min) + this dedupe, so no separate nonce store. Consumers are idempotent via compare-and-set on `(id, delivery_generation, status)` and `UNIQUE (event_id, attempt_no)`.

## Alternatives considered
- **Redis SETNX keys:** fast but not durable, and creates a second source of truth that can disagree with Postgres.
- **Separate nonce table for replay protection:** more state for no extra guarantee given idempotency keys are mandatory.

## Consequences
+ Correct under races by construction.
- Idempotency key is part of the signed material and is mandatory for senders. Keys are retained as long as the event row exists (retention doc).

## Addendum (M3)

- Signed material is `timestamp "." idempotencyKey "." rawBody`. It is injective only if neither of the first two fields can contain `.`: timestamps are digits and **idempotency keys may not contain dots**. This was caught by a unit test (key `a.b` + body `c` collided with key `a` + body `b.c`). The key alphabet is `A-Za-z0-9_:~+=/@-`.
- Rate limiting runs after authentication so strangers cannot consume a sender's quota.
