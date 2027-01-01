-- Up Migration
-- Records key use. The API role cannot UPDATE api_keys without a tenant context (RLS), and the key is not yet
-- tied to a tenant when it authenticates, so the update runs in a SECURITY DEFINER function that only sets last_used_at.
CREATE FUNCTION touch_api_key(p_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE api_keys SET last_used_at = now() WHERE id = p_id
$$;
REVOKE ALL ON FUNCTION touch_api_key(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION touch_api_key(uuid) TO wl_app;
