from pathlib import Path

def _go(pg, p):
    loc = pg.locator(f'[data-page={p}]:visible')
    if loc.count(): loc.first.click()
    else: pg.evaluate(f"()=>{{BNY.S.page='{p}';BNY.render()}}")
def _cloud(pg, c):
    pg.evaluate("c=>BNY.convert(c)", c)
def _env(pg, e):
    pg.select_option('#envsel', e)
APP=(Path(__file__).resolve().parent.parent/'index.html').as_uri()
from playwright.sync_api import sync_playwright
fails=[]
def chk(c,m):
    if not c: fails.append(m)
def main_tf(pg):
    pg.click('.dhead [data-f="main.tf"]');return pg.inner_text('pre.code')
def node(pg,name): return pg.locator(f'.node:has(b:text-is("{name}"))').first
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page(viewport={'width':1440,'height':900})
    errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    pg.route('**/*fonts*',lambda r:r.abort())
    pg.goto(APP);pg.wait_for_timeout(400)
    _go(pg,'design');pg.wait_for_timeout(300)
    # add a second server with nothing selected
    pg.click('#desel') if pg.query_selector('#desel') else None
    pg.keyboard.press('Control+k');pg.keyboard.type('ec2 instance');pg.keyboard.press('Enter');pg.wait_for_timeout(150)
    pg.fill('#nm','worker');pg.wait_for_timeout(100)
    # worker subnet: choose private via its own dropdown
    sel=pg.locator('#insp select[data-ref]').first
    sel.select_option(label='private');pg.wait_for_timeout(100)
    m=main_tf(pg);chk('subnet_id                   = aws_subnet.private.id' in m or 'aws_subnet.private.id' in m.split('resource "aws_instance" "worker"')[1].split('resource')[0],'worker in private subnet')
    # reverse: open subnet public -> used by shows web & worker; tick worker -> moves to public
    node(pg,'public').click();pg.wait_for_timeout(100)
    chk('Used by' in pg.inner_text('#insp'),'used-by on subnet')
    pg.locator('#insp label',has_text='worker').locator('input').check();pg.wait_for_timeout(100)
    blk=main_tf(pg).split('resource "aws_instance" "worker"')[1].split('\nresource')[0]
    chk('aws_subnet.public.id' in blk,'reverse move worker to public: '+blk[:200])
    # EIP: select web, add Elastic IP -> attached to web
    node(pg,'web').first.click();pg.wait_for_timeout(100)
    pg.keyboard.press('Control+k');pg.keyboard.type('elastic ip');pg.keyboard.press('Enter');pg.wait_for_timeout(150)
    blk=[s for s in main_tf(pg).split('resource "aws_eip"')[1:] if 'nat' not in s.split('\n')[0]][0].split('\nresource')[0]
    chk('instance = aws_instance.web.id' in blk.replace('  ',' ').replace('  ',' ') or 'aws_instance.web.id' in blk,'eip attached to web: '+blk)
    # change EIP attach via dropdown to worker
    pg.locator('#insp select[data-ref]').first.select_option(label='worker');pg.wait_for_timeout(100)
    blk=[s for s in main_tf(pg).split('resource "aws_eip"')[1:] if 'nat' not in s.split('\n')[0]][0].split('\nresource')[0];chk('aws_instance.worker.id' in blk,'eip moved to worker')
    # None option
    pg.locator('#insp select[data-ref]').first.select_option(label='None');pg.wait_for_timeout(100)
    blk=[s for s in main_tf(pg).split('resource "aws_eip"')[1:] if 'nat' not in s.split('\n')[0]][0].split('\nresource')[0];chk('aws_instance' not in blk,'eip detached')
    # drag-to-connect: eip handle -> web
    ipn=pg.evaluate("BNY.S.nodes.filter(n=>n.type==='aws_eip'&&!BNY.S.nodes.some(g=>g.type==='aws_nat_gateway'&&BNY.refR(g,BNY.A_(g,'allocation_id'))===n)).at(-1).name");e=node(pg,ipn);w=node(pg,'web').first
    e.evaluate("el=>el.scrollIntoView({block:'center',inline:'center'})");pg.wait_for_timeout(100);e.hover();h=e.locator('.hdl');hb=h.bounding_box();wb=None;wb=w.bounding_box()
    print('at handle:',pg.evaluate(f"document.elementFromPoint({hb['x']+10},{hb['y']+10})?.className"),hb,wb);cx,cy=hb['x']+hb['width']/2,hb['y']+hb['height']/2;chk(all(pg.evaluate(f"document.elementFromPoint({cx+dx},{cy+dy})?.closest('.hdl')!=null") for dx,dy in [(-11,0),(11,0),(0,-11),(0,11)]),'connect handle is a 24px target at this zoom');pg.mouse.move(hb['x']+6,hb['y']+6);pg.mouse.down();pg.mouse.move(wb['x']+wb['width']/2,wb['y']+wb['height']/2,steps=8);pg.mouse.up();pg.wait_for_timeout(150);print('toast:',pg.inner_text('#toast'))
    blk=[s for s in main_tf(pg).split('resource "aws_eip"')[1:] if 'nat' not in s.split('\n')[0]][0].split('\nresource')[0];chk('aws_instance.web.id' in blk,'drag connect eip->web')
    # second eip on web -> policy warning
    node(pg,'web').first.click();pg.keyboard.press('Control+k');pg.keyboard.type('elastic ip');pg.keyboard.press('Enter');pg.wait_for_timeout(150)
    _go(pg,'security');chk('only one can be attached' in pg.inner_text('main'),'double eip policy')
    _go(pg,'design');pg.wait_for_timeout(200)
    pg.screenshot(path='c_aws.png')
    # NAT's own EIP must not attach to a server
    pg.keyboard.press('Control+k');pg.keyboard.type('nat gateway');pg.keyboard.press('Enter');pg.wait_for_timeout(150)
    m=main_tf(pg);nat_eip=[s for s in m.split('resource "aws_eip"')[1:] if 'nat' in s.split('\n')[0]]
    chk(nat_eip and 'aws_instance' not in nat_eip[0].split('\nresource')[0],'nat eip unattached')
    # Azure: public IP attach via NIC reverse
    _cloud(pg,'azure');pg.wait_for_timeout(200)
    pg.locator('.node',has_text='Linux VM').first.click()
    pg.keyboard.press('Control+k');pg.keyboard.type('public ip');pg.keyboard.press('Enter');pg.wait_for_timeout(150)
    m=main_tf(pg);chk('public_ip_address_id' in m,'azure public ip attached through NIC')
    # GCP
    _cloud(pg,'gcp');pg.wait_for_timeout(200)
    pg.locator('.node',has_text='Compute Engine VM').first.click()
    pg.keyboard.press('Control+k');pg.keyboard.type('static external');pg.keyboard.press('Enter');pg.wait_for_timeout(150)
    m=main_tf(pg);chk('nat_ip = google_compute_address' in m.replace('  ',' ') or 'google_compute_address.' in m and 'access_config' in m,'gcp nat ip')
    pg.screenshot(path='c_gcp.png')
    # DO
    _cloud(pg,'do');pg.wait_for_timeout(200)
    pg.locator('.node',has_text='Droplet').first.click()
    pg.keyboard.press('Control+k');pg.keyboard.type('reserved ip');pg.keyboard.press('Enter');pg.wait_for_timeout(150)
    m=main_tf(pg);chk('droplet_id = digitalocean_droplet' in m.replace('  ',' '),'do reserved ip')
    # viewer cannot link
    pg.select_option('#role','Viewer');n0=main_tf(pg)
    _go(pg,'design');pg.wait_for_timeout(200)
    chk(not errs,'errors %s'%errs[:2])
    print('FAILS',fails)
    b.close()
