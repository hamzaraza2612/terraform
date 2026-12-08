-- Reviewed-plan approvals: an apply or destroy first produces a real plan. The plan file is stored
-- encrypted, an approver approves that exact plan (by hash), and the runner applies those bytes.
ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_status_check;
ALTER TABLE runs ADD CONSTRAINT runs_status_check CHECK (status IN
  ('queued', 'needs_approval', 'running', 'succeeded', 'failed', 'canceled', 'rejected', 'expired'));

ALTER TABLE runs
  ADD COLUMN phase              text NOT NULL DEFAULT 'plan' CHECK (phase IN ('plan', 'apply')),
  ADD COLUMN plan_sealed        bytea,          -- the saved plan file, encrypted with the org key
  ADD COLUMN plan_sha256        text,           -- hash of the plan bytes as uploaded
  ADD COLUMN plan_summary       jsonb,          -- read by the server from the plan bytes, not reported by the runner
  ADD COLUMN plan_created_at    timestamptz,
  ADD COLUMN plan_expires_at    timestamptz,
  ADD COLUMN state_lineage      text,           -- state the plan was made against
  ADD COLUMN state_serial       bigint,
  ADD COLUMN approved_at        timestamptz,
  ADD COLUMN approval           text CHECK (approval IN ('manual', 'auto')),
  ADD COLUMN destroy_confirmed  boolean NOT NULL DEFAULT false,
  ADD COLUMN rejected_by        uuid REFERENCES users(id),
  ADD COLUMN rejected_at        timestamptz;

ALTER TABLE state_versions ADD COLUMN lineage text;

-- At most one apply/destroy per environment can be waiting or running. The API checks this too;
-- the index makes two simultaneous requests impossible rather than unlikely.
CREATE UNIQUE INDEX runs_one_active_change ON runs (environment_id)
  WHERE kind IN ('apply', 'destroy') AND status IN ('queued', 'needs_approval', 'running');

-- Plans waiting for approval expire; runs whose runner died are failed (their plan is not reused).
CREATE OR REPLACE FUNCTION reap_runs(p_minutes int) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int;
BEGIN
  UPDATE runs SET status = 'failed', finished_at = now(),
         summary = coalesce(summary, '{}'::jsonb) || '{"error":"runner stopped responding"}'::jsonb
  WHERE status = 'running' AND started_at < now() - make_interval(mins => p_minutes);
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE runs SET status = 'expired', finished_at = now()
  WHERE status = 'needs_approval' AND plan_expires_at IS NOT NULL AND plan_expires_at < now();
  UPDATE environments e SET state_lock = NULL WHERE (state_lock->>'By') LIKE 'run:%'
     AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.environment_id = e.id AND r.status = 'running');
  RETURN n;
END $$;
