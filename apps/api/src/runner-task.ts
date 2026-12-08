// Entry point of a managed runner task: one container per run, started by the worker in "ecs" mode.
// Env: BUNYAAD_URL, BUNYAAD_RUN_TOKEN. The task fetches its job, runs OpenTofu, reports, and exits.
import { fileURLToPath } from 'node:url';
import { execute } from './runner/execute.js';

/** Fetch, run and report one run, using only its one-run token. */
export async function runWithToken(baseUrl: string, token: string, opts: { tofuBin?: string; workRoot?: string; timeoutMin?: number } = {}) {
  const url = baseUrl.replace(/\/$/, '');
  const call = (path: string, body?: object) => fetch(`${url}${path}`, { method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const r = await call('/api/runner/job');
  if (!r.ok) throw new Error(`could not fetch job: ${r.status}`);
  const { job } = await r.json() as any;
  let buf: string[] = [];
  const flush = async () => { const b = buf; buf = []; if (b.length) await call('/api/runner/logs', { lines: b }); };
  const t = setInterval(() => flush().catch(() => {}), 1000);
  try {
    const res = await execute(job, { mode: 'local', image: '', tofuBin: opts.tofuBin ?? process.env.TOFU_BIN ?? 'tofu',
      workRoot: opts.workRoot ?? '/tmp/run', timeoutMin: opts.timeoutMin ?? Number(process.env.RUN_TIMEOUT_MIN ?? 60) }, l => { buf.push(l); });
    clearInterval(t); await flush();
    if (res.plan) await call('/api/runner/plan', { plan: res.plan.toString('base64') });
    else await call('/api/runner/finish', res);
    return res;
  } finally { clearInterval(t); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runWithToken(process.env.BUNYAAD_URL ?? '', process.env.BUNYAAD_RUN_TOKEN ?? '')
    .then(res => process.exit(res.ok ? 0 : 1)).catch(e => { console.error(e); process.exit(1); });
}
