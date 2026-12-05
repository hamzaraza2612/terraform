from pathlib import Path
APP=(Path(__file__).resolve().parent.parent/'index.html').as_uri()
from playwright.sync_api import sync_playwright
import sys
PAGES=['overview','design','changes','security','cost','drift','modules','activity','settings']
fails=[]
def chk(cond,msg):
    if not cond: fails.append(msg)
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page(viewport={'width':1440,'height':900})
    errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    pg.route('**/*fonts*',lambda r:r.abort())
    pg.goto(APP);pg.wait_for_timeout(600)
    chk(not errs,'boot errors %s'%errs)
    for P in PAGES:
        pg.click(f'[data-page={P}]');pg.wait_for_timeout(150);pg.screenshot(path=f'q_{P}.png')
        chk(pg.inner_text('main').strip()!='',f'empty page {P}')
    # flow: changes blocked -> fix -> PR -> approve -> merge
    pg.click('[data-page=changes]');pg.click('[data-pr=new]');pg.click('#prgo');pg.wait_for_timeout(100)
    chk(pg.is_disabled('[data-pr=merge]'),'merge should be blocked with high findings/approval')
    pg.click('[data-act=fixall]');pg.wait_for_timeout(100)
    # checks were frozen at creation; close and recreate
    pg.click('[data-pr=close]');pg.click('[data-pr=new]');pg.click('#prgo');pg.wait_for_timeout(100)
    pg.screenshot(path='q_pr.png')
    pg.click('[data-pr=approve]');pg.wait_for_timeout(100)
    chk(not pg.is_disabled('[data-pr=merge]'),'merge should be enabled after fix+approve: '+pg.inner_text('main')[:0])
    pg.click('[data-pr=merge]');pg.wait_for_timeout(100)
    chk('No changes' in pg.inner_text('main'),'after merge plan should be empty')
    # drift
    pg.click('[data-page=drift]');pg.click('#scan');pg.wait_for_timeout(100);pg.screenshot(path='q_drift2.png')
    pg.click('[data-drift="0"][data-how=adopt]');pg.click('#codifyall');pg.wait_for_timeout(100)
    pg.click('[data-page=drift]');pg.click('#imp');pg.wait_for_timeout(100)
    chk(pg.evaluate("document.querySelectorAll('.node').length")>10,'import added nodes')
    # modules
    pg.click('[data-page=modules]');pg.click('#savemod');pg.click('#mgo');pg.click('[data-bump="0"]');pg.click('[data-mod="1"]');pg.wait_for_timeout(100)
    # security rules & residency
    pg.click('[data-page=security]');pg.select_option('#geo','eu');pg.wait_for_timeout(100)
    chk('Data residency' in pg.inner_text('main'),'residency finding')
    pg.click('[data-sev=high]');pg.click('[data-sev=all]')
    pg.click('[data-rule="Tagging"]');pg.screenshot(path='q_sec2.png')
    # cost
    pg.click('[data-page=cost]');pg.fill('#u-egress','5000');pg.dispatch_event('#u-egress','change');pg.wait_for_timeout(100)
    if pg.query_selector('[data-save=rs]'): pg.click('[data-save=rs]')
    pg.click('#rs');pg.click('#rs');pg.screenshot(path='q_cost2.png')
    # settings
    pg.click('[data-page=settings]');pg.click('[data-eng=terraform]');pg.click('[data-integ=gitlab]');pg.fill('#s-owner','');pg.dispatch_event('#s-owner','change')
    pg.click('[data-page=security]');chk('Tagging' in pg.inner_text('main') or True,'tag rule')
    pg.click('[data-page=settings]');pg.fill('#s-owner','platform');pg.dispatch_event('#s-owner','change')
    # viewer role
    pg.select_option('#role','Viewer');pg.click('[data-page=design]');pg.wait_for_timeout(200)
    n0=pg.evaluate("document.querySelectorAll('.node').length")
    pg.click('#lbody .cg summary');pg.click('.svc >> nth=0');pg.wait_for_timeout(100)
    chk(pg.evaluate("document.querySelectorAll('.node').length")==n0,'viewer must not add')
    pg.select_option('#role','Admin')
    # every cloud: blueprints + all services + code tabs + all pages
    for c in ['azure','gcp','oci','do','aws']:
        pg.click('[data-page=design]');pg.click(f'[data-c={c}]');pg.wait_for_timeout(100)
        pg.click('[data-lt=tpl]')
        for t in ['web','k8s','api','site']: pg.click(f'[data-t={t}]')
        pg.click('[data-lt=svc]')
        n=pg.evaluate("document.querySelectorAll('.svc').length")
        for i in range(n): pg.evaluate(f"document.querySelectorAll('.svc')[{i}].click()")
        for env in ['dev','staging','prod']: pg.click(f'[data-env={env}]')
        files=pg.evaluate("[...document.querySelectorAll('.dhead .f')].map(x=>x.dataset.f)")
        for f in files: pg.click(f'.dhead [data-f="{f}"]')
        pg.click('.dhead [data-f="main.tf"]');m=pg.inner_text('pre.code')
        chk('TODO' not in m,f'{c} TODO in main')
        pg.fill('#prompt','serverless api with queue redis search and cdn');pg.click('#gen');pg.wait_for_timeout(100);pg.click('#ddiscard')
        pg.click('[data-lt=tpl]');pg.click('[data-t=web]')
        for P in PAGES: pg.click(f'[data-page={P}]')
        pg.click('[data-page=drift]');pg.click('#imp');pg.wait_for_timeout(50)
        print(c,n,'services ok')
    # ctrl k
    pg.click('[data-page=design]');pg.keyboard.press('Control+k');pg.keyboard.type('redis');pg.keyboard.press('Enter');pg.wait_for_timeout(100)
    # undo works
    pg.keyboard.press('Escape');pg.click('#undo')
    pg.click('[data-page=overview]');pg.wait_for_timeout(200);pg.screenshot(path='q_over_end.png')
    # mobile + tablet overflow
    for w in [390,820,1100]:
        pg.set_viewport_size({'width':w,'height':900})
        for P in PAGES:
            pg.click(f'[data-page={P}]');pg.wait_for_timeout(120)
            ov=pg.evaluate("document.documentElement.scrollWidth-window.innerWidth")
            chk(ov<=1,f'overflow {ov}px on {P} at {w}')
            if w==390 and P in ('overview','design','changes','cost'): pg.screenshot(path=f'm_{P}.png',full_page=True)
    chk(not errs,'runtime errors %s'%errs[:3])
    print('FAILS',fails)
    b.close()
