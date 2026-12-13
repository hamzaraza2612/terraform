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
import re, json
from playwright.sync_api import sync_playwright
fails=[]
def chk(c,m):
    if not c: fails.append(m)
PREFIX=('aws_','azurerm_','google_','oci_','digitalocean_')
def validate(F,ctx):
    main=F['main.tf']; allc='\n'.join(v for k,v in F.items() if k.endswith('.tf'))
    chk('TODO' not in main, f'{ctx}: TODO in main')
    chk('undefined' not in allc and 'NaN' not in allc, f'{ctx}: undefined/NaN')
    # braces
    for k,v in F.items():
        if not k.endswith(('.tf','.hcl','.tfvars')): continue
        s=re.sub(r'"(?:[^"\\]|\\.)*"','""',v)
        chk(s.count('{')==s.count('}'), f'{ctx}: unbalanced braces in {k}')
        chk(s.count('[')==s.count(']'), f'{ctx}: unbalanced brackets in {k}')
    defs=re.findall(r'^resource "([\w]+)" "([\w]+)"',main,re.M)
    chk(len(defs)==len(set(defs)), f'{ctx}: duplicate resource addresses {[d for d in defs if defs.count(d)>1][:3]}')
    D=set(defs)
    DS=set(re.findall(r'^data "([\w]+)" "([\w]+)"',main,re.M))
    code=re.sub(r'#.*','',main)
    for pre,t,n in re.findall(r'(\bdata\.)?\b((?:aws|azurerm|google|oci|digitalocean)_[a-z0-9_]+)\.([a-z0-9_]+)\.[a-z_]',code):
        chk((t,n) in (DS if pre else D), f'{ctx}: dangling reference {pre}{t}.{n}')
    vars_=set(re.findall(r'^variable "(\w+)"',F['variables.tf'],re.M))
    for v in set(re.findall(r'\bvar\.(\w+)',allc)):
        chk(v in vars_, f'{ctx}: undeclared var.{v}')
    return len(defs)
with sync_playwright() as p:
    b=p.chromium.launch();pg=b.new_page(viewport={'width':1440,'height':900})
    errs=[];pg.on('pageerror',lambda e:errs.append(str(e)))
    pg.route('**/*fonts*',lambda r:r.abort())
    pg.goto(APP);pg.wait_for_timeout(600)
    chk(not errs,'boot errors %s'%errs)
    # ---- 1. catalog integrity
    integ=pg.evaluate("""()=>{const B=BNY,out=[];for(const c in B.CAT){for(const e of B.CAT[c]){for(const a of e.attrs){if('rRqT'.includes(a.t)&&!B.CAT[c].some(x=>B.tf(x.type)===B.tf(a.o.type)))out.push(`${c}:${e.type}.${a.p} -> missing ${a.o.type}`)}if(e.join){for(const p of e.join){const a=e.attrs.find(x=>x.p===p);if(!a)out.push(`${c}:${e.type} end ${p} missing`);else if(!'rRqT'.includes(a.t))out.push(`${c}:${e.type} end ${p} not a ref`)}}}
     for(const row of B.ARCH[c]){const spec=row.split('|')[0];const m=spec.match(/^([\\w#]+)([<>])(.+)$/);const t=B.IDX[c][m[1]];if(!t){out.push(`${c}: ARCH type ${m[1]} missing`);continue}if(m[2]==='>'){for(const ap of m[3].split(','))if(!t.attrs.find(a=>a.p===ap))out.push(`${c}: ARCH ${m[1]} attr ${ap} missing`)}else if(m[3]!=='*'){for(const x of m[3].split(',')){const i=x.indexOf('.');const st=B.IDX[c][x.slice(0,i)];if(!st){out.push(`${c}: ARCH src ${x.slice(0,i)} missing`);continue}const at=st.attrs.find(a=>a.p===x.slice(i+1));if(!at)out.push(`${c}: ARCH src attr ${x} missing`);else if(B.tf(at.o?.type)!==B.tf(m[1]))out.push(`${c}: ARCH src attr ${x} points to ${at.o?.type} not ${m[1]}`)}}}}return out}""")
    for x in integ: fails.append('integrity: '+x)
    stats={}
    for c in ['aws','azure','gcp','oci','do']:
        # ---- 2. every service alone
        types=pg.evaluate(f"BNY.CAT['{c}'].map(e=>[e.type,!!e.join])")
        for t,isj in types:
            r=pg.evaluate(f"""()=>{{const B=BNY;B.S.cloud='{c}';B.S.nodes=[];const e=B.IDX['{c}']['{t}'];let n;if(e.join){{const a1=e.attrs.find(a=>a.p===e.join[0]),a2=e.attrs.find(a=>a.p===e.join[1]);const A=B.addNode(a1.o.type),Bn=B.addNode(a2.o.type);n=B.createJoin(e,A,Bn)}}else n=B.addNode('{t}');B.placeNew();const pol=B.policies();return {{F:B.files(),ends:e.join?B.endsOf(n).map(L=>L.length):null,pol:pol.map(p=>p.text)}}}}""")
            validate(r['F'],f'{c}:{t}')
            if r['ends']: chk(all(x>=1 for x in r['ends']),f'{c}:{t} join ends not set {r["ends"]}')
        # ---- 3. everything together
        r=pg.evaluate(f"""()=>{{const B=BNY;B.S.cloud='{c}';B.S.nodes=[];for(const e of B.CAT['{c}'])if(!e.join)B.addNode(e.type);for(const e of B.CAT['{c}'])if(e.join){{const a1=e.attrs.find(a=>a.p===e.join[0]),a2=e.attrs.find(a=>a.p===e.join[1]);const A=B.S.nodes.find(x=>B.tf(x.type)===B.tf(a1.o.type)&&!B.isJ(x)),Bn=B.S.nodes.find(x=>B.tf(x.type)===B.tf(a2.o.type)&&!B.isJ(x)&&x!==A);if(A&&Bn)B.createJoin(e,A,Bn)}}B.placeNew();B.policies();return {{F:B.files(),n:B.S.nodes.length}}}}""")
        stats[c]=validate(r['F'],f'{c}:ALL')
        # ---- 4. every architecture check: trigger and fix
        res=pg.evaluate(f"""()=>{{const B=BNY,out=[];let tested=0;for(const row of B.ARCH['{c}']){{const [spec]=row.split('|');const t=spec.match(/^([\\w#]+)/)[1];B.S.cloud='{c}';B.S.nodes=[];const n=B.addNode(t);B.placeNew();let P=B.policies().filter(p=>p.area==='Architecture'&&p.n===n);if(!P.length){{out.push('not triggered: '+row);continue}}tested++;const before=P.map(p=>p.text);try{{for(const p of P)p.fix()}}catch(err){{out.push('fix crashed: '+row+' '+err);continue}}B.prune();const still=B.policies().filter(p=>p.area==='Architecture'&&p.n===n&&before.includes(p.text)&&p.text.includes(row.split('|')[2].slice(0,20)));if(still.length&&!still[0].text.startsWith(n.name+' is not used'))out.push('not fixed: '+still[0].text)}}return {{out,tested}}}}""")
        for x in res['out']:
            if not x.startswith('not fixed') and not x.startswith('not triggered'): fails.append(f'{c} arch: {x}')
            elif x.startswith('not fixed'): fails.append(f'{c} arch: {x}')
        stats[c+'_arch']=res['tested']; stats[c+'_untriggered']=[x for x in res['out'] if x.startswith('not triggered')]
    print('stats',json.dumps(stats,indent=0)[:1500])
    # ---- 5. UI: template wiring, labels, inspector, connect, cascade
    pg.goto(APP);pg.wait_for_timeout(500)
    _go(pg,'design');pg.wait_for_timeout(300)
    labels=pg.evaluate("[...document.querySelectorAll('.elab')].map(x=>x.textContent)")
    chk({'LB listener','Register target'}<=set(labels) and 'Route table association' not in labels,'key links labelled, plumbing hidden '+str(labels))
    pg.click('#links');pg.wait_for_timeout(100)
    labels=pg.evaluate("[...document.querySelectorAll('.elab')].map(x=>x.textContent)")
    chk({'LB listener','Register target','Route table association'}<=set(labels),'template labels with All links '+str(labels))
    pg.click('#links')
    F=pg.evaluate("BNY.files()");validate(F,'aws web template')
    m=F['main.tf']
    for s in ['resource "aws_lb_listener" "https"','certificate_arn','resource "aws_lb_target_group_attachment"','resource "aws_route_table_association"','nat_gateway_id','db_subnet_group_name']:
        chk(s in m,'web template missing '+s)
    pol=pg.evaluate("BNY.policies().filter(p=>p.area==='Architecture'&&p.sev!=='low').map(p=>p.text)")
    chk(not pol,'web template should have no med/high architecture findings: '+str(pol))
    pg.locator('.elab',has_text='LB listener').first.click();pg.wait_for_timeout(150)
    chk('Connects' in pg.inner_text('#insp'),'join inspector')
    # connect via select with chooser: web (vm) -> web-lb? add an EBS volume and connect to web
    pg.locator('.node:has(b:text-is("web"))').click()
    pg.keyboard.press('Control+k');pg.keyboard.type('ebs volume');pg.keyboard.press('Enter');pg.wait_for_timeout(200)
    chk('volume_attachment' in pg.evaluate("BNY.files()['main.tf']"),'contextual add created disk attachment')
    # remove the server -> its joins are removed (cascade)
    pg.locator('.node:has(b:text-is("web"))').click();pg.keyboard.press('Delete');pg.wait_for_timeout(150)
    m=pg.evaluate("BNY.files()['main.tf']");chk('aws_volume_attachment' not in m and 'aws_lb_target_group_attachment' not in m,'cascade delete joins')
    validate(pg.evaluate("BNY.files()"),'after delete')
    pg.keyboard.press('Control+z');pg.wait_for_timeout(150)
    # add connection select (chooser path): subnet public -> route table? pick private subnet & connect to public-rt
    pg.locator('.node:has(b:text-is("private"))').click();pg.wait_for_timeout(100)
    opts=pg.evaluate("[...document.querySelectorAll('#addconn option')].map(o=>o.textContent)")
    chk(len(opts)>3,'addconn options '+str(opts[:5]))
    # convert all clouds and back
    for c in ['azure','gcp','oci','do','aws']:
        _cloud(pg,c);pg.wait_for_timeout(250)
        validate(pg.evaluate("BNY.files()"),f'convert->{c}')
    labels=pg.evaluate("[...document.querySelectorAll('.elab')].map(x=>x.textContent)")
    chk('LB listener' in labels,'round-trip kept listener '+str(labels))
    # import with references
    _go(pg,'drift');pg.fill('#hcl','resource "aws_vpc" "core" {\n  cidr_block = "10.1.0.0/16"\n}\n\nresource "aws_subnet" "app" {\n  vpc_id     = aws_vpc.core.id\n  cidr_block = "10.1.1.0/24"\n}\n\nresource "aws_instance" "api" {\n  subnet_id = aws_subnet.app.id\n}\n\nresource "aws_ebs_volume" "data" {\n  size = 50\n}\n\nresource "aws_volume_attachment" "data_api" {\n  device_name = "/dev/sdf"\n  volume_id   = aws_ebs_volume.data.id\n  instance_id = aws_instance.api.id\n}')
    pg.click('#imp');pg.wait_for_timeout(200)
    m=pg.evaluate("BNY.files()['main.tf']")
    chk('subnet_id                   = aws_subnet.app.id' in m or re.search(r'subnet_id\s+= aws_subnet\.app\.id',m),'import kept subnet ref')
    chk(re.search(r'volume_id\s+= aws_ebs_volume\.data\.id',m) is not None,'import kept attachment refs')
    # catalog page all clouds
    _go(pg,'catalog')
    for c in ['aws','azure','gcp','oci','do']:
        pg.click(f'[data-catc={c}]');pg.wait_for_timeout(100)
        chk('Connection types' in pg.inner_text('main'),'catalog '+c)
    pg.screenshot(path='v5_catalog.png')
    # mobile overflow on all pages
    pg.set_viewport_size({'width':390,'height':844})
    for P in ['overview','design','changes','security','cost','drift','modules','catalog','activity','settings']:
        _go(pg,P);pg.wait_for_timeout(120)
        ov=pg.evaluate("document.documentElement.scrollWidth-window.innerWidth");chk(ov<=1,f'mobile overflow {ov} on {P}')
    chk(not errs,'runtime errors '+str(errs[:3]))
    print('FAILS',len(fails));print('\n'.join(fails[:60]))
    b.close()
