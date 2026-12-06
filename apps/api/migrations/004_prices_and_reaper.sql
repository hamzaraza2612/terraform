-- Live price lists: one row per sync run (written by the worker), read by the API.
CREATE TABLE price_snapshots (
  id            bigserial PRIMARY KEY,
  generated_at  timestamptz NOT NULL,
  body          jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, DELETE ON price_snapshots TO bunyaad_app;
GRANT USAGE ON SEQUENCE price_snapshots_id_seq TO bunyaad_app;

-- Runs whose runner died: mark failed after the timeout so environments are not blocked forever.
CREATE FUNCTION reap_runs(p_minutes int) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int;
BEGIN
  UPDATE runs SET status = 'failed', finished_at = now(),
         summary = coalesce(summary, '{}'::jsonb) || '{"error":"runner stopped responding"}'::jsonb
  WHERE status = 'running' AND started_at < now() - make_interval(mins => p_minutes);
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE environments e SET state_lock = NULL WHERE (state_lock->>'By') LIKE 'run:%'
     AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.environment_id = e.id AND r.status = 'running');
  RETURN n;
END $$;
GRANT EXECUTE ON FUNCTION reap_runs(int) TO bunyaad_app;

-- A one-run runner (ECS task) may read only the run it was started for.
CREATE FUNCTION run_org(p_run uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$ SELECT org_id FROM runs WHERE id = p_run AND status = 'running' $$;
GRANT EXECUTE ON FUNCTION run_org(uuid) TO bunyaad_app;
