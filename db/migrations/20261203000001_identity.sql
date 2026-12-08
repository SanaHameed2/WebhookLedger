-- Up Migration
-- Identity: users, sessions, tenants, memberships.
-- Forward-only. Follow expand/contract for any later change (see docs/deployment.md).

-- UUIDv7 (time-ordered) for index locality; works on PG >= 13 without extensions.
CREATE FUNCTION uuid_generate_v7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE AS $$
  SELECT encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
              placing substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
              FROM 1 FOR 6),
      52, 1), 53, 1),
    'hex')::uuid
$$;

CREATE TYPE tenant_role AS ENUM ('admin', 'operator', 'viewer');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  display_name  text,
  disabled_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_lowercase CHECK (email = lower(email)),
  CONSTRAINT users_email_unique UNIQUE (email)
);

-- Server-side sessions. `id` is SHA-256 of the cookie token: a DB leak does not yield usable sessions.
CREATE TABLE sessions (
  id              bytea PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token_hash bytea NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  ip              inet,
  user_agent      text
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE tenants (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  slug       text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  -- payload retention in days; metadata/attempts are kept, payload is nulled afterwards.
  payload_retention_days int NOT NULL DEFAULT 30 CHECK (payload_retention_days BETWEEN 1 AND 365),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT tenants_slug_unique UNIQUE (slug)
);

CREATE TABLE tenant_memberships (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       tenant_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT memberships_unique UNIQUE (tenant_id, user_id)
);
CREATE INDEX memberships_user_idx ON tenant_memberships (user_id);

-- A tenant must always keep at least one admin.
CREATE FUNCTION enforce_last_admin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.role = 'admin' AND (TG_OP = 'DELETE' OR NEW.role <> 'admin') THEN
    IF NOT EXISTS (
      SELECT 1 FROM tenant_memberships
      WHERE tenant_id = OLD.tenant_id AND role = 'admin' AND id <> OLD.id
    ) THEN
      RAISE EXCEPTION 'tenant must keep at least one admin' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

CREATE TRIGGER memberships_last_admin
  BEFORE UPDATE OF role OR DELETE ON tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION enforce_last_admin();
