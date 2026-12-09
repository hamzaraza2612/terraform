"""Full Docker Compose stack on a real Docker host: build, start, and use it like a customer.

Run from the repository root on a DISPOSABLE host with Docker, systemd and internet (CI does):
    sudo python3 tests/compose_smoke.py
It writes .env (scripts/setup-env.sh), installs the job firewall, runs `docker compose up -d --build`, then checks:
database and migrations, health, sign-up and login, project creation, design save, code generation and export
(browser), a plan run in a job container, the production apply gate, reviewed-plan approval and the apply,
logs, runner cleanup, restart persistence, and backup/restore. Prints PASS/FAIL/NOT VERIFIED; exit 1 on FAIL.
It tears the stack down (volumes included) at the end. Never run it on a server with real data.
"""
import json, os, re, subprocess, sys, time, urllib.error, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = "http://localhost:8080"   # must match PUBLIC_URL in .env (the API checks Origin)
fails = []
def ok(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {str(detail)[-1500:]}"), flush=True)
    if not cond: fails.append(name)
def nv(name, why): print(f"NOT VERIFIED {name}: {why}", flush=True)
def sh(*a, check=True, input=None, timeout=1800):
    r = subprocess.run(list(a), cwd=ROOT, capture_output=True, text=input is None or isinstance(input, str), input=input, timeout=timeout)
    if check and r.returncode: raise RuntimeError(f"{a}: {r.stdout}\n{r.stderr}")
    return r
def dc(*a, **k): return sh("docker", "compose", *a, **k)
def psql(q): return dc("exec", "-T", "db", "psql", "-U", "bunyaad", "-d", "bunyaad", "-tAc", q).stdout.strip()

class Client:
    def __init__(self): self.cookie = ""
    def req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        h = {"origin": BASE, **({"content-type": "application/json"} if data else {}), **({"cookie": self.cookie} if self.cookie else {})}
        r = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
        try: resp = urllib.request.urlopen(r, timeout=30); status = resp.status
        except urllib.error.HTTPError as e: resp = e; status = e.code
        for c in resp.headers.get_all("set-cookie") or []:
            if c.startswith("bny_session="): self.cookie = c.split(";")[0]
        raw = resp.read().decode()
        try: return status, json.loads(raw)
        except ValueError: return status, raw
    def get(self, p): return self.req("GET", p)
    def post(self, p, b=None): return self.req("POST", p, b if b is not None else {})

def wait_health(secs=240):
    t0 = time.time()
    while time.time() - t0 < secs:
        try:
            if urllib.request.urlopen(BASE + "/healthz", timeout=5).status == 200: return True
        except Exception: pass
        time.sleep(2)
    return False

def wait_run(c, org, rid, want, secs=300):
    t0 = time.time(); st = None
    while time.time() - t0 < secs:
        st = c.get(f"/api/orgs/{org}/runs/{rid}")[1]
        if st.get("run", {}).get("status") in want: return st
        time.sleep(2)
    return st

def main():
    if os.geteuid() != 0: print("run as root (firewall install)"); sys.exit(2)
    sh("docker", "compose", "down", "-v", "--remove-orphans", check=False)
    if not (ROOT / ".env").exists(): sh("./scripts/setup-env.sh")
    env = (ROOT / ".env").read_text()
    if "AUTH_RATE_LIMIT" not in env: (ROOT / ".env").write_text(env + "\nAUTH_RATE_LIMIT=1000\n")

    # ---- build and start
    cfg = dc("config", "-q", check=False)
    ok("docker compose config is valid", cfg.returncode == 0, cfg.stderr)
    b = dc("build", check=False, timeout=3600)
    ok("every compose image builds", b.returncode == 0, b.stderr[-2000:])
    if b.returncode: return
    if sh("bash", "-c", "ps -p 1 -o comm= | grep -q systemd", check=False).returncode == 0:
        fw = sh("./scripts/install-runner-firewall.sh", check=False)
        ok("job firewall installed as a boot service", fw.returncode == 0, fw.stdout + fw.stderr)
    else:
        sh("./scripts/runner-firewall.sh"); nv("firewall boot service", "no systemd here; installed the rules directly")
    up = dc("up", "-d", check=False, timeout=900)
    ok("docker compose up -d starts the stack", up.returncode == 0, up.stderr[-2000:])
    ok("api answers /healthz", wait_health(), dc("logs", "--tail", "50", "api", check=False).stdout)
    svc = dc("ps", "--format", "json", check=False).stdout
    states = {}
    for line in svc.splitlines():
        try: j = json.loads(line); states[j["Service"]] = j["State"]
        except Exception: pass
    ok("db, api, worker and orchestrator are running", all(states.get(s) == "running" for s in ("db", "api", "worker", "orchestrator")), states)
    files = sorted(p.name for p in (ROOT / "apps/api/migrations").glob("*.sql"))
    applied = psql("SELECT string_agg(name, ',' ORDER BY name) FROM schema_migrations").split(",")
    ok(f"database initialised: all {len(files)} migrations applied", applied == files, (files, applied))
    forced = psql("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND (c.relname='orgs' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='org_id')) AND NOT (c.relrowsecurity AND c.relforcerowsecurity)")
    ok("every tenant table has RLS and FORCE RLS", forced == "0", forced)
    pf = dc("exec", "-T", "api", "node", "dist/preflight.js", check=False)
    ok("go-live check inside the api container: the database part passes",
       all(x in pf.stdout for x in ("PASS  Database reachable", "PASS  All database migrations applied", "PASS  Row-level security on every tenant table", "PASS  FORCE row-level security")), pf.stdout)
    ok("go-live check says NOT READY for this test setup (http URL, email to the log, template legal pages)", pf.returncode == 1 and "NOT READY" in pf.stdout, pf.stdout[-800:])

    # ---- browser: sign-up, project, design save, code generation and export
    email, pw = "owner@example.com", "a long enough password"
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            br = p.chromium.launch(); ctx = br.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True); pg = ctx.new_page()
            for attempt in range(3):   # first load right after start can be slow (fonts, cold caches)
                pg.goto(BASE + "/", wait_until="networkidle")
                try: pg.wait_for_selector("#authf", timeout=30000); break
                except Exception:
                    if attempt == 2: raise
            pg.click("[data-cl=auth-mode]"); pg.fill("#a-email", email); pg.fill("#a-name", "Owner"); pg.fill("#a-pw", pw); pg.click("#a-go")
            pg.wait_for_selector(".hero, .pgrid", timeout=20000)
            ok("sign-up in the browser", "Create your first project" in pg.inner_text("main") or pg.locator(".pgrid").count() > 0)
            pg.click(".hero [data-cl=new-project] >> nth=0"); pg.wait_for_selector("#npf")
            pg.fill("#np-name", "smoke"); pg.click(".np-c:has-text('AWS')"); pg.click("#npf button")
            pg.wait_for_selector(".ptabs [data-page=design][aria-current=page]", timeout=20000)
            ok("project created in the browser", pg.evaluate("BNY.S.cloud") == "aws")
            if pg.is_visible("#helppop"): pg.click("#helppop .btn.pri")
            pg.evaluate("()=>{for(const t of ['aws_vpc','aws_subnet','aws_instance','aws_s3_bucket']) BNY.addNode(t); BNY.placeNew(); BNY.render()}")
            pg.keyboard.press("Control+s"); pg.wait_for_timeout(1500)
            ok("design saved as version 1", "v1" in pg.inner_text("#top"), pg.inner_text("#top"))
            pg.click(".ptabs [data-page=code]"); pg.wait_for_timeout(500)
            ok("code generated (file list)", pg.locator(".cp-f").count() >= 5)
            with pg.expect_download() as dl: pg.click("[data-sh=dlzip]")
            data = Path(dl.value.path()).read_bytes()
            ok("export: zip with main.tf", data[:2] == b"PK" and b"main.tf" in data)
            br.close()
    except ImportError:
        nv("browser flow", "playwright is not installed")

    c = Client()
    s, me = c.post("/api/auth/login", {"email": email, "password": pw})
    ok("login over the API", s == 200 and me.get("orgs"), (s, me))
    org = me["orgs"][0]["id"]
    projects = c.get(f"/api/orgs/{org}/projects")[1].get("projects", [])
    pid = next((p["id"] for p in projects if p["name"] == "smoke"), None)
    ok("project is stored on the server", pid is not None, projects)
    pbase = f"/api/orgs/{org}/projects/{pid}"
    info = c.get(pbase)[1]
    ok("version 1 is stored with the generated files", info.get("latest", {}).get("version") == 1, info.get("latest"))

    # ---- a plan run on the real orchestrator, in a job container
    simple = {"main.tf": 'resource "terraform_data" "smoke" {\n  input = "compose"\n}\n'}
    s, v = c.post(f"{pbase}/versions", {"graph": {"nodes": [{}]}, "files": simple, "base_version": 1})
    ok("save version 2 over the API", s == 200, v)
    s, r = c.post(f"{pbase}/runs", {"environment": "dev", "kind": "plan"})
    ok("plan requested", s == 200, r); rid = r.get("run", {}).get("id")
    st = wait_run(c, org, rid, {"succeeded", "failed"})
    ok("plan ran in a job container and succeeded", st and st["run"]["status"] == "succeeded", st and (st["run"], st.get("logs", [])[-10:]))
    lines = [l["line"] for l in (st or {}).get("logs", [])]
    ok("run logs are stored and shown", any("tofu" in l for l in lines) and any("terraform_data.smoke" in l for l in lines), lines[-15:])
    time.sleep(3)
    left = sh("docker", "ps", "-aq", "--filter", "label=bunyaad.role=job").stdout.strip()
    ok("runner cleanup: no job container left", left == "", left)

    # ---- production gate, then reviewed-plan approval with managed apply switched on for this test
    psql(f"UPDATE orgs SET plan = 'team' WHERE id = '{org}'")
    s, r = c.post(f"{pbase}/runs", {"environment": "staging", "kind": "apply"})
    ok("production server: managed apply refused until verified (MANAGED_APPLY unset)", s == 403 and r.get("error") == "managed_apply_disabled", (s, r))
    (ROOT / ".env").write_text((ROOT / ".env").read_text() + "\nMANAGED_APPLY=enabled-after-verification\n")
    dc("up", "-d", "api", "worker", "orchestrator"); ok("api back after the setting change", wait_health())
    s, r = c.post(f"{pbase}/runs", {"environment": "prod", "kind": "apply"})
    ok("apply requested on prod", s == 200, (s, r)); rid = r.get("run", {}).get("id")
    st = wait_run(c, org, rid, {"needs_approval", "failed"})
    run = (st or {}).get("run", {})
    ok("prod apply stops for review with a sealed plan", run.get("status") == "needs_approval" and re.fullmatch(r"[0-9a-f]{64}", run.get("plan_sha256") or ""), run)
    s, a = c.post(f"/api/orgs/{org}/runs/{rid}/approve", {"plan_sha256": "0" * 64})
    ok("approving a different plan hash is refused", s == 409, (s, a))
    s, a = c.post(f"/api/orgs/{org}/runs/{rid}/approve", {"plan_sha256": run.get("plan_sha256")})
    ok("approving the exact plan (sole admin)", s == 200, (s, a))
    st = wait_run(c, org, rid, {"succeeded", "failed"})
    ok("the approved plan is applied in a job container", st and st["run"]["status"] == "succeeded", st and (st["run"], [l["line"] for l in st.get("logs", [])][-10:]))
    time.sleep(3)
    ok("runner cleanup after apply: no job container left", sh("docker", "ps", "-aq", "--filter", "label=bunyaad.role=job").stdout.strip() == "")
    serial = psql(f"SELECT count(*) FROM state_versions WHERE environment_id = (SELECT id FROM environments WHERE project_id = '{pid}' AND name = 'prod')")
    ok("state stored for prod (encrypted state backend)", serial not in ("", "0"), serial)

    # ---- restart persistence
    dc("restart"); ok("stack restarts", wait_health())
    c2 = Client(); s, _ = c2.post("/api/auth/login", {"email": email, "password": pw})
    ok("after restart: login works", s == 200)
    ok("after restart: project, versions and runs are still there", c2.get(pbase)[1].get("latest", {}).get("version") == 2
       and len(c2.get(f"{pbase}/runs")[1].get("runs", [])) >= 2)

    # ---- backup and restore (docs/OPERATIONS.md procedure)
    s, sv = c2.req("PUT", f"{pbase}/environments/{[e for e in c2.get(pbase)[1]['environments'] if e['name']=='dev'][0]['id']}/variables/db_password", {"value": "s3cret", "sensitive": True})
    ok("a sensitive variable saved before the backup", s == 200, sv)
    raw = subprocess.run(["docker", "compose", "exec", "-T", "db", "pg_dump", "-U", "bunyaad", "-Fc", "bunyaad"], cwd=ROOT, capture_output=True).stdout
    ok("backup taken with pg_dump", raw[:5] == b"PGDMP", raw[:20])
    c2.post(f"/api/orgs/{org}/projects", {"name": "after-backup", "cloud": "aws"})
    dc("stop", "api", "worker", "orchestrator")
    dc("exec", "-T", "db", "dropdb", "-U", "bunyaad", "bunyaad"); dc("exec", "-T", "db", "createdb", "-U", "bunyaad", "bunyaad")
    rr = subprocess.run(["docker", "compose", "exec", "-T", "db", "pg_restore", "-U", "bunyaad", "-d", "bunyaad"], cwd=ROOT, input=raw, capture_output=True)
    ok("pg_restore completes", rr.returncode == 0, rr.stderr[-1500:])
    dc("up", "-d"); ok("stack back after the restore", wait_health())
    c3 = Client(); s, _ = c3.post("/api/auth/login", {"email": email, "password": pw})
    names = [p["name"] for p in c3.get(f"/api/orgs/{org}/projects")[1].get("projects", [])]
    ok("restored: login works and the data is the backup's (smoke present, after-backup absent)", s == 200 and "smoke" in names and "after-backup" not in names, names)
    env_dev = [e for e in c3.get(pbase)[1]["environments"] if e["name"] == "dev"][0]
    vars_ = c3.get(f"{pbase}/environments/{env_dev['id']}/variables")[1]
    ok("restored: encrypted variables still decrypt with the same MASTER_KEY", "db_password" in json.dumps(vars_), vars_)
    s, r = c3.post(f"{pbase}/runs", {"environment": "dev", "kind": "plan"})
    st = wait_run(c3, org, r.get("run", {}).get("id"), {"succeeded", "failed"})
    ok("restored: a plan still runs end to end", st and st["run"]["status"] == "succeeded", st and st["run"])

if __name__ == "__main__":
    try: main()
    except Exception as e:
        ok("smoke test ran to the end", False, repr(e))
    finally:
        if fails: print(sh("docker", "compose", "logs", "--tail", "60", check=False).stdout[-6000:])
        if os.environ.get("KEEP_STACK") != "1":
            sh("docker", "compose", "down", "-v", "--remove-orphans", check=False)
    print(len(fails), "failed")
    sys.exit(1 if fails else 0)
