"""Browser checks for the phase-1 UX work: zone layout, link declutter, impact view, change review, naming.

Usage: python tools/build.py && python tests/qa_ux.py [screenshot-dir]
Exits non-zero when a check fails. Screenshots (light and dark) go to the given folder.
"""
from pathlib import Path
import sys
from playwright.sync_api import sync_playwright

APP = (Path(__file__).resolve().parent.parent / 'index.html').as_uri()
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else 'qa_ux_shots'); OUT.mkdir(parents=True, exist_ok=True)
fails = []
def chk(cond, msg):
    print(('ok   ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)

def go(pg, p):
    loc = pg.locator(f'[data-page={p}]:visible')
    if loc.count(): loc.first.click()
    else: pg.evaluate(f"()=>{{BNY.S.page='{p}';BNY.render()}}")
    pg.wait_for_timeout(200)

RECTS = """sel=>[...document.querySelectorAll(sel)].map(e=>{const r=e.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom]})"""
def overlaps(R):
    bad = 0
    for i in range(len(R)):
        for j in range(i + 1, len(R)):
            a, b = R[i], R[j]
            if a[0] < b[2] - 1 and b[0] < a[2] - 1 and a[1] < b[3] - 1 and b[1] < a[3] - 1: bad += 1
    return bad

def run(pg, scheme):
    errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.route('**/*fonts*', lambda r: r.abort())
    pg.goto(APP); pg.wait_for_timeout(600)
    chk(not errs, f'[{scheme}] boot without errors {errs[:2]}')

    for cloud in ['aws', 'azure', 'gcp', 'oci', 'do']:
        go(pg, 'design'); pg.evaluate('c=>BNY.convert(c)', cloud); pg.wait_for_timeout(150)
        pg.click('#lay'); pg.wait_for_timeout(150)
        nodes = pg.evaluate(RECTS, '#nodes .node:not(.ghost)')
        zones = pg.evaluate(RECTS, '#zones .zone')
        chk(len(nodes) > 5, f'[{scheme}/{cloud}] design has nodes ({len(nodes)})')
        chk(overlaps(nodes) == 0, f'[{scheme}/{cloud}] no overlapping nodes after Tidy ({overlaps(nodes)})')
        chk(len(zones) >= 3 and overlaps(zones) == 0, f'[{scheme}/{cloud}] {len(zones)} zone frames, none overlapping')
        if cloud == 'aws' and scheme == 'light':
            pg.click('#fit'); pg.wait_for_timeout(150); pg.screenshot(path=str(OUT / 'design-aws-tidy.png'))
    go(pg, 'design'); pg.evaluate("c=>BNY.convert(c)", 'aws'); pg.click('#lay'); pg.click('#fit'); pg.wait_for_timeout(150)

    # link declutter
    key = pg.evaluate("document.querySelectorAll('#elabs .elab').length")
    pg.click('#links'); pg.wait_for_timeout(100)
    allc = pg.evaluate("document.querySelectorAll('#elabs .elab').length")
    chk(allc > key, f'[{scheme}] "All links" shows more labels ({key} -> {allc})')
    chk(pg.get_attribute('#links', 'aria-pressed') == 'true', f'[{scheme}] All links toggle reports pressed state')
    pg.click('#links')

    # impact view: change one resource, add one, delete one
    pg.evaluate("""()=>{const S=BNY.S;S.deployed=JSON.stringify({c:S.cloud,n:S.nodes,s:S.seq});
      const V=BNY.vis();const vm=V.find(n=>BNY.E(n).cat==='cmp')||V[0];const k=Object.keys(vm.v).find(k=>typeof vm.v[k]==='string');if(k)vm.v[k]=vm.v[k]+'-x';
      const gone=V.find(n=>BNY.E(n).cat==='mon'||BNY.E(n).cat==='msg')||V[V.length-1];S.nodes=S.nodes.filter(n=>n!==gone);BNY.prune();
      BNY.addNode('aws_sqs_queue',{name:'jobs'});BNY.placeNew();BNY.render()}""")
    pg.wait_for_timeout(200)
    pg.click('#impact'); pg.wait_for_timeout(250)
    adds = pg.evaluate("document.querySelectorAll('.node.im-add').length")
    upds = pg.evaluate("document.querySelectorAll('.node.im-upd').length")
    ghosts = pg.evaluate("document.querySelectorAll('.node.ghost').length")
    dim = pg.evaluate("(()=>{const n=document.querySelector('.node.im-same');return n?+getComputedStyle(n).opacity:1})()")
    chk(adds >= 1 and upds >= 1 and ghosts >= 1, f'[{scheme}] impact view marks create/update/delete ({adds}/{upds}/{ghosts})')
    chk(dim < .5, f'[{scheme}] unchanged resources are dimmed (opacity {dim})')
    if scheme == 'light' or scheme == 'dark':
        pg.screenshot(path=str(OUT / f'design-impact-{scheme}.png'))
    pg.click('#impact')

    # change review
    go(pg, 'changes'); pg.wait_for_timeout(200)
    txt = pg.inner_text('main')
    chk(pg.locator('.review').count() == 1, f'[{scheme}] change review card present')
    chk('In plain words' in txt, f'[{scheme}] plain-language summary present')
    chk(any(r in txt for r in ['Low risk', 'Medium risk', 'High risk']), f'[{scheme}] risk level shown')
    chk('will be deleted' in txt, f'[{scheme}] delete explained in plain words')
    chk(pg.locator('.review').count()==1 and '/mo' in pg.inner_text('.review'), f'[{scheme}] cost before/after shown')
    chk(pg.locator('.review').count()==1 and ' plan -var-file' not in pg.inner_text('.review'), f'[{scheme}] raw plan command not in the summary')
    pg.screenshot(path=str(OUT / f'changes-{scheme}.png'), full_page=True)

    # naming and noise
    go(pg, 'overview'); pg.wait_for_timeout(200)
    nav = pg.inner_text('body')
    chk('Checks' in nav and 'Issues' not in nav, f'[{scheme}] one name for findings: "Checks"')
    chk(pg.locator('text=/^0 (high|medium|low)$/').count() == 0, f'[{scheme}] no zero-count chips')
    pg.screenshot(path=str(OUT / f'overview-{scheme}.png'))

    # import from a repository: resources drawn and grouped; unsupported types, modules and skipped files reported
    if scheme == 'light':
        pg.evaluate("""()=>{importHCL('# file: a.tf\\r\\nresource "aws_vpc" "main" {\\r\\n  cidr_block = "10.1.0.0/16"\\r\\n}\\r\\n'
          +'resource "aws_subnet" "app" {\\n  vpc_id = aws_vpc.main.id\\n  cidr_block = "10.1.1.0/24"\\n}\\n'
          +'resource "aws_s3_bucket" "logs" {\\n  bucket = "acme-logs"\\n}\\n'
          +'resource "aws_db_instance" "main" {\\n  engine = "postgres"\\n}\\n'
          +'resource "aws_made_up_thing" "x" {\\n  a = "b"\\n}\\n'
          +'module "eks" {\\n  source = "terraform-aws-modules/eks/aws"\\n}\\n',
          {source:'acme/infra@main',skipped:[{path:'big.tf',reason:'file too large'}]})}""")
        pg.wait_for_timeout(300)
        dlg = pg.inner_text('body')
        chk('Import finished' in dlg and 'aws_made_up_thing' in dlg and 'eks' in dlg and 'big.tf' in dlg,
            'import report lists unsupported types, modules and skipped files')
        chk(pg.evaluate("BNY.S.nodes.some(n=>n.name==='app'&&BNY.refsOf(n).some(p=>p.name==='main'))"), 'import keeps references (subnet -> vpc)')
        pg.screenshot(path=str(OUT / 'import-report.png'))
        pg.click('[data-close]'); pg.wait_for_timeout(150)
        nodes = pg.evaluate(RECTS, '#nodes .node:not(.ghost)')
        chk(overlaps(nodes) == 0, f'imported design has no overlapping nodes ({overlaps(nodes)})')

    # keyboard: new toggles are focusable buttons with a visible focus ring
    go(pg, 'design'); pg.focus('#impact'); pg.keyboard.press('Enter'); pg.wait_for_timeout(100)
    chk(pg.get_attribute('#impact', 'aria-pressed') == 'true', f'[{scheme}] Changes toggle works from the keyboard')
    chk(not errs, f'[{scheme}] no page errors during checks {errs[:2]}')

def no_blink(b):
    """Real (non-overlay) scrollbars: selecting, deselecting, zooming and resizing must never make the
    canvas scrollbars flicker, and selecting a resource must not change the zoom after Fit."""
    pg = b.new_page(viewport={'width': 1440, 'height': 900}); pg.route('**/*fonts*', lambda r: r.abort())
    pg.goto(APP); pg.wait_for_timeout(500); go(pg, 'design'); pg.click('#fit'); pg.wait_for_timeout(200)
    pg.evaluate("""()=>{window.__fl=[];const s=document.getElementById('scroll');const st=()=>(s.offsetWidth-s.clientWidth)+'/'+(s.offsetHeight-s.clientHeight);
      let last=st();const t=()=>{const x=st();if(x!==last){window.__fl.push(last+'->'+x);last=x}if(!window.__stop)requestAnimationFrame(t)};t()}""")
    z0 = pg.evaluate('BNY.S.z')
    nodes = pg.locator('#nodes .node')
    for i in range(min(5, nodes.count())):
        nodes.nth(i).click(); pg.wait_for_timeout(200)
        chk(abs(pg.evaluate('BNY.S.z') - z0) < .001, f'selecting resource {i+1} keeps the zoom after Fit')
    pg.mouse.click(700, 300); pg.wait_for_timeout(250)
    for w in [1366, 1280, 1536, 1440]:
        pg.set_viewport_size({'width': w, 'height': 900}); pg.wait_for_timeout(250)
    fl = pg.evaluate('window.__fl')
    chk(not fl, f'canvas scrollbars never flicker after Fit (select, deselect, resize) {fl[:6]}')
    pg.click('#zi'); pg.click('#zi'); pg.wait_for_timeout(200)
    pg.evaluate('window.__fl=[]')
    nodes.nth(0).click(); pg.wait_for_timeout(250); pg.mouse.click(5, 5); pg.wait_for_timeout(250)
    fl = pg.evaluate('window.__fl')
    chk(len(fl) <= 2, f'zoomed in: opening and closing the side panel changes scrollbars at most once each way {fl}')
    pg.close()

with sync_playwright() as p:
    sb = p.chromium.launch(ignore_default_args=['--hide-scrollbars']); no_blink(sb); sb.close()
    b = p.chromium.launch()
    for scheme in ['light', 'dark']:
        pg = b.new_page(viewport={'width': 1440, 'height': 900}, color_scheme=scheme)
        run(pg, scheme); pg.close()
    b.close()
print('FAILS', fails)
sys.exit(1 if fails else 0)
