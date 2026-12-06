"""End-to-end test of the SaaS: real API + Postgres + worker running OpenTofu, driven in a browser.
Needs: Postgres at E2E_DB (owner URL), `tofu` on PATH, npm deps in apps/api.
Run: python3 tests/e2e_cloud.py
"""
import os, signal, subprocess, time, json, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
API = ROOT / "apps" / "api"
DB = os.environ.get("E2E_DB", "postgres://postgres@localhost/bunyaad_e2e?host=/tmp/pg&port=5433")
PORT = 18181
env = {**os.environ, "DATABASE_URL": DB, "APP_DATABASE_URL": DB.replace("postgres@", "bunyaad_app:bunyaad_app@"),
       "PUBLIC_URL": f"http://127.0.0.1:{PORT}", "PORT": str(PORT), "RUNNER_MODE": "local", "AUTH_RATE_LIMIT": "1000",
       "RUNNER_WORKDIR": "/tmp/bunyaad-e2e-runs", "WEB_DIR": str(ROOT) + "/"}
admin = DB.replace("/bunyaad_e2e", "/postgres")
subprocess.run(["psql", admin, "-qc", "DROP DATABASE IF EXISTS bunyaad_e2e", "-c", "CREATE DATABASE bunyaad_e2e"], check=True)
srv = subprocess.Popen(["npx", "tsx", "src/server.ts"], cwd=API, env=env, stdout=open("/tmp/e2e-api.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
wrk = None
fails = []
def ok(name, cond, info=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {info}"))
    if not cond: fails.append(name)
try:
    for _ in range(60):
        try: urllib.request.urlopen(f"http://127.0.0.1:{PORT}/healthz"); break
        except Exception: time.sleep(0.5)
    wrk = subprocess.Popen(["npx", "tsx", "src/worker.ts"], cwd=API, env=env, stdout=open("/tmp/e2e-worker.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
    with sync_playwright() as p:
        b = p.chromium.launch(); ctx = b.new_context(viewport={"width": 1440, "height": 900}, bypass_csp=True); pg = ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.goto(f"http://127.0.0.1:{PORT}/"); pg.wait_for_selector("#auth:not([hidden])", timeout=10000)
        ok("sign-in screen shown to visitors", pg.is_visible("#authf"))
        ok("name field hidden when signing in", not pg.is_visible("#a-namef"))
        ok("GitHub button hidden when not configured", not pg.is_visible("#a-gh"))
        pg.screenshot(path="/tmp/e2e-1-auth.png")
        pg.click("[data-cl=auth-mode]"); pg.fill("#a-email", "hamza@example.com"); pg.fill("#a-name", "Hamza"); pg.fill("#a-pw", "a long enough password")
        pg.click("#a-go"); pg.wait_for_selector("#newp", timeout=10000)
        ok("sign-up lands on projects", "Projects" in pg.inner_text("main"))
        pg.fill("#np-name", "web-shop"); pg.select_option("#np-cloud", "aws"); pg.click("#newp button")
        pg.wait_for_function("BNY.S.page==='design'", timeout=10000)
        ok("new project opens the designer", pg.evaluate("BNY.S.nodes.length") == 0)
        pg.evaluate("""()=>{const d=BNY.addNode('aws_vpc');BNY.addNode('aws_s3_bucket');BNY.render()}""")
        ok("unsaved changes shown", "Save" in pg.inner_text("#top"))
        pg.keyboard.press("Control+s"); pg.wait_for_timeout(800)
        ok("Ctrl+S saves version 1", "v1" in pg.inner_text("#top"), pg.inner_text("#top"))
        pg.screenshot(path="/tmp/e2e-2-design.png")
        # reload: project comes back from the server
        pg.reload(); pg.wait_for_function("BNY.S.page==='design' && BNY.S.nodes.length>0", timeout=10000)
        ok("design reloads from the server", pg.evaluate("BNY.S.nodes.length") >= 2)
        # deploy page: plan on dev with real OpenTofu (no cloud keys needed for planning resources? use terraform_data-free check)
        pg.click("[data-page=deploy]"); pg.wait_for_selector("text=Environments")
        pg.screenshot(path="/tmp/e2e-3-deploy.png", full_page=True)
        ok("apply disabled on free plan", pg.is_disabled("[data-cl=run][data-env=dev][data-kind=apply]"))
        pg.click("[data-cl=run][data-env=dev][data-kind=plan]")
        pg.wait_for_selector("#runlog", timeout=10000)
        pg.wait_for_function("document.querySelector('main').innerText.match(/succeeded|failed/)", timeout=120000)
        log = pg.inner_text("#runlog")
        ok("plan run executes and streams logs", "tofu init" in log, log[-500:])
        ok("run gets the state passphrase variable", "state_passphrase which is" not in log, log[-400:])
        pg.click("text=Cloud access and rules >> nth=0"); pg.wait_for_selector("text=state_passphrase")
        f = pg.locator(".cl-envf").first
        f.locator("[name=v_name]").fill("db_password"); f.locator("[name=v_value]").fill("s3cret-pass"); f.locator("[data-cl=var-add]").click()
        pg.wait_for_selector("text=db_password", timeout=10000)
        ok("secret variable saved, value hidden", "s3cret-pass" not in pg.inner_text("main"))
        pg.screenshot(path="/tmp/e2e-4-run.png", full_page=True)
        # team page
        pg.click("[data-page=team]"); pg.wait_for_selector("#inv")
        pg.fill("#inv-email", "sara@example.com"); pg.click("#inv button"); pg.wait_for_timeout(800)
        ok("invite appears as pending", "sara@example.com" in pg.inner_text("main"))
        pg.fill("#tok-name", "github-actions"); pg.click("#tok button"); pg.wait_for_timeout(800)
        ok("API token shown once", "bny_" in pg.inner_text("main"))
        ok("audit log lists actions", "design.save" in pg.inner_text("main"))
        pg.screenshot(path="/tmp/e2e-5-team.png", full_page=True)
        # billing page
        pg.click("[data-page=billing]"); pg.wait_for_selector(".cl-plan", timeout=10000)
        t = pg.inner_text("main")
        ok("plans and competitor prices shown", "$15" in t and "$39" in t and "Brainboard" in t, t[:300])
        pg.screenshot(path="/tmp/e2e-6-billing.png", full_page=True)
        # tenant isolation in the UI: a second user sees none of this
        pg2 = b.new_context(bypass_csp=True).new_page(); pg2.goto(f"http://127.0.0.1:{PORT}/"); pg2.wait_for_selector("#authf")
        pg2.click("[data-cl=auth-mode]"); pg2.fill("#a-email", "other@else.com"); pg2.fill("#a-pw", "another long password"); pg2.click("#a-go")
        pg2.wait_for_selector("#newp"); ok("other tenant sees no projects", "web-shop" not in pg2.inner_text("main"))
        # sign out
        pg.click("[data-cl=logout]"); pg.wait_for_selector("#auth:not([hidden])", timeout=10000)
        ok("sign out returns to sign-in", pg.is_visible("#authf"))
        ok("no page errors", not errs, errs)
        b.close()
finally:
    for pr in (wrk, srv):
        if pr:
            try: os.killpg(pr.pid, signal.SIGTERM); pr.wait(10)
            except Exception: pass
print(len(fails), "failed")
raise SystemExit(1 if fails else 0)
