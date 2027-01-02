-- Up Migration
-- The worker removes dead sessions without being able to read them: it gets no table grant, only this function.
CREATE FUNCTION purge_dead_sessions(p_limit int) RETURNS int
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH gone AS (
    DELETE FROM sessions WHERE id IN (
      SELECT id FROM sessions WHERE expires_at < now() OR revoked_at IS NOT NULL
      LIMIT p_limit FOR UPDATE SKIP LOCKED)
    RETURNING 1)
  SELECT count(*)::int FROM gone
$$;
REVOKE ALL ON FUNCTION purge_dead_sessions(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_dead_sessions(int) TO wl_worker;
