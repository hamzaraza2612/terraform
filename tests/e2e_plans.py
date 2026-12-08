"""Browser end-to-end test of reviewed-plan approvals (real API, Postgres, worker and OpenTofu, local runner).

Covers: plan generation and the review dialog; create/update/replace/delete counts; warnings and the
destructive-resource list; four-eyes approval; wrong plan hash; expired plan; design-change and
state-change invalidation; production destroy confirmation; rejection and cancellation; light and dark
themes at desktop and phone widths.
"""
import os, signal, subprocess, sys, time, urllib.request
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
API = ROOT / "apps" / "api"
DB = os.environ.get("E2E_DB", "postgres://postgres@localhost/bunyaad_e2e?host=/tmp/pg&port=5433").replace("/bunyaad_e2e", "/bunyaad_plans")
_u = urlsplit(DB); APP_DB = urlunsplit(_u._replace(netloc="bunyaad_app:bunyaad_app@" + _u.netloc.split("@", 1)[-1]))
PORT = 18383; BASE = f"http://127.0.0.1:{PORT}"; OUT = Path(os.environ.get("SHOTS", "/tmp/e2e-plans")); OUT.mkdir(parents=True, exist_ok=True)
env = {**os.environ, "DATABASE_URL": DB, "APP_DATABASE_URL": APP_DB, "PUBLIC_URL": BASE, "PORT": str(PORT), "RUNNER_MODE": "local",
       "AUTH_RATE_LIMIT": "1000", "RUNNER_WORKDIR": "/tmp/bunyaad-e2e-plans", "WEB_DIR": str(ROOT) + "/", "PRICING_ENABLED": "false"}
fails = []
def ok(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {str(detail)[:500]}"), flush=True)
    if not cond: fails.append(name)
def psql(sql): return subprocess.run(["psql", DB, "-tAc", sql], capture_output=True, text=True, check=True).stdout.strip()

V1 = {"main.tf": 'resource "terraform_data" "keep" { input = "same" }\nresource "terraform_data" "upd" { input = "a" }\n'
                 'resource "terraform_data" "repl" { triggers_replace = ["a"] }\nresource "terraform_data" "gone" {}\n'}
V2 = {"main.tf": 'resource "terraform_data" "keep" { input = "same" }\nresource "terraform_data" "upd" { input = "b" }\n'
                 'resource "terraform_data" "repl" { triggers_replace = ["b"] }\nresource "terraform_data" "added" {}\n'}
def vary(n): return {"main.tf": V2["main.tf"].replace('input = "b"', f'input = "b{n}"')}

admin = DB.replace("/bunyaad_plans", "/postgres")
subprocess.run(["psql", admin, "-qc", "DROP DATABASE IF EXISTS bunyaad_plans", "-c", "CREATE DATABASE bunyaad_plans"], check=True, capture_output=True)
srv = subprocess.Popen(["npx", "tsx", "src/server.ts"], cwd=API, env=env, stdout=open("/tmp/e2e-plans-api.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
wrk = None
try:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(80):
        try: opener.open(f"{BASE}/healthz", timeout=2); break
        except Exception: time.sleep(0.5)
    wrk = subprocess.Popen(["npx", "tsx", "src/worker.ts"], cwd=API, env=env, stdout=open("/tmp/e2e-plans-worker.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
    with sync_playwright() as p:
        b = p.chromium.launch(ignore_default_args=["--hide-scrollbars"])
        def user(email, scheme="light", vw=1440, vh=900):
            ctx = b.new_context(viewport={"width": vw, "height": vh}, color_scheme=scheme)
            pg = ctx.new_page(); errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
            r = pg.request.post(f"{BASE}/api/auth/signup", data={"email": email, "password": "a long enough password", "name": email.split("@")[0]})
            if r.status != 200: pg.request.post(f"{BASE}/api/auth/login", data={"email": email, "password": "a long enough password"})
            return pg, errs
        A, errsA = user("owner@example.com")
        org = A.request.get(f"{BASE}/api/me").json()["orgs"][0]["id"]
        psql(f"UPDATE orgs SET plan = 'team' WHERE id = '{org}'")
        B, errsB = user("second@example.com")
        uid_b = psql("SELECT id FROM users WHERE email = 'second@example.com'")
        psql(f"INSERT INTO memberships (org_id, user_id, role) VALUES ('{org}', '{uid_b}', 'admin') ON CONFLICT DO NOTHING")
        B.goto(f"{BASE}/?org={org}"); B.wait_for_timeout(1200)
        pid = A.request.post(f"{BASE}/api/orgs/{org}/projects", data={"name": "shop", "cloud": "aws"}).json()["project"]["id"]
        proj = f"/api/orgs/{org}/projects/{pid}"
        def save(files):
            latest = (A.request.get(f"{BASE}{proj}").json().get("latest") or {}).get("version", 0)
            return A.request.post(f"{BASE}{proj}/versions", data={"graph": {"nodes": []}, "files": files, "base_version": latest}).status
        def request(kind="apply"):
            return A.request.post(f"{BASE}{proj}/runs", data={"environment": "prod", "kind": kind}).json()["run"]["id"]
        def status(rid): return A.request.get(f"{BASE}/api/orgs/{org}/runs/{rid}").json()["run"]
        def wait(rid, want, secs=90):
            t0 = time.time()
            while time.time() - t0 < secs:
                s = status(rid)["status"]
                if s in want: return s
                time.sleep(1)
            return status(rid)["status"]
        def open_review(pg, rid):
            pg.goto(f"{BASE}/?org={org}#/p/{pid}/deploy"); pg.wait_for_selector(f"[data-cl=review][data-id='{rid}']", timeout=15000)
            pg.click(f"[data-cl=review][data-id='{rid}']"); pg.wait_for_selector("#rvf", timeout=10000)
        def approve(pg, confirm=None):
            if confirm is not None: pg.fill("#rv-confirm", confirm)
            pg.click("#rvf [data-cl=approve]"); pg.wait_for_timeout(900)
            return pg.inner_text("#toast")

        # 1. first apply (creates everything), approved by the second admin
        save(V1); r1 = request()
        ok("plan is generated and waits for review", wait(r1, {"needs_approval"}) == "needs_approval", status(r1))
        open_review(A, r1)
        ok("review dialog shows create counts", "4" in A.inner_text("#rvf .rv-counts"), A.inner_text("#rvf")[:300])
        ok("requester is told another admin must approve", "another admin" in A.inner_text("#rvf").lower())
        t = approve(A)
        ok("four-eyes: the requester cannot approve their own apply", "another admin must approve" in t.lower(), t)
        open_review(B, r1); t = approve(B)
        ok("second admin approves the exact plan", "approved" in t.lower(), t)
        ok("approved plan is applied", wait(r1, {"succeeded", "failed"}) == "succeeded", status(r1))

        # 2. create / update / replace / delete in production, with the destroy confirmation
        save(V2); r2 = request()
        wait(r2, {"needs_approval"})
        open_review(B, r2)
        cards = B.locator("#rvf .rv-count b").all_inner_texts()
        ok("counts: 1 create, 1 update, 1 replace, 1 destroy", cards == ["1", "1", "1", "1"], cards)
        txt = B.inner_text("#rvf")
        ok("destructive resources listed by address", "terraform_data.gone" in txt and "terraform_data.repl" in txt and "destroy" in txt and "replace" in txt, txt[:600])
        ok("warnings explain downtime and destruction", "replaced" in txt and "destroyed" in txt, txt[:600])
        ok("production destroy asks for the project name", B.is_visible("#rv-confirm"))
        for scheme, vw, vh in [("light", 1440, 900), ("dark", 1440, 900), ("light", 390, 844), ("dark", 390, 844)]:
            P, _ = user("second@example.com", scheme, vw, vh); P.goto(f"{BASE}/?org={org}"); P.wait_for_timeout(800)
            open_review(P, r2); P.screenshot(path=str(OUT / f"review-{scheme}-{vw}.png"))
            fit = P.evaluate("""(()=>{const f=document.querySelector('#rvf'),r=f.getBoundingClientRect();
              const over=[...f.querySelectorAll('.rv-row')].some(row=>{const a=row.querySelector('.mono').getBoundingClientRect(),s=row.querySelector('small').getBoundingClientRect();return a.right>s.left+1&&a.bottom>s.top+1&&s.bottom>a.top+1});
              const sc=[...document.querySelectorAll('#dlg *')].filter(e=>e.scrollWidth>e.clientWidth+1&&getComputedStyle(e).overflowX!=='visible').length;
              return {right:r.right, vw:innerWidth, inner_sideways:sc, overlap:over}})()""")
            ok(f"review dialog fits the screen, no sideways scrolling, no overlapping text ({scheme}, {vw}px)",
               fit["right"] <= fit["vw"] + 1 and fit["inner_sideways"] == 0 and not fit["overlap"], fit)
            tabs = P.evaluate("[...document.querySelectorAll('.ptabs button')].map(b=>b.getBoundingClientRect()).reduce((o,r,i,a)=>o||(i>0&&r.left<a[i-1].right-1),false)")
            ok(f"project tabs do not overlap ({scheme}, {vw}px)", not tabs)
            P.locator("#rvf [data-cl=approve]").scroll_into_view_if_needed()
            ok(f"approve button reachable ({scheme}, {vw}px)", P.locator("#rvf [data-cl=approve]").is_visible())
            P.context.close()
        t = approve(B)
        ok("approve without the project name is refused", "project name" in t.lower(), t)
        open_review(B, r2); t = approve(B, "shop")
        ok("approve with the project name succeeds", "approved" in t.lower(), t)
        ok("the destructive plan is applied", wait(r2, {"succeeded", "failed"}) == "succeeded", status(r2))
        ok("destroy confirmation is recorded", status(r2)["destroy_confirmed"] is True, status(r2))

        # 3. wrong plan hash (the page's hash no longer matches the server's)
        save(vary(3)); r3 = request(); wait(r3, {"needs_approval"})
        open_review(B, r3)
        B.evaluate("document.querySelector('#rvf [data-cl=approve]').dataset.sha = 'f'.repeat(64)")
        t = approve(B)
        ok("approving a different plan hash is refused", "not the plan you reviewed" in t.lower(), t)
        # 4. expired plan
        psql(f"UPDATE runs SET plan_expires_at = now() - interval '1 minute' WHERE id = '{r3}'")
        open_review(B, r3); t = approve(B)
        ok("an expired plan cannot be approved", "expired" in t.lower(), t)
        ok("expired plan is marked expired", status(r3)["status"] == "expired", status(r3))
        # 5. design change after the plan
        r4 = request(); wait(r4, {"needs_approval"}); save(vary(4))
        open_review(B, r4); t = approve(B)
        ok("a design change invalidates the plan", "design changed" in t.lower(), t)
        # 6. state change after the plan
        r5 = request(); wait(r5, {"needs_approval"})
        psql(f"UPDATE runs SET state_serial = state_serial + 7 WHERE id = '{r5}'")
        open_review(B, r5); t = approve(B)
        ok("a state change invalidates the plan", "state changed" in t.lower(), t)
        # 7. rejection
        r6 = request(); wait(r6, {"needs_approval"})
        open_review(B, r6); B.click("#rvf [data-cl=reject]"); B.wait_for_timeout(900)
        ok("rejecting a plan works", status(r6)["status"] == "rejected", status(r6))
        # 8. cancellation from the runs table
        r7 = request(); wait(r7, {"needs_approval"})
        A.goto(f"{BASE}/?org={org}#/p/{pid}/deploy"); A.wait_for_selector(f"[data-cl=cancel][data-id='{r7}']", timeout=15000)
        A.click(f"[data-cl=cancel][data-id='{r7}']"); A.wait_for_timeout(900)
        ok("cancelling a waiting plan works", status(r7)["status"] == "canceled", status(r7))
        ok("no page errors", not errsA and not errsB, errsA + errsB)
        b.close()
finally:
    for pr in (wrk, srv):
        if pr:
            try: os.killpg(pr.pid, signal.SIGTERM); pr.wait(10)
            except Exception: pass
print(len(fails), "failed")
sys.exit(1 if fails else 0)
