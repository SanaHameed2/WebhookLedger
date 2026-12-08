-- Up Migration
-- Sources, secrets, API keys, events, delivery attempts, outbox, audit log.

CREATE TYPE source_status   AS ENUM ('active', 'paused', 'disabled');
CREATE TYPE secret_status   AS ENUM ('active', 'previous', 'revoked');
CREATE TYPE event_status    AS ENUM ('received', 'queued', 'processing', 'retrying', 'delivered', 'dead');
CREATE TYPE attempt_trigger AS ENUM ('auto', 'replay');
CREATE TYPE actor_type      AS ENUM ('user', 'api_key', 'system', 'source');

CREATE TABLE event_sources (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  destination_url    text NOT NULL CHECK (length(destination_url) <= 2048),
  status             source_status NOT NULL DEFAULT 'active',
  max_attempts       int NOT NULL DEFAULT 8   CHECK (max_attempts BETWEEN 1 AND 20),
  timeout_ms         int NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
  rate_limit_per_min int NOT NULL DEFAULT 600 CHECK (rate_limit_per_min BETWEEN 1 AND 100000),
  max_payload_bytes  int NOT NULL DEFAULT 262144 CHECK (max_payload_bytes BETWEEN 1024 AND 1048576),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  CONSTRAINT event_sources_id_tenant_unique UNIQUE (id, tenant_id)  -- target for composite FKs
);
-- Names unique per tenant among live sources only.
CREATE UNIQUE INDEX event_sources_tenant_name_live ON event_sources (tenant_id, name) WHERE deleted_at IS NULL;

-- Signing secrets, encrypted at rest (AES-256-GCM, envelope key id in key_id).
CREATE TABLE source_secrets (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL,
  source_id  uuid NOT NULL,
  version    int  NOT NULL,
  ciphertext bytea NOT NULL,
  nonce      bytea NOT NULL CHECK (length(nonce) = 12),
  key_id     text  NOT NULL,
  status     secret_status NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,            -- overlap window end for 'previous'
  revoked_at timestamptz,
  CONSTRAINT source_secrets_version_unique UNIQUE (source_id, version),
  CONSTRAINT source_secrets_source_fk FOREIGN KEY (source_id, tenant_id)
    REFERENCES event_sources (id, tenant_id) ON DELETE CASCADE
);
-- At most one active secret per source.
CREATE UNIQUE INDEX source_secrets_one_active ON source_secrets (source_id) WHERE status = 'active';

CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  prefix       text NOT NULL,                 -- public lookup part of the key
  key_hash     bytea NOT NULL,                -- SHA-256 of a 256-bit random key (no KDF needed for high entropy)
  role         tenant_role NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz,
  CONSTRAINT api_keys_prefix_unique UNIQUE (prefix)
);

CREATE TABLE events (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL,
  source_id           uuid NOT NULL,
  idempotency_key     text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 255),
  event_type          text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 255),
  payload             jsonb,                          -- nulled by retention job
  payload_sha256      bytea NOT NULL CHECK (length(payload_sha256) = 32),
  source_timestamp    timestamptz NOT NULL,           -- from signed header; ordering is NOT guaranteed
  source_sequence     bigint,                         -- optional, passed through to destination
  received_at         timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  status              event_status NOT NULL DEFAULT 'received',
  delivery_generation int NOT NULL DEFAULT 1,         -- bumped on replay; part of BullMQ jobId
  attempt_count       int NOT NULL DEFAULT 0,         -- total attempts across generations
  lease_expires_at    timestamptz,                    -- set while 'processing'
  next_attempt_at     timestamptz,
  last_error_class    text,
  delivered_at        timestamptz,
  dead_at             timestamptz,
  payload_purged_at   timestamptz,
  CONSTRAINT events_id_tenant_unique UNIQUE (id, tenant_id),
  -- THE duplicate-detection guarantee, enforced by the database.
  CONSTRAINT events_idempotency_unique UNIQUE (source_id, idempotency_key),
  CONSTRAINT events_source_fk FOREIGN KEY (source_id, tenant_id)
    REFERENCES event_sources (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT events_payload_purge_consistent CHECK (payload IS NOT NULL OR payload_purged_at IS NOT NULL)
);
CREATE INDEX events_tenant_recent    ON events (tenant_id, received_at DESC, id DESC);
CREATE INDEX events_tenant_status    ON events (tenant_id, status, received_at DESC, id DESC);
CREATE INDEX events_source_recent    ON events (source_id, received_at DESC);
CREATE INDEX events_lease_expiry     ON events (lease_expires_at) WHERE status = 'processing';
CREATE INDEX events_reconcile        ON events (updated_at) WHERE status IN ('queued', 'retrying');
CREATE INDEX events_retention_scan   ON events (received_at) WHERE payload IS NOT NULL;

CREATE TABLE delivery_attempts (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL,
  event_id            uuid NOT NULL,
  delivery_generation int  NOT NULL,
  attempt_no          int  NOT NULL,
  trigger             attempt_trigger NOT NULL DEFAULT 'auto',
  started_at          timestamptz NOT NULL,
  finished_at         timestamptz,
  outcome             text CHECK (outcome IN ('success','http_error','timeout','network_error','ssrf_blocked','circuit_open','internal_error')),
  http_status         int,
  latency_ms          int,
  error_class         text,
  error_message       text,         -- redacted before insert
  response_snippet    text CHECK (response_snippet IS NULL OR length(response_snippet) <= 2048),
  job_id              text,
  worker_id           text,
  -- Makes double-processing visible AND impossible to record twice.
  CONSTRAINT delivery_attempts_unique UNIQUE (event_id, attempt_no),
  CONSTRAINT delivery_attempts_event_fk FOREIGN KEY (event_id, tenant_id)
    REFERENCES events (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX delivery_attempts_tenant_started ON delivery_attempts (tenant_id, started_at DESC);
CREATE INDEX delivery_attempts_failures ON delivery_attempts (tenant_id, error_class, started_at DESC) WHERE outcome <> 'success';

CREATE TABLE outbox_events (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  aggregate_id     uuid NOT NULL,                  -- events.id
  generation       int  NOT NULL,
  type             text NOT NULL DEFAULT 'event.deliver',
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  available_at     timestamptz NOT NULL DEFAULT now(),
  published_at     timestamptz,
  publish_attempts int NOT NULL DEFAULT 0,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A (event, generation) can be scheduled at most once: concurrent replays cannot double-enqueue.
  CONSTRAINT outbox_unique_schedule UNIQUE (aggregate_id, generation, type)
);
CREATE INDEX outbox_unpublished ON outbox_events (available_at) WHERE published_at IS NULL;

CREATE TABLE audit_logs (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid REFERENCES tenants(id) ON DELETE RESTRICT,   -- NULL: account-level (e.g. login)
  actor_type    actor_type NOT NULL,
  actor_id      uuid,
  action        text NOT NULL,                    -- e.g. event.replay, source.secret.rotate
  resource_type text,
  resource_id   uuid,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,   -- must never contain secrets (redacted by app)
  request_id    text,
  ip            inet,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_tenant_created ON audit_logs (tenant_id, created_at DESC, id DESC);
CREATE INDEX audit_logs_resource       ON audit_logs (tenant_id, resource_type, resource_id, created_at DESC);
