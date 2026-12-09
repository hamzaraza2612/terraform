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
BASE = f"http://127.0.0.1:{PORT}"
from urllib.parse import urlsplit, urlunsplit
_u = urlsplit(DB)
APP_DB = urlunsplit(_u._replace(netloc="bunyaad_app:bunyaad_app@" + _u.netloc.split("@", 1)[-1]))
env = {**os.environ, "DATABASE_URL": DB, "APP_DATABASE_URL": APP_DB,
       "PUBLIC_URL": BASE, "PORT": str(PORT), "RUNNER_MODE": "local", "AUTH_RATE_LIMIT": "1000",
       "RUNNER_WORKDIR": "/tmp/bunyaad-e2e-runs", "WEB_DIR": str(ROOT) + "/", "PRICING_ENABLED": "false"}
admin = DB.replace("/bunyaad_e2e", "/postgres")
subprocess.run(["psql", admin, "-qc", "DROP DATABASE IF EXISTS bunyaad_e2e", "-c", "CREATE DATABASE bunyaad_e2e"], check=True, capture_output=True)
srv = subprocess.Popen(["npx", "tsx", "src/server.ts"], cwd=API, env=env, stdout=open("/tmp/e2e-api.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
wrk = None
fails = []

def ok(name, cond, info=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {info}"))
    if not cond: fails.append(name)

def tab(pg, name):
    pg.click(f".ptabs [data-page={name}]"); pg.wait_for_timeout(350)

def signup(pg, email, name="", pw="a long enough password"):
    pg.goto(BASE + "/"); pg.wait_for_selector("#authf")
    pg.click("[data-cl=auth-mode]"); pg.fill("#a-email", email)
    if name: pg.fill("#a-name", name)
    pg.fill("#a-pw", pw); pg.click("#a-go"); pg.wait_for_selector(".pgrid, .hero", timeout=10000)

def no_hscroll(pg):
    return pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")

try:
    for _ in range(60):
        try: urllib.request.urlopen(f"{BASE}/healthz"); break
        except Exception: time.sleep(0.5)
    wrk = subprocess.Popen(["npx", "tsx", "src/worker.ts"], cwd=API, env=env, stdout=open("/tmp/e2e-worker.log", "w"), stderr=subprocess.STDOUT, start_new_session=True)
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": 1440, "height": 900}, bypass_csp=True, accept_downloads=True)
        pg = ctx.new_page(); errs = []; requests = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.on("request", lambda r: requests.append(r.url))

        # ---- sign in screen
        pg.goto(BASE + "/"); pg.wait_for_selector("#auth:not([hidden])", timeout=10000)
        ok("sign-in screen shown to visitors", pg.is_visible("#authf"))
        ok("name field hidden when signing in", not pg.is_visible("#a-namef"))
        ok("GitHub button hidden when not configured", not pg.is_visible("#a-gh"))
        pg.click("[data-cl=auth-mode]"); pg.fill("#a-email", "hamza@example.com"); pg.fill("#a-name", "Hamza Raza"); pg.fill("#a-pw", "a long enough password")
        pg.click("#a-go"); pg.wait_for_selector(".hero", timeout=10000)

        # ---- projects home, no demo data
        ok("first visit shows the create-your-first-project screen", "Create your first project" in pg.inner_text("main"))
        ok("no demo project data in the cloud app", pg.evaluate("BNY.S.nodes.length===0 && BNY.S.activity.length===0 && BNY.S.prs.length===0"))
        ok("side menu shown on account pages", pg.is_visible("#nav .navb[data-page=team]"))
        ok("projects page fits a phone-free desktop width", no_hscroll(pg))

        # ---- new project on Azure
        pg.click(".hero [data-cl=new-project] >> nth=0"); pg.wait_for_selector("#npf")
        ok("new project dialog lists all 5 clouds", pg.locator(".np-c").count() == 5)
        pg.fill("#np-name", "web-shop"); pg.click(".np-c:has-text('Azure')"); pg.click("#npf button")
        pg.wait_for_selector(".ptabs [data-page=design][aria-current=page]", timeout=10000)
        ok("project opens on the Diagram tab", pg.evaluate("BNY.S.page") == "design")
        ok("project is on Azure", pg.evaluate("BNY.S.cloud") == "azure")
        ok("side menu hidden inside a project", not pg.is_visible("#nav"))
        pg.wait_for_selector("#helppop", timeout=3000)
        ok("help popup shows on the first visit", pg.is_visible("#helppop"))
        pg.click("#helppop .btn.pri"); ok("help popup closes", not pg.is_visible("#helppop"))
        ok("no side panel when nothing is selected", not pg.is_visible("#insp"))
        eb = pg.evaluate("(()=>{const e=document.querySelector('#design .stage>.emptyb>div');if(!e)return null;const r=e.getBoundingClientRect();return {w:r.width,txt:e.textContent}})()")
        ok("empty board explains how to start, readable and not clipped", bool(eb) and eb["w"] >= 300 and "Blueprints" in eb["txt"], eb)
        ok("a new project opens on the dev environment, not prod", pg.evaluate("BNY.S.env") == "dev")
        ok("an empty board shows no health score", "nothing to check yet" in pg.inner_text("#stats"))

        # ---- design, save
        pg.evaluate("()=>{for(const t of ['azurerm_virtual_network','azurerm_subnet','azurerm_linux_virtual_machine','azurerm_storage_account']) BNY.addNode(t); BNY.placeNew(); BNY.render()}")
        pg.wait_for_timeout(300)
        ok("unsaved changes flagged", "Save" in pg.inner_text("#top") and "Saved" not in pg.inner_text("#top"))
        pg.keyboard.press("Control+s"); pg.wait_for_timeout(900)
        ok("Ctrl+S saves version 1", "v1" in pg.inner_text("#top"), pg.inner_text("#top"))
        pg.click("#nodes .node >> nth=0"); pg.wait_for_timeout(300)
        ok("selecting a resource opens its settings panel", pg.is_visible("#insp"))
        pg.keyboard.press("Escape")

        # ---- overview dashboard
        tab(pg, "overview"); pg.wait_for_timeout(500)
        t = pg.inner_text("main")
        ok("dashboard shows health, findings, cost and resources", all(x in t for x in ["Health", "Open findings", "Estimated monthly cost", "Resources"]), t[:300])
        ok("dashboard draws the architecture preview", pg.locator("svg.mm rect").count() >= 8)
        ok("dashboard lists environments and versions", "Environments" in t and "v1" in t)
        ok("no sample billing in the cloud app", "sample" not in t.lower())

        # ---- code tab and download
        tab(pg, "code")
        ok("code tab lists the generated files", pg.locator(".cp-f").count() >= 5)
        with pg.expect_download() as dl: pg.click("[data-sh=dlzip]")
        data = Path(dl.value.path()).read_bytes()
        ok("download all gives a zip with main.tf", data[:2] == b"PK" and b"main.tf" in data)

        # ---- back, forward, reload, breadcrumb
        tab(pg, "cost"); pg.go_back(); pg.wait_for_timeout(500)
        ok("browser back goes to the previous tab", pg.evaluate("BNY.S.page") == "code")
        pg.go_forward(); pg.wait_for_timeout(500)
        ok("browser forward works", pg.evaluate("BNY.S.page") == "cost")
        pg.reload(); pg.wait_for_function("BNY.S.page==='cost' && BNY.S.nodes.length>0", timeout=10000)
        ok("reload keeps the project and the tab", True)
        ok("help popup does not come back after being dismissed", not pg.is_visible("#helppop"))
        pg.click(".tb-proj"); pg.wait_for_selector(".pgrid", timeout=10000)
        ok("project name in the top bar goes back to all projects", pg.evaluate("BNY.S.page") == "projects")
        pg.go_back(); pg.wait_for_function("BNY.S.page==='cost' && BNY.S.nodes.length>0", timeout=10000)
        ok("back from the list reopens the project", True)

        # ---- convert cloud from Settings
        tab(pg, "settings"); pg.click("[data-sh=convert-open]"); pg.wait_for_selector(".cv-tile")
        ok("convert dialog previews every other cloud", pg.locator(".cv-tile").count() == 4)
        pg.click(".cv-tile[data-sh='convert:aws']"); pg.wait_for_timeout(1500)
        ok("design converted to AWS", pg.evaluate("BNY.S.cloud") == "aws" and pg.evaluate("BNY.S.nodes.length") > 0)
        proj = pg.evaluate("fetch(location.pathname.replace(/\\/$/,'')+'/api/orgs/'+JSON.parse(JSON.stringify(location.hash)).split('/')[2]).then(r=>r.status)") if False else None
        info = pg.evaluate("""async()=>{const [_,p,id]=location.hash.slice(1).split('/');const me=await (await fetch('/api/me')).json();const r=await fetch(`/api/orgs/${me.orgs[0].id}/projects/${id}`);return await r.json()}""")
        ok("server project now on AWS and saved as version 2", info["project"]["cloud"] == "aws" and info["latest"]["version"] == 2, (info["project"]["cloud"], info["latest"]["version"]))
        ok("conversion leaves no high issues", pg.evaluate("BNY.policies().filter(p=>p.sev==='high').length") == 0, pg.evaluate("BNY.policies().filter(p=>p.sev==='high').map(p=>p.text)"))

        # ---- first-run quality: readable diagram, consistent numbers
        tab(pg, "design"); pg.wait_for_timeout(500)
        ok("diagram opens at a readable zoom (70% or more)", pg.evaluate("BNY.S.z") >= 0.7, pg.evaluate("BNY.S.z"))
        ok("code drawer is closed by default", pg.evaluate("document.getElementById('drawer').classList.contains('min')"))
        tab(pg, "overview"); pg.wait_for_timeout(500)
        bars = pg.evaluate("[...document.querySelectorAll('.cb b')].reduce((s,b)=>s+parseFloat(b.textContent.replace(/[^0-9.]/g,'')),0)")
        tot = pg.evaluate("BNY.total ? BNY.total(BNY.S.env) : null")
        ok("cost by service adds up to the monthly total", tot is None or abs(bars - tot) < 1.0, (bars, tot))
        ok("a high finding keeps health in the red band", pg.evaluate("!BNY.policies().some(p=>p.sev==='high') || BNY.score() <= 64"))
        # ---- changes tab (cloud version)
        tab(pg, "changes")
        ok("changes tab shows unsaved board changes only", "since version 2" in pg.inner_text("main") and "Create change request" not in pg.inner_text("main"))

        # ---- deploy: plan run, variables
        tab(pg, "deploy"); pg.wait_for_selector("text=Environments")
        ok("deploy page offers import from GitHub (disabled until connected)", pg.is_disabled('[data-cl=import]'))
        for lp in ["terms", "privacy", "refunds"]:
            r = urllib.request.urlopen(f"{BASE}/legal/{lp}"); ok(f"legal page /legal/{lp} is served", r.status == 200 and b"Bunyaad" in r.read())
        ok("apply disabled on the free plan", pg.is_disabled("[data-cl=run][data-env=dev][data-kind=apply]"))
        pg.click("[data-cl=run][data-env=dev][data-kind=plan]")
        pg.wait_for_selector("#runlog", timeout=10000)
        pg.wait_for_function("document.querySelector('main').innerText.match(/succeeded|failed/)", timeout=120000)
        log = pg.inner_text("#runlog")
        ok("plan run executes and streams logs", "tofu init" in log, log[-400:])
        ok("run gets the state passphrase variable", "state_passphrase which is" not in log, log[-300:])
        pg.click("text=Cloud access and rules >> nth=0"); pg.wait_for_selector("text=state_passphrase")
        f = pg.locator(".cl-envf").first
        f.locator("[name=v_name]").fill("db_password"); f.locator("[name=v_value]").fill("s3cret-pass"); f.locator("[data-cl=var-add]").click()
        pg.wait_for_selector("text=db_password", timeout=10000)
        ok("secret variable saved, value hidden", "s3cret-pass" not in pg.inner_text("main"))

        # ---- drift and activity
        tab(pg, "drift")
        t = pg.inner_text("main")
        ok("drift tab has real checks, no sample scan", "Drift checks" in t and "Scan account" not in t and "Sample scan" not in t)
        tab(pg, "activity"); pg.wait_for_timeout(700)
        ok("activity tab shows the server audit log", "design.save" in pg.inner_text("main"))

        # ---- account menu: team and billing
        pg.click("details.acct summary"); pg.click(".acct [data-page=team]"); pg.wait_for_selector("#inv")
        pg.wait_for_load_state("networkidle"); pg.wait_for_timeout(500)   # the page re-renders once members load
        pg.fill("#inv-email", "sara@example.com"); pg.click("#inv button")
        try: pg.wait_for_function("document.querySelector('main').innerText.includes('sara@example.com')", timeout=10000)
        except Exception: pass
        ok("invite appears as pending", "sara@example.com" in pg.inner_text("main"))
        pg.fill("#tok-name", "github-actions"); pg.click("#tok button"); pg.wait_for_timeout(800)
        ok("API token shown once", "bny_" in pg.inner_text("main"))
        pg.click("#nav [data-page=billing]"); pg.wait_for_selector(".cl-plan", timeout=10000)
        t = pg.inner_text("main")
        ok("plans shown, with no unsubstantiated competitor price comparison", "$15" in t and "$39" in t and "Brainboard" not in t and "How the price compares" not in t)

        # ---- organizations
        pg.on("dialog", lambda d: d.accept("Second org"))
        pg.click("details.acct summary"); pg.click("[data-cl=org-new]"); pg.wait_for_selector(".hero", timeout=10000)
        ok("new organization starts empty", "web-shop" not in pg.inner_text("main") and "Second org" in pg.inner_text("#top"))
        pg.click("details.acct summary"); pg.click(".acct [data-cl=org] >> nth=0"); pg.wait_for_selector(".pgrid", timeout=10000)
        ok("switching back shows its projects", "web-shop" in pg.inner_text("main"))

        # ---- phone width
        mob = b.new_context(viewport={"width": 390, "height": 844}, bypass_csp=True, storage_state=ctx.storage_state()).new_page()
        mob.on("pageerror", lambda e: errs.append("mobile: " + str(e)))
        mob.goto(BASE + "/"); mob.wait_for_selector(".pgrid", timeout=10000)
        ok("phone: projects page has no sideways scroll", no_hscroll(mob))
        mob.click(".pcard >> nth=0"); mob.wait_for_timeout(1500)
        ok("phone: project tabs visible", mob.is_visible(".ptabs"))
        ok("phone: overview has no sideways scroll", no_hscroll(mob))

        # ---- no invented data anywhere in the SaaS, and nothing loaded from third-party hosts
        BANNED = ["Sara Khan", "Ali Raza", "Hina Malik", "acme", "sample", "simulated", "(demo)", "cc-1042", "platform-team", "vol-legacy"]
        pid = pg.evaluate("(location.hash.match(/#\\/p\\/([^/]+)/)||[])[1]")
        seen = {}
        for page in ["overview", "design", "code", "security", "cost", "changes", "deploy", "drift", "activity", "settings"]:
            pg.goto(f"{BASE}/#/p/{pid}/{page}"); pg.wait_for_timeout(700)
            t = pg.inner_text("main")
            hits = [w for w in BANNED if w.lower() in t.lower()]
            if hits: seen[page] = hits
        for page in ["projects", "catalog", "modules", "team", "billing"]:
            pg.goto(f"{BASE}/#/{page}"); pg.wait_for_timeout(500)
            hits = [w for w in BANNED if w.lower() in pg.inner_text("main").lower()]
            if hits: seen[page] = hits
        ok("no demo people, sample findings or placeholder tags on any page", not seen, seen)
        ok("generated code has no invented owner or cost-center tags", "cc-1042" not in pg.evaluate("Object.values(BNY.files()).join('')") and "platform-team" not in pg.evaluate("Object.values(BNY.files()).join('')"))
        ok("no request leaves our own origin (fonts are self-hosted)", not [u for u in requests if not u.startswith(BASE) and not u.startswith("data:") and not u.startswith("blob:")], [u for u in requests if not u.startswith(BASE)][:5])
        fr = pg.request.get(f"{BASE}/fonts/inter-Regular.woff")
        ok("self-hosted font is served with a long cache", fr.status == 200 and "immutable" in fr.headers.get("cache-control", ""), (fr.status, fr.headers.get("cache-control")))
        ok("font route refuses other files", pg.request.get(f"{BASE}/fonts/..%2Fpackage.json").status == 404)

        # ---- another tenant sees nothing
        pg2 = b.new_context(bypass_csp=True).new_page()
        signup(pg2, "other@else.com")
        ok("other tenant sees no projects", "web-shop" not in pg2.inner_text("main"))

        # ---- sign out
        pg.click("details.acct summary"); pg.click("[data-cl=logout]"); pg.wait_for_selector("#auth:not([hidden])", timeout=10000)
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
