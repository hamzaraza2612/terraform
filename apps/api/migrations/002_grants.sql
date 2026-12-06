-- The API's own role: no table ownership, so row-level security always applies.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bunyaad_app') THEN
    CREATE ROLE bunyaad_app NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO bunyaad_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO bunyaad_app;
REVOKE UPDATE, DELETE ON audit_log FROM bunyaad_app;
REVOKE ALL ON schema_migrations FROM bunyaad_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO bunyaad_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO bunyaad_app;
