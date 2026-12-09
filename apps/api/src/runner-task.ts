// Trusted runner agent inside a job container (docker compose job or ECS task): one run per container.
//
// Boundary inside the container: this agent runs as root with only CHOWN, SETUID, SETGID and KILL. It
// alone holds the run token and talks to the runner control API (job, logs, plan, finish). OpenTofu,
// and so every provider and provisioner, runs as uid 1000: it cannot read this process's environment,
// memory or file descriptors, cannot signal it, and is killed after each command (reapAll).
// The token arrives on stdin (compose) or in the environment (ECS); both are readable only by root.
import { readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execute, reapAll, type ExecOptions } from './runner/execute.js';
import { probe } from './net-probe.js';

/** The state backend address as this agent must use it: the server's path on the agent's own API base. */
export function stateAddressFor(address: string, apiBase: string): string {
  const b = new URL(address);
  if (!/^\/api\/state\/[0-9a-f-]{36}$/.test(b.pathname) || b.search || b.hash) throw new Error('unexpected state address');
  return new URL(b.pathname, apiBase.replace(/\/?$/, '/')).toString();
}

/** Exit code of a job stopped because the network policy was missing or lost. */
export const POLICY_EXIT = 86;
const CUSTOMER = { uid: Number(process.env.JOB_UID ?? 1000), gid: Number(process.env.JOB_GID ?? 1000) };

/** Read the run token: environment first, otherwise the first line of stdin. */
export function readToken(): string {
  const fromEnv = process.env.BUNYAAD_RUN_TOKEN;
  delete process.env.BUNYAAD_RUN_TOKEN;
  if (fromEnv) return fromEnv.trim();
  const buf = Buffer.alloc(8192); let n = 0, got = 0;
  try { while ((n = readSync(0, buf, got, buf.length - got, null)) > 0) { got += n; if (buf.subarray(0, got).includes(10)) break; } } catch { /* no stdin */ }
  return buf.subarray(0, got).toString().split('\n')[0].trim();
}

/** Fetch, run and report one run, using only its one-run token. */
export async function runWithToken(baseUrl: string, token: string,
  opts: { tofuBin?: string; workRoot?: string; timeoutMin?: number; allowSameUid?: boolean; inJobContainer?: boolean } = {}) {
  const root = process.getuid?.() === 0;
  if (!root && !opts.allowSameUid) throw new Error('The runner agent must start as root so customer code runs as a separate user');
  const url = baseUrl.replace(/\/$/, '');
  const call = (path: string, body?: object) => fetch(`${url}${path}`, { method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const r = await call('/api/runner/job');
  if (!r.ok) throw new Error(`could not fetch job: ${r.status}`);
  // Network policy, checked from inside this very job (compose jobs; the orchestrator sets the variables).
  // Nothing of the customer's runs until it holds, and it is re-checked while customer code runs: if it is
  // lost, every customer process is killed and the run fails. A stale result elsewhere can't authorize this job.
  const policy = process.env.BUNYAAD_NET_POLICY === 'enforce';
  const api = new URL(url), apiPort = Number(api.port || (api.protocol === 'https:' ? 443 : 80)), peer = process.env.BUNYAAD_PEER ?? 'none';
  // With the policy gone the API may be unreachable too: then the exit code (POLICY_EXIT) tells the orchestrator.
  const fail = async (error: string, lines: string[]) => {
    await call('/api/runner/logs', { lines }).catch(() => {});
    await call('/api/runner/finish', { ok: false, exitCode: 1, summary: { add: 0, change: 0, destroy: 0, error } }).catch(() => {});
    return { ok: false, exitCode: POLICY_EXIT, summary: { add: 0, change: 0, destroy: 0, error } };
  };
  if (policy) {
    const p = await probe(api.hostname, apiPort, peer, { failFast: true });
    if (!p.ok) return fail('job network policy not in place', [`The job network policy is not in place (${p.problems.join('; ')}). No customer code was started.`]);
  }
  const { job } = await r.json() as any;
  // The server writes the state address with its public URL; a job reaches the API only at the address it was
  // given (in Compose the internal http://api:8080, the one address the job firewall allows). Keep the path.
  if (job?.backend?.address) job.backend.address = stateAddressFor(job.backend.address, url);
  let buf: string[] = [];
  const flush = async () => { const b = buf; buf = []; if (b.length) await call('/api/runner/logs', { lines: b }); };
  const t = setInterval(() => flush().catch(() => {}), 1000);
  const o: ExecOptions = { mode: 'local', image: '', tofuBin: opts.tofuBin ?? process.env.TOFU_BIN ?? 'tofu',
    workRoot: opts.workRoot ?? '/tmp/run', timeoutMin: opts.timeoutMin ?? Number(process.env.RUN_TIMEOUT_MIN ?? 60),
    ...(root && !opts.allowSameUid ? { runAs: CUSTOMER } : {}), reapAll: Boolean(opts.inJobContainer && root) };
  let lost: string[] | null = null, checking = false;
  const watch = policy ? setInterval(async () => {
    if (checking || lost) return; checking = true;
    try {
      const p = await probe(api.hostname, apiPort, peer, { failFast: true });
      if (!p.ok) { lost = p.problems; o.tainted = true; reapAll(); }
    } finally { checking = false; }
  }, Number(process.env.JOB_POLICY_WATCH_SEC ?? 10) * 1000) : null;
  try {
    const res = await execute(job, o, l => { buf.push(l); });
    if (watch) clearInterval(watch);
    clearInterval(t); await flush();
    if (lost) return fail('stopped: the job network policy was lost', [`The job network policy was lost while the run was going (${(lost as string[]).join('; ')}). Every customer process was stopped; nothing more was uploaded.`]);
    if (res.plan) await call('/api/runner/plan', { plan: res.plan.toString('base64') });
    else await call('/api/runner/finish', res);
    return res;
  } finally { clearInterval(t); if (watch) clearInterval(watch); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const token = readToken();
  runWithToken(process.env.BUNYAAD_URL ?? '', token, { inJobContainer: process.env.JOB_CONTAINER === '1' })
    .then(res => process.exit(res.ok ? 0 : res.exitCode === POLICY_EXIT ? POLICY_EXIT : 1)).catch(e => { console.error(String(e)); process.exit(1); });
}
