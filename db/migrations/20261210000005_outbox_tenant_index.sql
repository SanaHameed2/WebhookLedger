-- Up Migration
-- Backpressure check ("how many unpublished outbox rows does this tenant have?") must stay cheap exactly
-- when the backlog is large. The existing partial index is ordered by available_at only.
-- NOTE for large production tables: build this with CREATE INDEX CONCURRENTLY outside a transaction.
CREATE INDEX outbox_unpublished_tenant ON outbox_events (tenant_id) WHERE published_at IS NULL;
