-- Up Migration
-- Row-Level Security, defence-in-depth triggers, SECURITY DEFINER entry points, least-privilege grants.
--
-- Model:
--   * Objects are owned by wl_owner (migrator). Owners bypass RLS, so we do NOT use FORCE ROW LEVEL SECURITY;
--     the runtime roles are never owners.
--   * wl_app (API): every tenant table is filtered by app.tenant_id. No context => 0 rows (fail closed).
--   * wl_worker: needs cross-tenant scans (outbox, lease reaper, retention). It gets explicit
--     `TO wl_worker USING (true)` policies on only the tables it needs, plus narrow table grants.
--   * Pre-tenant lookups (ingest by source id, API key auth, tenant creation) go through
--     SECURITY DEFINER functions that expose the minimum columns.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wl_app')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wl_worker') THEN
    RAISE EXCEPTION 'roles wl_app and wl_worker must exist before migrating (see db/init/00-roles.sh, docs/deployment.md)';
  END IF;
END $$;

-- ---------- context helpers ----------
CREATE FUNCTION app_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- ---------- event state-machine enforcement (mirror of packages/domain/src/event-state.ts) ----------
CREATE FUNCTION events_enforce_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF (OLD.status::text, NEW.status::text) IN (
      ('received','queued'), ('queued','processing'),
      ('processing','delivered'), ('processing','retrying'), ('processing','dead'), ('processing','queued'),
      ('retrying','processing'), ('retrying','dead'),
      ('delivered','queued'), ('dead','queued')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid event status transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER events_status_transition BEFORE UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION events_enforce_transition();

-- Identity columns of an event are immutable.
CREATE FUNCTION events_immutable_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.source_id <> OLD.source_id
     OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.payload_sha256 <> OLD.payload_sha256 THEN
    RAISE EXCEPTION 'event identity columns are immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER events_identity_immutable BEFORE UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION events_immutable_identity();

-- ---------- append-only audit log ----------
CREATE FUNCTION audit_logs_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_append_only();
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_append_only();

-- ---------- RLS: tenant isolation ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_memberships','event_sources','source_secrets','api_keys',
                           'events','delivery_attempts','outbox_events','audit_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO wl_app
                    USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())', t);
  END LOOP;
END $$;

-- A user may always see their OWN memberships (needed to list "my workspaces" before choosing a tenant).
CREATE POLICY own_memberships ON tenant_memberships FOR SELECT TO wl_app USING (user_id = app_user_id());

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_visible ON tenants FOR SELECT TO wl_app
  USING (id = app_tenant_id()
         OR id IN (SELECT tenant_id FROM tenant_memberships WHERE user_id = app_user_id()));
CREATE POLICY tenant_update ON tenants FOR UPDATE TO wl_app
  USING (id = app_tenant_id()) WITH CHECK (id = app_tenant_id());
-- No INSERT policy for wl_app on tenants: creation goes through create_tenant().

-- ---------- RLS: worker (explicit, table-by-table; not BYPASSRLS) ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['events','delivery_attempts','outbox_events','event_sources','source_secrets','audit_logs','tenants'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = t AND relrowsecurity) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    END IF;
    EXECUTE format('CREATE POLICY worker_access ON %I FOR ALL TO wl_worker USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- ---------- SECURITY DEFINER entry points ----------
-- Ingest: resolve a public source id to its tenant WITHOUT a tenant context and without widening wl_app.
CREATE FUNCTION resolve_source(p_source_id uuid)
RETURNS TABLE (r_source_id uuid, r_tenant_id uuid, r_status source_status, r_max_payload_bytes int, r_rate_limit_per_min int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.tenant_id, s.status, s.max_payload_bytes, s.rate_limit_per_min
  FROM event_sources s JOIN tenants t ON t.id = s.tenant_id
  WHERE s.id = p_source_id AND s.deleted_at IS NULL AND t.deleted_at IS NULL
$$;

-- Ingest: verification secrets (active + non-expired previous). Returns ciphertext only; decryption is in-app.
CREATE FUNCTION resolve_source_secrets(p_source_id uuid)
RETURNS TABLE (r_version int, r_ciphertext bytea, r_nonce bytea, r_key_id text, r_status secret_status)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT v.version, v.ciphertext, v.nonce, v.key_id, v.status
  FROM source_secrets v
  WHERE v.source_id = p_source_id
    AND v.status IN ('active', 'previous')
    AND (v.expires_at IS NULL OR v.expires_at > now())
$$;

-- API-key auth: look up by public prefix; caller compares hash in constant time.
CREATE FUNCTION resolve_api_key(p_prefix text)
RETURNS TABLE (r_id uuid, r_tenant_id uuid, r_key_hash bytea, r_role tenant_role)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT k.id, k.tenant_id, k.key_hash, k.role
  FROM api_keys k
  WHERE k.prefix = p_prefix AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
$$;

-- Tenant creation: tenant row + first admin membership, atomically.
CREATE FUNCTION create_tenant(p_name text, p_slug text, p_user_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO tenants (name, slug) VALUES (p_name, p_slug) RETURNING id INTO v_id;
  INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES (v_id, p_user_id, 'admin');
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION resolve_source(uuid), resolve_source_secrets(uuid), resolve_api_key(text),
                       create_tenant(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_source(uuid), resolve_source_secrets(uuid), resolve_api_key(text),
                          create_tenant(text, text, uuid) TO wl_app;
GRANT EXECUTE ON FUNCTION app_tenant_id(), app_user_id() TO wl_app, wl_worker;

-- ---------- least-privilege grants ----------
GRANT USAGE ON SCHEMA public TO wl_app, wl_worker;

-- API
GRANT SELECT, INSERT, UPDATE         ON users, tenants, event_sources, source_secrets, api_keys, sessions TO wl_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_memberships TO wl_app;
GRANT DELETE                         ON sessions TO wl_app;
GRANT SELECT, INSERT, UPDATE         ON events TO wl_app;           -- UPDATE: replay CAS only (state trigger guards it)
GRANT SELECT                         ON delivery_attempts TO wl_app;
GRANT SELECT, INSERT                 ON outbox_events TO wl_app;
GRANT SELECT, INSERT                 ON audit_logs TO wl_app;

-- Worker
GRANT SELECT, UPDATE ON events TO wl_worker;
GRANT SELECT, INSERT ON delivery_attempts TO wl_worker;
GRANT SELECT, INSERT, UPDATE ON outbox_events TO wl_worker;
GRANT SELECT ON event_sources, source_secrets, tenants TO wl_worker;
GRANT INSERT ON audit_logs TO wl_worker;

-- ---------- users: no cross-tenant directory ----------
-- wl_app may read a user row only if it is the acting user or shares the CURRENT tenant.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_visible ON users FOR SELECT TO wl_app
  USING (id = app_user_id()
         OR id IN (SELECT user_id FROM tenant_memberships WHERE tenant_id = app_tenant_id()));
CREATE POLICY users_update_self ON users FOR UPDATE TO wl_app
  USING (id = app_user_id()) WITH CHECK (id = app_user_id());
-- Registration and login happen before any context exists: dedicated minimal entry points.
CREATE FUNCTION register_user(p_email text, p_password_hash text, p_display_name text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO users (email, password_hash, display_name) VALUES (lower(p_email), p_password_hash, p_display_name)
  RETURNING id
$$;
CREATE FUNCTION get_login_credentials(p_email text)
RETURNS TABLE (r_user_id uuid, r_password_hash text, r_disabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.password_hash, u.disabled_at IS NOT NULL FROM users u WHERE u.email = lower(p_email)
$$;
REVOKE ALL ON FUNCTION register_user(text, text, text), get_login_credentials(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION register_user(text, text, text), get_login_credentials(text) TO wl_app;
-- Direct INSERT on users is no longer needed by the API.
REVOKE INSERT ON users FROM wl_app;
