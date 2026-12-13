"""The guided "Create a server" flow (AWS), driven in a real browser like a customer would.

Three servers: a public Ubuntu website, a public Windows server, a private Debian server. For each one it checks
the steps, the validation messages, the board, and the generated code: no blank variables, an image looked up
automatically, a complete network, SSH or RDP only from the given IP, the key, the outputs. The code is checked
with `tofu fmt`, and with VALIDATE=1 (CI, where the provider can be downloaded) with `tofu init` + `tofu validate`.
Prints PASS/FAIL; exit 1 on any failure.
"""
import os, re, shutil, subprocess, sys, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
APP = (ROOT / "index.html").as_uri()
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGp3Q0Zk2bF1nqv9yWm3x7K0aYcQkq8m0m8JbZb1c2dX you@laptop"
fails = []
def ok(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {str(detail)[:1200]}"), flush=True)
    if not cond: fails.append(name)

CASES = [
    dict(name="shop-web", region="ap-south-1", os="ubuntu-24.04", size="t3.small", disk="30", pub=True, ip="198.51.100.7", web=True, nginx=True),
    dict(name="win-box", region="eu-west-1", os="windows-2022", size="t3.medium", disk="40", pub=True, ip="203.0.113.0/28", web=False, nginx=False),
    dict(name="worker", region="us-east-1", os="debian-12", size="t3.micro", disk="10", pub=False, ip="", web=False, nginx=False),
]

def run_case(pg, c):
    pg.evaluate("()=>{BNY.S.nodes=[];BNY.S.page='design';BNY.render()}"); pg.wait_for_timeout(300)
    if pg.is_visible("#helppop"): pg.click("#helppop .btn.pri")
    ok(f"{c['name']}: the empty board offers 'Create a server'", pg.is_visible(".emptyb [data-vm=open]") and pg.is_visible(".lstart"))
    pg.click(".emptyb [data-vm=open]"); pg.wait_for_selector("#vmw .vm-steps")
    pg.fill("#vm-name", "Bad Name!"); pg.click("[data-vm=next]")
    ok(f"{c['name']}: a bad name is refused with a plain message", "lower-case" in pg.inner_text(".vm-err"))
    pg.fill("#vm-name", c["name"]); pg.select_option("#vm-region", c["region"]); pg.click("[data-vm=next]")
    pg.click(f"label.vm-c:has(input[value='{c['os']}'])"); pg.click("[data-vm=next]")
    pg.click(f"label.vm-c:has(input[value='{c['size']}'])"); pg.fill("#vm-disk", c["disk"]); pg.click("[data-vm=next]")
    ok(f"{c['name']}: step 4 (access) reached", "Access" in pg.inner_text(".vm-steps li.on"), pg.inner_text("#vmw")[:300])
    if not c["pub"]: pg.click("label.vm-c:has(input[name=vm-pub][value='0'])")
    pg.click("[data-vm=next]")
    ok(f"{c['name']}: access step will not continue without what it needs", pg.is_visible(".vm-err"))
    if c["pub"]: pg.fill("#vm-from", c["ip"])
    if c["web"]: pg.check("#vm-web")
    if c["nginx"]: pg.check("#vm-nginx")
    pg.fill("#vm-key", "-----BEGIN OPENSSH PRIVATE KEY-----"); pg.click("[data-vm=next]")
    ok(f"{c['name']}: a private key is refused", "never paste the private key" in pg.inner_text(".vm-err"))
    pg.fill("#vm-key", KEY); pg.click("[data-vm=next]")
    review = pg.inner_text("#vmw")
    ok(f"{c['name']}: review lists what will be created, with a monthly estimate", "Monthly estimate" in review and "Server" in review and "SSH key" in review, review[:500])
    pg.click("[data-vm=next]"); pg.wait_for_selector(".vm-ok")
    ok(f"{c['name']}: done screen explains the next steps (save, plan, log in)", all(x in pg.inner_text("#vmw") for x in ("Save", "Deploy", "Log in")))
    pg.click("[data-vm=close]"); pg.wait_for_timeout(300)
    return pg.evaluate("BNY.files()"), pg.evaluate("BNY.S.nodes.map(n=>n.type)"), pg.evaluate("BNY.policies().map(p=>p.sev+': '+p.text)")

def check_code(c, files, types, pol):
    m = files["main.tf"]; out = files["outputs.tf"]; var = files["variables.tf"]; tfv = files["envs/prod.tfvars"]
    want = ["aws_vpc", "aws_subnet", "aws_route_table", "aws_route_table_association", "aws_security_group", "aws_key_pair", "aws_instance"] + (["aws_internet_gateway", "aws_eip"] if c["pub"] else [])
    ok(f"{c['name']}: board has the complete set ({len(want)} resources)", sorted(set(types)) == sorted(set(want)), types)
    ok(f"{c['name']}: no design checks fail", not pol, pol)
    declared = set(re.findall(r'variable "(\w+)"', var)); valued = set(re.findall(r"^(\w+)\s*=", tfv, re.M)) | {"state_passphrase"}
    ok(f"{c['name']}: every variable has a value in the tfvars (nothing left blank)", declared <= valued, declared - valued)
    ok(f"{c['name']}: the image is looked up automatically", "ami                         = data.aws_ami." in m and 'data "aws_ami"' in m and "var.ami_id" not in m)
    ok(f"{c['name']}: region and size land in the tfvars", f'region' in tfv and c["region"] in tfv and c["size"] in tfv, tfv)
    port = "3389" if c["os"].startswith("windows") else "22"
    cidr = (c["ip"] if "/" in c["ip"] else c["ip"] + "/32") if c["pub"] else "10.0.0.0/16"
    ok(f"{c['name']}: login port {port} open only to {cidr}", re.search(rf'from_port\s+= {port}\s+to_port\s+= {port}\s+protocol\s+= "tcp"\s+cidr_blocks = \["{re.escape(cidr)}"\]', m) is not None, m[m.find('aws_security_group'):][:500])
    ok(f"{c['name']}: web ports {'open' if c['web'] else 'closed'}", ("from_port   = 443" in m) == c["web"])
    ok(f"{c['name']}: no separate rule resources mixed with inline rules", "aws_vpc_security_group_ingress_rule" not in m)
    ok(f"{c['name']}: the SSH key is attached", "key_name                    = aws_key_pair." in m and KEY in m)
    ok(f"{c['name']}: disk {c['disk']} GB, encrypted", f"volume_size = {c['disk']}" in m and "encrypted   = true" in m)
    ok(f"{c['name']}: startup script {'installs nginx' if c['nginx'] else 'absent'}", ("apt-get install -y nginx" in m) == c["nginx"])
    if c["pub"]:
        ok(f"{c['name']}: internet route through the gateway", re.search(r'cidr_block = "0\.0\.0\.0/0"\s+gateway_id = aws_internet_gateway\.', m) is not None)
        ok(f"{c['name']}: outputs give the public IP and how to log in", "_public_ip" in out and ("Remote Desktop" in out if port == "3389" else "ssh " in out), out)
    else:
        ok(f"{c['name']}: private server has no public IP, no internet gateway and no internet route", "aws_eip" not in m and "aws_internet_gateway" not in m and "_public_ip" not in out and "0.0.0.0/0\"\n    gateway_id" not in m and "  route {" not in m)

def tofu_check(c, files):
    d = Path(tempfile.mkdtemp(prefix=f"vm-{c['name']}-"))
    for k, v in files.items():
        if k.endswith((".tf", ".tfvars")) and not k.startswith("tests/"):
            (d / k).parent.mkdir(parents=True, exist_ok=True); (d / k).write_text(v)
    # the S3 backend needs AWS access at init; for validation the backend is irrelevant
    (d / "providers.tf").write_text(re.sub(r'\n  backend "s3" \{.*?\n  \}\n', "\n", files["providers.tf"], flags=re.S))
    r = subprocess.run(["tofu", "fmt", "-check=false", "-write=false", "-list=false", str(d)], capture_output=True, text=True)
    ok(f"{c['name']}: generated code parses (tofu fmt)", r.returncode == 0, r.stderr)
    if os.environ.get("VALIDATE") == "1":
        r = subprocess.run(["bash", "-c", "tofu init -backend=false -input=false >/dev/null && tofu validate -no-color"], cwd=d, capture_output=True, text=True, timeout=600)
        ok(f"{c['name']}: tofu validate with the real AWS provider", r.returncode == 0 and "valid" in r.stdout, r.stdout + r.stderr)
    else:
        print(f"NOT VERIFIED {c['name']}: tofu validate (set VALIDATE=1 where the provider can be downloaded)")
    shutil.rmtree(d, ignore_errors=True)

errs = []
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(APP); pg.wait_for_timeout(700)
    for c in CASES:
        files, types, pol = run_case(pg, c)
        check_code(c, files, types, pol)
        tofu_check(c, files)
    # other clouds: the button is not offered where the guided flow does not exist yet
    pg.evaluate("()=>{BNY.S.cloud='gcp';BNY.S.nodes=[];BNY.render()}"); pg.wait_for_timeout(300)
    ok("other clouds: no half-working 'Create a server' button", not pg.is_visible(".lstart"))
    b.close()
ok("no JavaScript errors", not errs, errs)
print(len(fails), "failed"); sys.exit(1 if fails else 0)
