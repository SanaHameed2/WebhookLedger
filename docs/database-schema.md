# Database schema

Source of truth: `db/migrations/*.sql` (forward-only, run as `wl_owner`).

## Roles

| Role | Used by | RLS | Notes |
|---|---|---|---|
| `wl_owner` | migrations only | owner (bypasses) | never used at runtime |
| `wl_app` | API | enforced | no BYPASSRLS; no DELETE on events; no INSERT on users/attempts |
| `wl_worker` | worker | explicit `USING (true)` policies on 7 tables | no access to memberships, api_keys, sessions, users |

## Tables

`users`, `sessions`, `tenants`, `tenant_memberships`, `api_keys`, `event_sources`, `source_secrets`, `events`, `delivery_attempts`, `outbox_events`, `audit_logs`.

Key constraints:

| Constraint | Purpose |
|---|---|
| `events UNIQUE(source_id, idempotency_key)` | duplicate detection |
| composite FKs `(source_id, tenant_id)`, `(event_id, tenant_id)` | cross-tenant references impossible |
| `delivery_attempts UNIQUE(event_id, attempt_no)` | double-processing cannot record twice |
| `outbox_events UNIQUE(aggregate_id, generation, type)` | one schedule per (event, generation) |
| `source_secrets` partial unique on `status='active'` | one active secret per source |
| trigger `events_enforce_transition` | state machine in DB (mirrors `packages/domain`) |
| trigger `events_immutable_identity` | identity columns immutable |
| triggers on `audit_logs` | append-only (UPDATE/DELETE/TRUNCATE rejected, even for the owner) |
| trigger `enforce_last_admin` | tenant keeps ≥ 1 admin |

## Indexes (to be evaluated with EXPLAIN ANALYZE in M6)

`events(tenant_id, received_at DESC, id DESC)` and `(tenant_id, status, received_at DESC, id DESC)` serve the list/filter UI with keyset pagination; partial indexes serve the lease reaper (`status='processing'`), reconciler (`queued/retrying`), retention scan (`payload IS NOT NULL`) and unpublished outbox. **No EXPLAIN results are recorded yet**; do not treat index choices as validated until M6 adds the numbers here.

## Retention & deletion

- Tenants and sources are soft-deleted; FKs are `RESTRICT` where history matters.
- `payload` is nulled after `tenants.payload_retention_days` (default 30); metadata, attempts and audit are kept (retention job: M7).
- `audit_logs` cannot be deleted in-app. Long-term audit expiry will use partition drops by the owner (M7 decision).
