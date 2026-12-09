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
ok("complete production settings: READY, exit 0", code == 0 and "READY" in out and "NOT READY" not in out, out)

for label, change, what in [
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
if db:
    code, out = preflight({**GOOD, "DATABASE_URL": db}, db=True)
    ok("real database: reachable, all migrations applied, row-level security on every tenant table",
       code == 0 and "PASS  Database reachable" in out and "PASS  All database migrations applied" in out and "PASS  Row-level security on every tenant table" in out, out)
else:
    print("INFO PREFLIGHT_DB not set: database checks skipped (CI sets it)")
print(len(fails), "failed")
sys.exit(1 if fails else 0)
