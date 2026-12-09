-- FORCE row-level security: the tenant rule applies to the table owner too, so a query made with the
-- owner connection (migrations, operators) cannot read across tenants by accident. Superusers still
-- bypass RLS (PostgreSQL rule): run the app's migrations as a non-superuser owner in production.
--
-- The few deliberate cross-tenant operations are SECURITY DEFINER functions. They now run as
-- bunyaad_definer: a role nobody can log in as, without BYPASSRLS, that the tenant tables admit through
-- an explicit policy. The app role cannot become it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bunyaad_definer') THEN
    CREATE ROLE bunyaad_definer NOLOGIN NOBYPASSRLS NOINHERIT;
  END IF;
END $$;
GRANT bunyaad_definer TO CURRENT_USER;          -- needed to hand the functions over below
GRANT USAGE ON SCHEMA public TO bunyaad_definer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO bunyaad_definer;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO bunyaad_definer;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bunyaad_definer;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE ON SEQUENCES TO bunyaad_definer;

DO $$
DECLARE t text; f regprocedure;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
  LOOP
    EXECUTE format('CREATE POLICY definer ON %I TO bunyaad_definer USING (true) WITH CHECK (true)', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bunyaad_definer', f);
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', f);
  END LOOP;
END $$;

-- The app role may call the definer functions but never create objects in the schema.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM bunyaad_app;
