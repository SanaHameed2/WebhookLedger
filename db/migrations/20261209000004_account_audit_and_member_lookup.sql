-- Up Migration
-- M2 additions.

-- Account-level audit events (register/login/logout) have no tenant. Allow the API role to append them,
-- but only about the acting user. They remain invisible through any tenant context (tenant_id IS NULL
-- never matches app_tenant_id()).
CREATE POLICY audit_account_insert ON audit_logs FOR INSERT TO wl_app
  WITH CHECK (tenant_id IS NULL AND actor_id = app_user_id());

-- Adding an existing user to a workspace by email. users is RLS-protected (no directory), so this
-- single narrow entry point returns an id only, for enabled users.
CREATE FUNCTION find_user_id_by_email(p_email text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id FROM users WHERE email = lower(p_email) AND disabled_at IS NULL
$$;
REVOKE ALL ON FUNCTION find_user_id_by_email(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION find_user_id_by_email(text) TO wl_app;
