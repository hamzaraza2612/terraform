-- Bunyaad core schema.
-- Tenant tables carry org_id and are protected by row-level security (RLS).
-- The API connects as role bunyaad_app, which does not own the tables, so RLS always applies to it.
-- Each request sets app.org_id inside its transaction; rows of other orgs are invisible.

CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------- global (not tenant) tables
CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email            citext NOT NULL UNIQUE,
  name             text NOT NULL DEFAULT '',
  password_hash    text,
  github_id        bigint UNIQUE,
  email_verified   boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  ip          text,
  user_agent  text
);
CREATE INDEX ON sessions (user_id);

CREATE TABLE email_tokens (            -- magic links and email verification
  token_hash  text PRIMARY KEY,
  email       citext NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('login', 'verify')),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);

-- ---------------------------------------------------------------- tenants
CREATE TABLE orgs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text NOT NULL,
  slug                 citext NOT NULL UNIQUE,
  plan                 text NOT NULL DEFAULT 'free',
  billing_provider     text,
  billing_customer_id  text,
  subscription_id      text,
  subscription_status  text,
  seats                int NOT NULL DEFAULT 1,
  region               text NOT NULL DEFAULT 'us',
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'developer', 'viewer', 'billing')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX ON memberships (user_id);

CREATE TABLE invites (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email        citext NOT NULL,
  role         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  invited_by   uuid REFERENCES users(id),
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  project_id    uuid,
  role          text NOT NULL DEFAULT 'developer',
  expires_at    timestamptz,
  last_used_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name         text NOT NULL,
  cloud        text NOT NULL CHECK (cloud IN ('aws', 'azure', 'gcp', 'oci', 'do')),
  region       text NOT NULL,
  git_repo     text,                  -- owner/name
  git_branch   text NOT NULL DEFAULT 'main',
  git_path     text NOT NULL DEFAULT 'infra',
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz,
  UNIQUE (org_id, name)
);

CREATE TABLE design_versions (         -- append-only history of a design
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version     int NOT NULL,
  graph       jsonb NOT NULL,
  files       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- generated code: {"main.tf": "..."}
  cost_month  numeric(12,2),
  message     text NOT NULL DEFAULT '',
  author_id   uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, version)
);

CREATE TABLE comments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id   uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_ref     text,
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  author_id    uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);

CREATE TABLE environments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id         uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name               text NOT NULL,
  requires_approval  boolean NOT NULL DEFAULT false,
  cloud_auth         jsonb NOT NULL DEFAULT '{}'::jsonb,  -- e.g. {"aws_role_arn": "..."}; never secrets
  agent_pool_id      uuid,
  drift_hours        int,             -- null = drift checks off
  last_drift_at      timestamptz,
  state_lock         jsonb,           -- OpenTofu lock info while a run holds the state
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);

CREATE TABLE state_versions (          -- OpenTofu state, encrypted with the org's key
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  environment_id  uuid NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  serial          bigint NOT NULL DEFAULT 0,
  sealed          bytea NOT NULL,
  run_id          uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON state_versions (environment_id, created_at DESC);

CREATE TABLE agent_pools (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name          text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  last_seen_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id      uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_id  uuid NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  version_id      uuid NOT NULL REFERENCES design_versions(id),
  kind            text NOT NULL CHECK (kind IN ('plan', 'apply', 'drift', 'destroy')),
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'needs_approval', 'running', 'succeeded', 'failed', 'canceled')),
  requested_by    uuid REFERENCES users(id),
  approved_by     uuid REFERENCES users(id),
  agent_pool_id   uuid,
  claimed_by      text,
  summary         jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz
);
CREATE INDEX ON runs (status, created_at);
CREATE INDEX ON runs (project_id, created_at DESC);

CREATE TABLE run_logs (
  run_id  uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  org_id  uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  seq     int NOT NULL,
  line    text NOT NULL,
  at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE git_connections (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  provider         text NOT NULL CHECK (provider IN ('github', 'gitlab', 'bitbucket', 'azure_devops')),
  account          text NOT NULL,
  installation_id  bigint,          -- GitHub App installation
  token_sealed     bytea,           -- personal/project access token, encrypted
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider)
);

CREATE TABLE usage_daily (
  org_id  uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  day     date NOT NULL DEFAULT current_date,
  metric  text NOT NULL,
  value   bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, day, metric)
);

CREATE TABLE billing_events (          -- idempotent webhook log
  event_id     text PRIMARY KEY,
  provider     text NOT NULL,
  org_id       uuid,
  type         text NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (               -- append-only; see trigger below
  id           bigserial PRIMARY KEY,
  org_id       uuid NOT NULL,
  actor_id     uuid,
  actor_kind   text NOT NULL DEFAULT 'user',
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  ip           text,
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb,
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log (org_id, at DESC);

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- ---------------------------------------------------------------- row-level security
CREATE FUNCTION app_org() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['memberships','invites','api_tokens','projects','design_versions','comments',
                           'environments','state_versions','agent_pools','runs','run_logs','git_connections',
                           'usage_daily','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
  END LOOP;
END $$;
ALTER TABLE orgs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON orgs USING (id = app_org()) WITH CHECK (id = app_org());

-- ---------------------------------------------------------------- cross-tenant lookups
-- The few queries that must cross tenants run through these owner-defined functions,
-- each returning only what the caller is allowed to know.
CREATE FUNCTION user_orgs(p_user uuid)
RETURNS TABLE (org_id uuid, name text, slug citext, plan text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT o.id, o.name, o.slug, o.plan, m.role FROM memberships m JOIN orgs o ON o.id = m.org_id
  WHERE m.user_id = p_user ORDER BY o.created_at $$;

CREATE FUNCTION member_role(p_org uuid, p_user uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT role FROM memberships WHERE org_id = p_org AND user_id = p_user $$;

CREATE FUNCTION create_org(p_user uuid, p_name text, p_slug text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE o uuid;
BEGIN
  INSERT INTO orgs (name, slug) VALUES (p_name, p_slug) RETURNING id INTO o;
  INSERT INTO memberships (org_id, user_id, role) VALUES (o, p_user, 'owner');
  RETURN o;
END $$;

CREATE FUNCTION resolve_api_token(p_hash text)
RETURNS TABLE (token_id uuid, org_id uuid, user_id uuid, project_id uuid, role text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE api_tokens SET last_used_at = now()
  WHERE token_hash = p_hash AND (expires_at IS NULL OR expires_at > now())
  RETURNING id, org_id, user_id, project_id, role $$;

CREATE FUNCTION resolve_agent(p_hash text) RETURNS TABLE (pool_id uuid, org_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE agent_pools SET last_seen_at = now() WHERE token_hash = p_hash RETURNING id, org_id $$;

CREATE FUNCTION accept_invite(p_hash text, p_user uuid, p_email citext) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE i invites;
BEGIN
  SELECT * INTO i FROM invites WHERE token_hash = p_hash AND accepted_at IS NULL AND expires_at > now() FOR UPDATE;
  IF NOT FOUND OR i.email <> p_email THEN RETURN NULL; END IF;
  INSERT INTO memberships (org_id, user_id, role) VALUES (i.org_id, p_user, i.role)
    ON CONFLICT (org_id, user_id) DO NOTHING;
  UPDATE invites SET accepted_at = now() WHERE id = i.id;
  RETURN i.org_id;
END $$;

-- Workers claim the next run across all tenants (managed pool: agent_pool_id IS NULL).
CREATE FUNCTION claim_run(p_worker text, p_pool uuid) RETURNS TABLE (run_id uuid, org_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE runs r SET status = 'running', started_at = now(), claimed_by = p_worker
  WHERE r.id = (
    SELECT id FROM runs
    WHERE status = 'queued' AND agent_pool_id IS NOT DISTINCT FROM p_pool
    ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING r.id, r.org_id $$;

CREATE FUNCTION drift_due() RETURNS TABLE (environment_id uuid, org_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT id, org_id FROM environments
  WHERE drift_hours IS NOT NULL
    AND (last_drift_at IS NULL OR last_drift_at < now() - make_interval(hours => drift_hours)) $$;

CREATE FUNCTION org_by_billing(p_provider text, p_customer text, p_org uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN p_org IS NOT NULL THEN (SELECT id FROM orgs WHERE id = p_org)
              ELSE (SELECT id FROM orgs WHERE billing_provider = p_provider AND billing_customer_id = p_customer LIMIT 1) END $$;

CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
