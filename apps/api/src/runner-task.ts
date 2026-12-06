// Entry point of a managed runner task: one container per run, started by the worker in "ecs" mode.
// Env: BUNYAAD_URL, BUNYAAD_RUN_TOKEN. The task fetches its job, runs OpenTofu, reports, and exits.
import { execute } from './runner/execute.js';

const URL_ = (process.env.BUNYAAD_URL ?? '').replace(/\/$/, '');
const TOKEN = process.env.BUNYAAD_RUN_TOKEN ?? '';
const call = (path: string, body?: object) => fetch(`${URL_}${path}`, { method: body ? 'POST' : 'GET',
  headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });

async function main() {
  const r = await call('/api/runner/job');
  if (!r.ok) { console.error(`could not fetch job: ${r.status}`); process.exit(1); }
  const { job } = await r.json() as any;
  let buf: string[] = [];
  const flush = async () => { const b = buf; buf = []; if (b.length) await call('/api/runner/logs', { lines: b }); };
  const t = setInterval(() => flush().catch(() => {}), 1000);
  const res = await execute(job, { mode: 'local', image: '', tofuBin: process.env.TOFU_BIN ?? 'tofu', workRoot: '/tmp/run',
    timeoutMin: Number(process.env.RUN_TIMEOUT_MIN ?? 60) }, l => { buf.push(l); });
  clearInterval(t); await flush();
  await call('/api/runner/finish', res);
  process.exit(res.ok ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
