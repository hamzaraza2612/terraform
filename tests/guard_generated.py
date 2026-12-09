"""Every configuration the designer can generate must pass the managed-run credential guard: no false refusals.
For each of the five clouds, one design with every catalog service is generated in the
real app, and the files are checked with apps/api/src/credential-guard.ts. Prints PASS/FAIL; exit 1 on failure."""
import json, subprocess, sys, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
APP = (ROOT / "index.html").as_uri()
fails = []
def ok(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {str(detail)[:1500]}"), flush=True)
    if not cond: fails.append(name)

sets = {}
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(); pg.goto(APP); pg.wait_for_timeout(600)
    for cloud in ["aws", "azure", "gcp", "oci", "do"]:
        sets[f"{cloud}: every service"] = pg.evaluate("""c => { const B = BNY, S = B.S; S.cloud = c; S.nodes = [];
            for (const e of B.CAT[c]) if (!e.join) { try { B.addNode(e.type) } catch (x) {} }
            return B.files() }""", cloud)
    b.close()

tmp = Path(tempfile.mkdtemp()) / "sets.json"; tmp.write_text(json.dumps(sets))
js = """import { credentialProblems } from '%s'; import { readFileSync } from 'node:fs';
const sets = JSON.parse(readFileSync(process.argv[2], 'utf8')); const out = {};
for (const [k, f] of Object.entries(sets)) out[k] = { resources: Object.values(f).join('').split('\\nresource "').length - 1, tf: Object.keys(f).filter(x => x.endsWith('.tf')).length, problems: credentialProblems(f) };
console.log(JSON.stringify(out));""" % (ROOT / "apps/api/src/credential-guard.ts")
script = tmp.with_name("check.ts"); script.write_text(js)
r = subprocess.run(["npx", "tsx", str(script), str(tmp)], cwd=ROOT / "apps" / "api", capture_output=True, text=True, timeout=300)
res = json.loads(r.stdout.strip().splitlines()[-1]) if r.returncode == 0 else {}
ok("guard ran over the generated designs", r.returncode == 0 and res, r.stderr[-1000:])
for k, v in res.items():
    ok(f"{k}: {v['resources']} resources in {v['tf']} .tf files, accepted by the guard", v["resources"] > 10 and not v["problems"], v)
print(len(fails), "failed"); sys.exit(1 if fails else 0)
