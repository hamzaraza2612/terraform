import json, subprocess, time, shutil, tempfile, os
from pathlib import Path
from playwright.sync_api import sync_playwright

def _go(pg, p):
    loc = pg.locator(f'[data-page={p}]:visible')
    if loc.count(): loc.first.click()
    else: pg.evaluate(f"()=>{{BNY.S.page='{p}';BNY.render()}}")
def _cloud(pg, c):
    pg.evaluate("c=>BNY.convert(c)", c)
def _env(pg, e):
    pg.select_option('#envsel', e)
repo=Path(__file__).resolve().parent.parent; d=Path(tempfile.mkdtemp())
shutil.copy(repo/'index.html', d/'index.html'); (d/'data').mkdir()
live={"version":1,"generated_at":"2026-12-06T16:00:00+00:00","clouds":{"aws":{"source":"AWS Price List Query API","regions":{"us-east-1":{"priced":2,"missed":["aws_lb|_: no SKU matched"],"fetched_at":"2026-12-06T16:00:00+00:00"}},"error":None},"gcp":{"source":"Google Cloud Billing Catalog API","regions":{},"error":"set GCP_API_KEY"}},
 "prices":{"aws":{"us-east-1":{"aws_instance":{"m":{"t3.medium":99.99,"t3.small":11.11,"t3.micro":5.55}},"aws_nat_gateway":{"f":40.0}}},"gcp":{}},"detail":{"aws":{"us-east-1":{"aws_instance|t3.medium":{},"aws_nat_gateway|_":{}}},"gcp":{}}}
(d/'data'/'prices.json').write_text(json.dumps(live))
srv=subprocess.Popen(['python3','-m','http.server','8765'],cwd=d,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);time.sleep(1)
fails=[]
def ok(n,c,i=''):
    print(('PASS ' if c else 'FAIL ')+n+('' if c else f'  {i}'));
    if not c: fails.append(n)
try:
  with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page(viewport={'width':1440,'height':900});errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    pg.goto('http://127.0.0.1:8765/index.html');pg.wait_for_timeout(800)
    P=pg.evaluate("BNY.PRICE.aws_instance.m['t3.medium']");ok('live t3.medium applied',P==99.99,P)
    ok('bundled kept for unsynced size',pg.evaluate("BNY.PRICE.aws_instance.m['m6i.large']")==70.1)
    pg.evaluate("BNY.S.page='cost';BNY.render()");pg.wait_for_timeout(300)
    t=pg.inner_text('#psrc');ok('status names source',('AWS Price List Query API' in t and 'us-east-1' in t and '1 kept at list price' in t),t)
    rows=pg.inner_text('table.tbl');ok('line items tagged live',' live' in rows and 'list' in rows,rows[:300])
    ok('nat uses live 40',  '$40.00' in rows, rows[:400])
    # switch region not synced
    pg.evaluate("BNY.S.region.aws='eu-west-1';BNY.render()");t=pg.inner_text('#psrc');ok('unsynced region warned','eu-west-1 is not synced' in t,t)
    # gcp: error shown, bundled prices restored
    pg.evaluate("BNY.S.region.aws='us-east-1';BNY.render()");_cloud(pg,'gcp');pg.wait_for_timeout(300);t=pg.inner_text('#psrc');ok('gcp error explained','GCP_API_KEY' in t,t)
    ok('aws prices reset after leaving aws',pg.evaluate("BNY.PRICE.aws_instance.m['t3.medium']")==30.4)
    pg.screenshot(path='/tmp/cost_gcp.png')
    _cloud(pg,'aws');pg.wait_for_timeout(200);pg.screenshot(path='/tmp/cost_live.png',full_page=False)
    ok('no page errors',not errs,errs)
    # offline: no prices.json
    (d/'data'/'prices.json').unlink();pg2=b.new_page();e2=[];pg2.on('pageerror',lambda e:e2.append(str(e)))
    pg2.goto('http://127.0.0.1:8765/index.html');pg2.wait_for_timeout(600);pg2.evaluate("BNY.S.page='cost';BNY.render()")
    t=pg2.inner_text('#psrc');ok('fallback says bundled list prices','Bundled list prices' in t,t);ok('no errors offline',not e2,e2)
    b.close()
finally: srv.kill()
print(len(fails),'failed')
