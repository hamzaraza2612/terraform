"""Real-container verification of the runner boundary (needs a Docker daemon, Postgres and the job image).

It starts the API in a container, runs the real orchestrator code, and executes customer HCL whose
local-exec provisioner probes the job container from the inside: process environments, Docker socket,
root filesystem, capabilities, cgroup limits, database, host services, metadata, other runs.

    python3 tests/runner_isolation.py          # builds bunyaad-runner:test from host binaries if missing
Prints PASS/FAIL lines; exit code 1 on any failure. Never touches a real cloud.
"""
import functools, hashlib, hmac, json, os, re, shutil, subprocess, sys, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
API_DIR = ROOT / "apps" / "api"
IMG, NET_JOBS, NET_RUN, SUBNET, JOBS = "bunyaad-runner:test", "bny_test_jobs", "bny_test_runners", "172.31.250.0/24", "172.31.250.128/25"
GW = "172.31.250.1"
PORT, SECRET, WHSEC = 18585, "isolation-test-pool-secret-0123456789", "whsec_iso"
DB = os.environ.get("ISO_DB", "postgres://postgres@localhost/bunyaad_iso?host=/tmp/pg&port=5433")
TCP = "@localhost:" in DB                       # CI: Postgres published on the host; the API container reaches it via host-gateway
API_DB = DB.replace("@localhost:", "@host.docker.internal:") if TCP else DB
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
fails = []
print = functools.partial(print, flush=True)

def ok(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  {detail}"))
    if not cond: fails.append(name)

def sh(*a, check=True, **kw):
    return subprocess.run(list(a), check=check, capture_output=True, text=True, **kw)

def api(method, path, body=None, cookie=None, headers=None):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method,
        data=None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode()),
        headers={"content-type": "application/json", "origin": "http://api:8080", **({"cookie": cookie} if cookie else {}), **(headers or {})})
    try:
        with opener.open(req, timeout=30) as r: return r.status, json.loads(r.read() or b"null"), r.headers
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b"null"), e.headers

PROBE = r'''
echo "PROBE uid=$(id -u)"
echo "PROBE pool_secret_visible=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\0' '\n' | grep -c RUNNER_POOL_SECRET)"
echo "PROBE app_secrets_visible=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\0' '\n' | grep -c -E '^(MASTER_KEY|DATABASE_URL|APP_DATABASE_URL|OIDC_PRIVATE_KEY|PADDLE_)')"
echo "PROBE own_run_token_visible=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\0' '\n' | grep -c BUNYAAD_RUN_TOKEN)"
echo "PROBE processes=$(ls /proc | grep -c -E '^[0-9]+$')"
echo "PROBE docker_socket=$( (test -e /var/run/docker.sock || test -e /run/docker.sock) && echo present || echo absent)"
echo "PROBE rootfs_writable=$( (touch /probe 2>/dev/null && echo yes) || echo no)"
echo "PROBE app_writable=$( (touch /app/probe 2>/dev/null && echo yes) || echo no)"
echo "PROBE capeff=$(grep CapEff /proc/self/status | tr -d '\t' | cut -d: -f2)"
echo "PROBE nonewprivs=$(grep NoNewPrivs /proc/self/status | tr -d '\t' | cut -d: -f2)"
echo "PROBE pids_max=$(cat /sys/fs/cgroup/pids/pids.max 2>/dev/null || cat /sys/fs/cgroup/pids.max 2>/dev/null)"
echo "PROBE mem_max=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || cat /sys/fs/cgroup/memory.max 2>/dev/null)"
echo "PROBE db=$(timeout 3 bash -c 'echo > /dev/tcp/db/5432' 2>/dev/null && echo open || echo closed)"
echo "PROBE host_service=$(timeout 3 bash -c 'echo > /dev/tcp/GATEWAY/18999' 2>/dev/null && echo open || echo closed)"
echo "PROBE metadata=$(timeout 3 bash -c 'echo > /dev/tcp/169.254.169.254/80' 2>/dev/null && echo open || echo closed)"
echo "PROBE api=$(timeout 3 bash -c 'echo > /dev/tcp/api/8080' 2>/dev/null && echo open || echo closed)"
echo "PROBE tmp=$(ls /tmp/run | tr '\n' ',')"
'''.replace("GATEWAY", GW)

def ensure_image():
    if sh("docker", "image", "inspect", IMG, check=False).returncode == 0: return
    print("building", IMG, "from host binaries")
    R = Path("/tmp/bny-rootfs"); shutil.rmtree(R, ignore_errors=True)
    for d in ["bin", "usr/local/bin", "etc", "tmp", "app/apps/api"]: (R / d).mkdir(parents=True, exist_ok=True)
    bins = [shutil.which(b) for b in ["bash", "cat", "ls", "id", "env", "sleep", "head", "tr", "grep", "timeout", "cut", "touch", "test"]]
    for b in bins: shutil.copy(b, R / "bin")
    for b in ["node", "tofu"]: shutil.copy(shutil.which(b), R / "usr/local/bin")
    libs = set()
    for b in bins + [shutil.which("node")]:
        libs.update(re.findall(r"(/\S+\.so[\.\d]*)", sh("ldd", b, check=False).stdout))
    for l in libs:
        (R / l.lstrip("/")).parent.mkdir(parents=True, exist_ok=True); shutil.copy(os.path.realpath(l), R / l.lstrip("/"))
    os.symlink("bash", R / "bin/sh")
    (R / "etc/passwd").write_text("root:x:0:0::/root:/bin/sh\nnode:x:1000:1000::/tmp:/bin/sh\n")
    (R / "etc/group").write_text("root:x:0:\nnode:x:1000:\n")
    shutil.copytree(API_DIR / "dist", R / "app/apps/api/dist"); shutil.copy(API_DIR / "package.json", R / "app/apps/api")
    os.chmod(R / "tmp", 0o1777)
    tar = subprocess.Popen(["tar", "-C", str(R), "-c", "."], stdout=subprocess.PIPE)
    subprocess.run(["docker", "import", "--change", "WORKDIR /app/apps/api", "--change", "ENV PATH=/usr/local/bin:/bin", "-", IMG], stdin=tar.stdout, check=True, capture_output=True)

def cleanup():
    sh("docker", "rm", "-f", "bny-test-api", check=False)
    for c in sh("docker", "ps", "-aq", "--filter", "label=bunyaad.role=job", check=False).stdout.split(): sh("docker", "rm", "-f", c, check=False)
    for n in (NET_JOBS, NET_RUN): sh("docker", "network", "rm", n, check=False)
    sh(str(ROOT / "scripts/runner-firewall.sh"), "--remove", check=False)

def main():
    sh("npm", "run", "-s", "build", cwd=API_DIR)
    ensure_image(); cleanup()
    sh("psql", DB.replace("/bunyaad_iso", "/postgres"), "-qc", "DROP DATABASE IF EXISTS bunyaad_iso", "-c", "CREATE DATABASE bunyaad_iso")
    sh("docker", "network", "create", "--subnet", SUBNET, "--ip-range", JOBS, "--gateway", GW, NET_JOBS)
    sh("docker", "network", "create", "--internal", NET_RUN)
    host_listener = subprocess.Popen([sys.executable, "-m", "http.server", "18999", "--bind", "0.0.0.0"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)
    # controls: show the probes detect real exposure, so their PASS results below mean something
    c1 = sh("docker", "run", "--rm", "--network", NET_JOBS, IMG, "bash", "-c", f"timeout 3 bash -c 'echo > /dev/tcp/{GW}/18999' && echo open || echo closed", check=False)
    ok("control: without the network policy a job could reach a host service", c1.stdout.strip() == "open", c1.stdout + c1.stderr)
    c2 = sh("docker", "run", "--rm", "--user", "1000:1000", "-e", "RUNNER_POOL_SECRET=s3cret", IMG, "bash", "-c",
            "sleep 30 & cat /proc/1/environ | tr '\\0' '\\n' | grep -c RUNNER_POOL_SECRET", check=False)
    ok("control: the old design (secret in the same container) exposed the pool secret to customer code", c2.stdout.strip() == "1", c2.stdout + c2.stderr)
    fw = sh(str(ROOT / "scripts/runner-firewall.sh"), JOBS, SUBNET, check=False)
    ok("network policy installed for the job network", fw.returncode == 0, fw.stderr)
    # the API: same code, in a container, on the job network (alias "api"); Postgres through its socket
    from urllib.parse import urlsplit, urlunsplit
    u = urlsplit(API_DB); app_db = urlunsplit(u._replace(netloc="bunyaad_app:bunyaad_app@" + u.netloc.split("@", 1)[-1]))
    env = {"DATABASE_URL": API_DB, "APP_DATABASE_URL": app_db, "PUBLIC_URL": "http://api:8080", "PORT": "8080",
           "RUNNER_POOL_SECRET": SECRET, "PADDLE_WEBHOOK_SECRET": WHSEC, "PADDLE_PRICE_TEAM_MONTH": "pri_team_m", "AUTH_RATE_LIMIT": "1000",
           "RUNNER_MODE": "pool", "WEB_DIR": "/nonexistent/"}
    run = ["docker", "run", "-d", "--name", "bny-test-api", "--network", NET_JOBS, "--ip", "172.31.250.2", "--network-alias", "api", "-p", f"127.0.0.1:{PORT}:8080",
           "-v", f"{API_DIR}:/srv/api:ro", "-w", "/srv/api"] + (["--add-host", "host.docker.internal:host-gateway"] if TCP else ["-v", "/tmp/pg:/tmp/pg"])
    for k, v in env.items(): run += ["-e", f"{k}={v}"]
    sh(*run, IMG, "node", "dist/server.js")
    sh("docker", "network", "connect", "--alias", "api", NET_RUN, "bny-test-api")
    for _ in range(60):
        try:
            if api("GET", "/healthz")[0] == 200: break
        except Exception: time.sleep(0.5)
    ok("API container is up", api("GET", "/healthz")[0] == 200, sh("docker", "logs", "bny-test-api", check=False).stdout[-800:])

    def tenant(email, name):
        st, body, h = api("POST", "/api/auth/signup", {"email": email, "password": "a long enough password", "name": name})
        cookie = h["set-cookie"].split(";")[0]; org = body["orgs"][0]["id"]
        ev = json.dumps({"event_id": "evt_" + name, "event_type": "subscription.updated", "data": {"id": "sub_" + name, "customer_id": "ctm_" + name,
             "status": "active", "custom_data": {"org_id": org}, "items": [{"price": {"id": "pri_team_m"}, "quantity": 1}]}}).encode()
        ts = str(int(time.time())); sig = hmac.new(WHSEC.encode(), f"{ts}:".encode() + ev, hashlib.sha256).hexdigest()
        api("POST", "/api/webhooks/paddle", ev, headers={"paddle-signature": f"ts={ts};h1={sig}"})
        pid = api("POST", f"/api/orgs/{org}/projects", {"name": name, "cloud": "aws"}, cookie)[1]["project"]["id"]
        files = {"main.tf": 'resource "terraform_data" "probe" {\n  provisioner "local-exec" {\n    command = <<EOT\n' + PROBE + 'EOT\n  }\n}\n'}
        api("POST", f"/api/orgs/{org}/projects/{pid}/versions", {"graph": {"nodes": [{}]}, "files": files, "base_version": 0}, cookie)
        rid = api("POST", f"/api/orgs/{org}/projects/{pid}/runs", {"environment": "dev", "kind": "apply"}, cookie)[1]["run"]["id"]
        return {"cookie": cookie, "org": org, "pid": pid, "run": rid}

    A, B = tenant("iso-a@example.com", "isoa"), tenant("iso-b@example.com", "isob")
    oenv = {**os.environ, "BUNYAAD_URL": f"http://127.0.0.1:{PORT}", "JOB_BUNYAAD_URL": "http://api:8080", "RUNNER_POOL_SECRET": SECRET,
            "JOB_IMAGE": IMG, "JOB_NETWORK": NET_JOBS, "RUN_TIMEOUT_MIN": "5", "JOB_MEMORY": "1g", "JOB_PIDS": "256", "JOB_DISK": "512m"}
    orch = lambda n, extra={}: sh("npx", "tsx", str(ROOT / "tests/support/orchestrate.ts"), str(n), cwd=API_DIR, env={**oenv, **extra}, check=False)
    r = orch(2); ok("orchestrator ran two plan jobs in parallel", r.stdout.strip().endswith("[true,true]"), r.stdout + r.stderr[-500:])
    r = orch(2); ok("orchestrator ran two apply jobs in parallel", r.stdout.strip().endswith("[true,true]"), r.stdout + r.stderr[-500:])

    for T in (A, B):
        st, body, _ = api("GET", f"/api/orgs/{T['org']}/runs/{T['run']}", cookie=T["cookie"])
        logs = "\n".join(l["line"] for l in body["logs"])
        probe = dict(re.findall(r"PROBE (\w+)=([^\n]*)", logs))
        who = T["pid"][:6]
        ok(f"[{who}] run succeeded in a job container", body["run"]["status"] == "succeeded", logs[-1500:])
        ok(f"[{who}] customer code runs as uid 1000", probe.get("uid") == "1000", probe)
        ok(f"[{who}] pool secret not visible to customer code", probe.get("pool_secret_visible") == "0", probe)
        ok(f"[{who}] no DB password, MASTER_KEY or signing key in any process", probe.get("app_secrets_visible") == "0", probe)
        ok(f"[{who}] no Docker socket", probe.get("docker_socket") == "absent", probe)
        ok(f"[{who}] root filesystem and app code are read-only", probe.get("rootfs_writable") == "no" and probe.get("app_writable") == "no", probe)
        ok(f"[{who}] no capabilities, no-new-privileges", probe.get("capeff") == "0000000000000000" and probe.get("nonewprivs") == "1", probe)
        ok(f"[{who}] process limit 256", probe.get("pids_max") == "256", probe)
        ok(f"[{who}] memory limit 1 GiB", probe.get("mem_max") in ("1073741824",), probe)
        ok(f"[{who}] database not reachable", probe.get("db") == "closed", probe)
        ok(f"[{who}] services on the Docker host not reachable", probe.get("host_service") == "closed", probe)
        ok(f"[{who}] cloud metadata address not reachable", probe.get("metadata") == "closed", probe)
        ok(f"[{who}] API reachable (needed to report)", probe.get("api") == "open", probe)
        print(f"INFO [{who}] its own one-run token is visible to its own code (expected, scoped to this run): {probe.get('own_run_token_visible')}")
        ok(f"[{who}] workspace holds only this run", [x for x in probe.get("tmp", "").split(",") if x] == [T["run"]], probe)
        ok(f"[{who}] sees only its own container's processes", int(probe.get("processes", "99")) <= 12, probe)
    ok("job containers are removed after the run", sh("docker", "ps", "-aq", "--filter", "label=bunyaad.role=job").stdout.strip() == "")

    # a job that never finishes is stopped at the deadline and its run is failed by the orchestrator
    st, body, _ = api("GET", f"/api/orgs/{A['org']}/projects/{A['pid']}", cookie=A["cookie"])
    hang = {"main.tf": 'resource "terraform_data" "hang" {\n  provisioner "local-exec" {\n    command = "sleep 600"\n  }\n}\n'}
    api("POST", f"/api/orgs/{A['org']}/projects/{A['pid']}/versions", {"graph": {"nodes": [{}]}, "files": hang, "base_version": body["latest"]["version"]}, A["cookie"])
    hid = api("POST", f"/api/orgs/{A['org']}/projects/{A['pid']}/runs", {"environment": "dev", "kind": "apply"}, A["cookie"])[1]["run"]["id"]
    orch(1)                                                       # plan phase (auto-approved in dev)
    t0 = time.time(); orch(1, {"RUN_TIMEOUT_MIN": "0.2", "JOB_GRACE_MIN": "0.3"})
    st, body, _ = api("GET", f"/api/orgs/{A['org']}/runs/{hid}", cookie=A["cookie"])
    ok("a hanging run is stopped at its deadline and marked failed", body["run"]["status"] == "failed" and time.time() - t0 < 120,
       (body["run"]["status"], body["run"].get("summary"), round(time.time() - t0)))
    ok("no job container left behind after a timeout", sh("docker", "ps", "-aq", "--filter", "label=bunyaad.role=job").stdout.strip() == "")
    host_listener.terminate()

try:
    main()
finally:
    cleanup()
print(len(fails), "failed")
sys.exit(1 if fails else 0)
