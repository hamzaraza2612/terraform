// Trusted runner agent inside a job container (docker compose job or ECS task): one run per container.
//
// Boundary inside the container: this agent runs as root with only CHOWN, SETUID, SETGID and KILL. It
// alone holds the run token and talks to the runner control API (job, logs, plan, finish). OpenTofu,
// and so every provider and provisioner, runs as uid 1000: it cannot read this process's environment,
// memory or file descriptors, cannot signal it, and is killed after each command (reapAll).
// The token arrives on stdin (compose) or in the environment (ECS); both are readable only by root.
import { readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execute, type ExecOptions } from './runner/execute.js';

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
  const { job } = await r.json() as any;
  let buf: string[] = [];
  const flush = async () => { const b = buf; buf = []; if (b.length) await call('/api/runner/logs', { lines: b }); };
  const t = setInterval(() => flush().catch(() => {}), 1000);
  const o: ExecOptions = { mode: 'local', image: '', tofuBin: opts.tofuBin ?? process.env.TOFU_BIN ?? 'tofu',
    workRoot: opts.workRoot ?? '/tmp/run', timeoutMin: opts.timeoutMin ?? Number(process.env.RUN_TIMEOUT_MIN ?? 60),
    ...(root && !opts.allowSameUid ? { runAs: CUSTOMER } : {}), reapAll: Boolean(opts.inJobContainer && root) };
  try {
    const res = await execute(job, o, l => { buf.push(l); });
    clearInterval(t); await flush();
    if (res.plan) await call('/api/runner/plan', { plan: res.plan.toString('base64') });
    else await call('/api/runner/finish', res);
    return res;
  } finally { clearInterval(t); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const token = readToken();
  runWithToken(process.env.BUNYAAD_URL ?? '', token, { inJobContainer: process.env.JOB_CONTAINER === '1' })
    .then(res => process.exit(res.ok ? 0 : 1)).catch(e => { console.error(String(e)); process.exit(1); });
}
