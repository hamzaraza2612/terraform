"""The go-live check must say NOT READY for a broken or unsafe configuration and READY for a complete one.
Runs `npm run preflight` with controlled settings (never the CI runner's own). With PREFLIGHT_DB set it also
checks a real, migrated database (migrations applied, row-level security on every tenant table).
Prints PASS/FAIL lines; exit 1 on any failure."""
import base64, os, subprocess, sys, tempfile
from pathlib import Path

API = Path(__file__).resolve().parent.parent / "apps" / "api"
fails = []
def ok(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {str(detail)[-1500:]}"), flush=True)
    if not cond: fails.append(name)

def preflight(env, db=False):
    base = {"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", "/tmp")}
    r = subprocess.run(["npm", "run", "-s", "preflight", "--", *([] if db else ["--no-db"])], cwd=API, env={**base, **env}, capture_output=True, text=True, timeout=120)
    return r.returncode, r.stdout + r.stderr

key = subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"], capture_output=True, text=True, check=True).stdout
web = Path(tempfile.mkdtemp()); (web / "legal").mkdir()
for p in ("terms", "privacy", "refunds"): (web / "legal" / f"{p}.html").write_text(f"<h1>{p}</h1><p>Example Ltd, 1 Example Street. support@example.com</p>")
GOOD = {"NODE_ENV": "production", "PUBLIC_URL": "https://app.example.com", "MASTER_KEY": base64.b64encode(os.urandom(32)).decode(),
        "OIDC_PRIVATE_KEY": key, "DATABASE_URL": "postgres://owner:pw@db.example.com/bunyaad", "APP_DB_PASSWORD": "app-password",
        "RUNNER_MODE": "pool", "RUNNER_POOL_SECRET": "x" * 32, "EMAIL_PROVIDER": "resend", "RESEND_API_KEY": "re_test",
        "EMAIL_FROM": "Bunyaad <no-reply@example.com>", "WEB_DIR": str(web) + "/"}

code, out = preflight({})
ok("nothing configured: NOT READY, exit 1", code == 1 and "NOT READY" in out, out)
for what in ("PUBLIC_URL is a public https address", "MASTER_KEY is 32+ random bytes", "OIDC_PRIVATE_KEY is a PEM private key", "Owner database connection is set"):
    ok(f"nothing configured: FAIL line for '{what}'", any(l.startswith("FAIL") and what in l for l in out.splitlines()), out)

code, out = preflight(GOOD)
ok("complete settings without the database (--no-db): not a go-live result, exit 2", code == 2 and "NOT READY" not in out and "Database not checked" in out, out)

for label, change, what in [
    ("not production", {"NODE_ENV": "development"}, "NODE_ENV is production"),
    ("dev master key", {"MASTER_KEY": "ZGV2LW9ubHkt" + "A" * 40}, "MASTER_KEY"),
    ("http public URL", {"PUBLIC_URL": "http://app.example.com"}, "PUBLIC_URL"),
    ("customer code inside the worker", {"RUNNER_MODE": "local"}, "never runs inside the worker"),
    ("network policy switched off", {"RUNNER_NETWORK_POLICY": "off-unsafe-dev-only"}, "network policy is enforced"),
    ("short pool secret", {"RUNNER_POOL_SECRET": "short"}, "RUNNER_POOL_SECRET"),
    ("legal pages still templates", {"WEB_DIR": str(API.parent.parent) + "/"}, "Terms, privacy and refund pages"),
]:
    code, out = preflight({**GOOD, **change})
    ok(f"unsafe setting ({label}): NOT READY, exit 1", code == 1 and any(l.startswith("FAIL") and what in l for l in out.splitlines()), out)

db = os.environ.get("PREFLIGHT_DB")
def sql(url, *stmts):
    """Run statements with the server's own pg driver (no psql needed)."""
    js = "import pg from 'pg'; const c = new pg.Client({connectionString: process.argv[1]}); await c.connect(); for (const s of process.argv.slice(2)) await c.query(s); await c.end();"
    r = subprocess.run(["node", "--input-type=module", "-e", js, url, *stmts], cwd=API, capture_output=True, text=True, timeout=60)
    if r.returncode: raise RuntimeError(r.stderr)
def with_db(url, name):
    from urllib.parse import urlsplit, urlunsplit
    u = urlsplit(url); return urlunsplit(u._replace(path="/" + name))
if db:
    code, out = preflight({**GOOD, "DATABASE_URL": db}, db=True)
    ok("real migrated database: READY, exit 0 (reachable, every migration, RLS and FORCE RLS on every tenant table)",
       code == 0 and "PASS  All database migrations applied" in out and "PASS  Row-level security on every tenant table" in out
       and "PASS  FORCE row-level security on every tenant table" in out and "NOT READY" not in out, out)
    from urllib.parse import urlsplit
    src = urlsplit(db).path.lstrip("/")
    admin = with_db(db, "postgres")
    cases = [
        ("a migration not applied", ["DELETE FROM schema_migrations WHERE name = (SELECT max(name) FROM schema_migrations)"], "All database migrations applied"),
        ("no migration record at all", ["DROP TABLE schema_migrations"], "Could not read schema_migrations"),
        ("RLS disabled on a tenant table", ["ALTER TABLE runs DISABLE ROW LEVEL SECURITY"], "RLS off: runs"),
        ("FORCE RLS disabled on a tenant table", ["ALTER TABLE state_versions NO FORCE ROW LEVEL SECURITY"], "Not forced (the table owner bypasses tenant rules): state_versions"),
        ("RLS disabled on orgs", ["ALTER TABLE orgs DISABLE ROW LEVEL SECURITY"], "RLS off: orgs"),
        ("an empty database (schema missing)", ["DROP SCHEMA public CASCADE", "CREATE SCHEMA public"], "schema is missing or incomplete"),
    ]
    for i, (label, stmts, expect) in enumerate(cases):
        name = f"pf_neg_{i}"
        sql(admin, f"DROP DATABASE IF EXISTS {name}", f"CREATE DATABASE {name} TEMPLATE {src}")
        try:
            sql(with_db(db, name), *stmts)
            code, out = preflight({**GOOD, "DATABASE_URL": with_db(db, name)}, db=True)
            ok(f"real database with {label}: NOT READY, exit 1", code == 1 and "NOT READY" in out and expect in out, out)
        finally:
            sql(admin, f"DROP DATABASE IF EXISTS {name}")
    # a verification query that fails: a login role that may read schema_migrations but not the system catalog
    name = "pf_neg_query"
    sql(admin, f"DROP DATABASE IF EXISTS {name}", "DROP ROLE IF EXISTS pf_reader", "CREATE ROLE pf_reader LOGIN PASSWORD 'pf'", f"CREATE DATABASE {name} TEMPLATE {src}")
    try:
        sql(with_db(db, name), "GRANT SELECT ON schema_migrations TO pf_reader", "REVOKE SELECT ON pg_catalog.pg_class FROM PUBLIC")
        u = urlsplit(with_db(db, name))
        reader = u._replace(netloc="pf_reader:pf@" + u.netloc.split("@")[-1]).geturl()
        code, out = preflight({**GOOD, "DATABASE_URL": reader}, db=True)
        ok("RLS verification query that fails: NOT READY, exit 1 (never skipped)",
           code == 1 and "Could not verify" in out and "PASS  Row-level security" not in out and "PASS  All database migrations applied" in out, out)
    finally:
        sql(admin, f"DROP DATABASE IF EXISTS {name}", "DROP ROLE IF EXISTS pf_reader")
else:
    print("NOT VERIFIED database checks: PREFLIGHT_DB not set (CI sets it)")
print(len(fails), "failed")
sys.exit(1 if fails else 0)
