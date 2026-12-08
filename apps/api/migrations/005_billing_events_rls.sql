-- billing_events holds Paddle webhook payloads (customer names, emails, addresses).
-- It was left out of row-level security in 001; put it behind the same tenant rule as every other table.
ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON billing_events USING (org_id = app_org()) WITH CHECK (org_id = app_org());
