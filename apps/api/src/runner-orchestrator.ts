// Trusted runner orchestrator for Docker Compose / self-hosted Bunyaad.
//
// It holds RUNNER_POOL_SECRET and the Docker socket, and it never runs customer code. For every run it
// claims, it starts one disposable job container that gets only the API address and a token valid for
// that single run. The job container is non-root, read-only, capability-free, resource-bounded, has no
// Docker socket, sits on its own network and is removed when the run ends.
//   BUNYAAD_URL=http://api:8080 RUNNER_POOL_SECRET=... JOB_IMAGE=bunyaad-runner:latest JOB_NETWORK=bunyaad_jobs node dist/runner-orchestrator.js
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';

export interface JobLimits { cpus: string; memory: string; pids: number; tmpfs: string; timeoutMin: number; graceMin?: number }
export interface OrchestratorConfig {
  apiUrl: string;            // where the orchestrator claims runs
  jobApiUrl: string;         // where job containers reach the API (on the job network)
  secret: string;
  image: string;
  network: string;
  name: string;
  limits: JobLimits;
  docker?: string;
}

/** Sysctls that switch IPv6 off inside a job. On a kernel without IPv6 there is nothing to switch off
 *  (and Docker refuses the sysctl); the canary still checks that a job has no IPv6 address. */
export function noIpv6(): string[] {
  return existsSync('/proc/sys/net/ipv6/conf/all/disable_ipv6')
    ? ['--sysctl', 'net.ipv6.conf.all.disable_ipv6=1', '--sysctl', 'net.ipv6.conf.default.disable_ipv6=1'] : [];
}

/** The exact `docker run` arguments for one job. The token goes in on stdin: never in argv or the container's env.
 *  Inside, the agent starts as root with four capabilities and runs OpenTofu as uid 1000 (see runner-task.ts). */
export function jobArgs(c: OrchestratorConfig, runId: string, peer?: string): string[] {
  return ['run', '--rm', '-i', '--init', '--name', `bny-run-${runId.slice(0, 8)}-${Date.now().toString(36)}`,
    '--label', 'bunyaad.role=job', '--label', `bunyaad.run=${runId}`, '--label', `bunyaad.started=${Date.now()}`,
    '--user', '0:0', '--read-only',
    // exec: provider plugins are downloaded into the workspace and must run; Docker's default is noexec
    '--tmpfs', `/tmp:rw,exec,nosuid,nodev,size=${c.limits.tmpfs},mode=1777`,
    '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'KILL',
    '--security-opt', 'no-new-privileges:true',
    '--pids-limit', String(c.limits.pids), '--memory', c.limits.memory, '--memory-swap', c.limits.memory, '--cpus', c.limits.cpus,
    '--network', c.network, '--stop-timeout', '30',
    // no IPv6 inside jobs: not even link-local addresses to reach a neighbour on the bridge
    ...noIpv6(),
    '-e', 'BUNYAAD_URL', '-e', `RUN_TIMEOUT_MIN=${c.limits.timeoutMin}`, '-e', 'HOME=/tmp', '-e', 'JOB_CONTAINER=1',
    // the agent checks the network policy itself before customer code starts and while it runs (net-probe.ts),
    // against the sentinel: a stand-in for another customer's job that must stay unreachable
    ...(policyOff() ? [] : ['-e', 'BUNYAAD_NET_POLICY=enforce', '-e', `BUNYAAD_PEER=${peer ?? 'none'}`,
      ...(/^\d+$/.test(process.env.JOB_POLICY_WATCH_SEC ?? '') ? ['-e', `JOB_POLICY_WATCH_SEC=${process.env.JOB_POLICY_WATCH_SEC}`] : [])]),
    c.image, 'node', 'dist/runner-task.js'];
}

/** Environment of the docker CLI process that starts a job: nothing of the orchestrator's own, and no token. */
export function jobEnv(c: OrchestratorConfig): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    BUNYAAD_URL: c.jobApiUrl };
}

function docker(c: OrchestratorConfig, args: string[], env?: Record<string, string>, timeoutMs = 0, stdin?: string): Promise<{ code: number; out: string; timedOut: boolean }> {
  return new Promise(res => {
    const p = spawn(c.docker ?? 'docker', args, { env: env ?? { PATH: process.env.PATH ?? '/usr/bin:/bin', ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) },
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (stdin !== undefined) { p.stdin!.end(stdin + '\n'); }
    let out = '', timedOut = false;
    p.stdout!.on('data', d => { out += d; }); p.stderr!.on('data', d => { out += d; });
    const t = timeoutMs ? setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, timeoutMs) : null;
    p.on('error', e => { out += e.message; });
    p.on('close', code => { if (t) clearTimeout(t); res({ code: code ?? 1, out, timedOut }); });
  });
}

async function api(c: OrchestratorConfig, path: string, auth: string, body?: object) {
  return fetch(`${c.apiUrl.replace(/\/$/, '')}${path}`, { method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${auth}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
}

const policyOff = () => process.env.RUNNER_NETWORK_POLICY === 'off-unsafe-dev-only';
const canaryBase = (c: OrchestratorConfig) => ['--network', c.network, '--user', '65534:65534', '--read-only', '--cap-drop', 'ALL',
  '--security-opt', 'no-new-privileges:true', '--pids-limit', '64', '--memory', '128m', ...noIpv6()];
const sentinelName = (c: OrchestratorConfig) => `bny-sentinel-${c.network}`.replace(/[^\w.-]/g, '-');

/** A long-lived listener on the job network, standing in for another customer's job: the canary, and every
 *  job's own agent, must find it unreachable. Restarted if it is gone. Returns its IP, or '' if it cannot run. */
export async function ensureSentinel(c: OrchestratorConfig): Promise<string> {
  const name = sentinelName(c);
  const ipOf = async () => (await docker(c, ['inspect', '-f', '{{if .State.Running}}{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}{{end}}', name], undefined, 10e3)).out.trim();
  let ip = await ipOf();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
  await docker(c, ['rm', '-f', name], undefined, 15e3);
  await docker(c, ['run', '-d', '--name', name, '--label', 'bunyaad.role=sentinel', ...canaryBase(c), c.image,
    'node', '-e', "require('net').createServer(s=>s.end('sentinel')).listen(7070)"], undefined, 30e3);
  ip = await ipOf();
  return /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : '';
}

/** Run the network-policy canary (net-probe.ts) in a throwaway container on the job network. */
export async function verifyPolicy(c: OrchestratorConfig): Promise<{ ok: boolean; problems: string[]; results?: Record<string, string>; peer?: string }> {
  const u = new URL(c.jobApiUrl);
  // a stand-in for another customer's job: the probe must not be able to reach it
  const ip = await ensureSentinel(c);
  if (!ip) return { ok: false, problems: ['could not start the peer canary on the job network'] };
  const r = await docker(c, ['run', '--rm', ...canaryBase(c), '--label', 'bunyaad.role=canary', c.image, 'node', 'dist/net-probe.js', u.hostname, u.port || (u.protocol === 'https:' ? '443' : '80'), ip], undefined, 90e3);
  try { const j = JSON.parse(r.out.trim().split('\n').filter(l => l.startsWith('{')).at(-1) ?? ''); return { ok: j.ok === true && r.code === 0, problems: j.problems ?? [], results: j.results, peer: ip }; }
  catch { return { ok: false, problems: [`canary did not run: ${r.out.slice(-300)}`] }; }
}

let policyOkAt = 0, policyLostAt = 0, peerIp = '';
/** Fail closed: true only if the network policy was verified within the last POLICY_RECHECK_SEC seconds
 *  (default 15). This only gates claims: a fresh result never authorizes customer code by itself, because
 *  every job's agent checks the policy again before customer code starts and keeps checking while it runs. */
export async function policyHolds(c: OrchestratorConfig, log = console.error): Promise<boolean> {
  const fresh = Number(process.env.POLICY_RECHECK_SEC ?? 15) * 1000;
  if (policyOff()) return true;
  if (Date.now() - policyOkAt < fresh && peerIp) return true;
  const v = await verifyPolicy(c);
  if (v.ok) { policyOkAt = Date.now(); peerIp = v.peer ?? ''; return true; }
  policyOkAt = 0;
  log(`Not claiming runs: the job network policy is not in place (${v.problems.join('; ')}). Run scripts/install-runner-firewall.sh on the Docker host.`);
  return false;
}

/** Kill every job container started before `before` (policy lost while it ran). A job started after a failed
 *  check began was cleared by its own agent's check, which is newer. Unlabelled or unknown: killed. */
export async function stopAllJobs(c: OrchestratorConfig, log = console.error, before = Date.now()): Promise<number> {
  const rows = (await docker(c, ['ps', '--filter', 'label=bunyaad.role=job', '--format', '{{.ID}} {{.Label "bunyaad.started"}}'], undefined, 15e3)).out.split('\n');
  const ids = rows.map(l => l.trim().split(/\s+/)).filter(([id, t]) => /^[0-9a-f]+$/.test(id ?? '') && !(Number(t) > before)).map(([id]) => id);
  if (ids.length) { log(`Stopping ${ids.length} job container(s): the job network policy was lost.`); await docker(c, ['kill', ...ids], undefined, 30e3); }
  return ids.length;
}

/** Watchdog: re-verify the policy now. On failure stop claiming (cache cleared) and kill running jobs. */
export async function watchPolicy(c: OrchestratorConfig, log = console.error): Promise<boolean> {
  if (policyOff()) return true;
  const began = Date.now();
  const v = await verifyPolicy(c);
  if (v.ok) { policyOkAt = Date.now(); peerIp = v.peer ?? ''; return true; }
  policyOkAt = 0; policyLostAt = began;
  log(`Job network policy lost (${v.problems.join('; ')}). No new claims; stopping running jobs.`);
  await stopAllJobs(c, log, began);
  return false;
}

/** Claim one run and execute it in a disposable container. Returns false when nothing was queued. */
export async function claimAndLaunch(c: OrchestratorConfig): Promise<boolean> {
  if (!(await policyHolds(c))) return false;
  const r = await api(c, '/api/runner/claim', c.secret, { name: c.name });
  if (r.status === 204) return false;
  if (!r.ok) throw new Error(`claim failed: ${r.status}`);
  const { token } = await r.json() as { token: string };
  const runId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub as string;
  const started = Date.now();
  const args = jobArgs(c, runId, peerIp);
  const name = args[args.indexOf('--name') + 1];
  const res = await docker(c, args, jobEnv(c), (c.limits.timeoutMin + (c.limits.graceMin ?? 2)) * 60e3, token);
  if (res.timedOut) await docker(c, ['rm', '-f', name]);   // past the deadline: stop and remove the container
  // If the job did not report (crash, OOM, timeout, killed), fail the run with what we know.
  const still = await api(c, '/api/runner/job', token);
  if (still.status === 200) {
    // A job that ended without reporting may have lost its network policy (it can then lose the API too):
    // check now rather than at the next watchdog tick; on a gap this also stops every other job.
    if (!(policyLostAt >= started) && res.code !== 86 && !res.timedOut && !policyOff()) await watchPolicy(c).catch(() => {});
    const error = policyLostAt >= started || res.code === 86 ? 'stopped: the job network policy was lost' : res.timedOut ? 'run timed out'
      : res.code === 137 ? 'runner was killed (out of memory?)' : `runner exited without reporting (exit code ${res.code})`;
    await api(c, '/api/runner/logs', token, { lines: [`Job container ended: ${error}.`, ...res.out.split('\n').slice(-20).filter(Boolean)] }).catch(() => {});
    await api(c, '/api/runner/finish', token, { ok: false, exitCode: res.code || 1, summary: { add: 0, change: 0, destroy: 0, error } });
  }
  return true;
}

export function configFromEnv(): OrchestratorConfig {
  const e = process.env;
  return {
    apiUrl: e.BUNYAAD_URL ?? '', jobApiUrl: e.JOB_BUNYAAD_URL ?? e.BUNYAAD_URL ?? '', secret: e.RUNNER_POOL_SECRET ?? '',
    image: e.JOB_IMAGE ?? 'bunyaad-runner:latest', network: e.JOB_NETWORK ?? 'bunyaad_jobs',
    name: (e.RUNNER_NAME ?? hostname()).replace(/[^\w.-]/g, '-').slice(0, 80),
    limits: { cpus: e.JOB_CPUS ?? '1', memory: e.JOB_MEMORY ?? '2g', pids: Number(e.JOB_PIDS ?? 512), tmpfs: e.JOB_DISK ?? '2g',
      timeoutMin: Number(e.RUN_TIMEOUT_MIN ?? 60) },
  };
}

async function main() {
  const c = configFromEnv();
  if (!c.apiUrl || c.secret.length < 24) { console.error('Set BUNYAAD_URL and RUNNER_POOL_SECRET (24+ characters)'); process.exit(1); }
  if (policyOff() && process.env.NODE_ENV === 'production') { console.error('RUNNER_NETWORK_POLICY=off-unsafe-dev-only is refused in production'); process.exit(1); }
  const slots = Math.max(1, Number(process.env.RUNNER_CONCURRENCY ?? 2));
  let active = 0, stop = false;
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { stop = true; });
  console.log(`orchestrator ${c.name}: up to ${slots} job containers on network ${c.network}, image ${c.image}`);
  // Watchdog: keep verifying the policy (POLICY_WATCH_SEC, default 15) whether or not anything is claimed.
  const watchMs = Number(process.env.POLICY_WATCH_SEC ?? 15) * 1000;
  let watching = false;
  const watch = setInterval(() => { if (watching || stop) return; watching = true; watchPolicy(c).catch(e => console.error(String(e))).finally(() => { watching = false; }); }, watchMs);
  while (!stop) {
    if (active >= slots) { await new Promise(r => setTimeout(r, 1000)); continue; }
    try {
      active++;
      const started = claimAndLaunch(c).catch(e => { console.error((e as Error).message); return false; }).finally(() => { active--; });
      // claimAndLaunch resolves when the job ends; check quickly whether there was anything to do
      const nothing = await Promise.race([started.then(x => !x), new Promise<boolean>(r => setTimeout(() => r(false), 1500))]);
      if (nothing) await new Promise(r => setTimeout(r, 3000));
    } catch (e) { console.error((e as Error).message); await new Promise(r => setTimeout(r, 5000)); }
  }
  clearInterval(watch);
  console.log('orchestrator stopping; running job containers finish on their own and report back (each keeps checking the network policy)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
