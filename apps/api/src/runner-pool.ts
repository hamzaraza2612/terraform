// Pool runner for docker compose / self-hosted Bunyaad. It runs customer OpenTofu code, so it is given
// nothing but the API address and RUNNER_POOL_SECRET: no database, no MASTER_KEY, no signing keys.
// It claims one run at a time and gets a token that is valid for that run only.
//   BUNYAAD_URL=http://api:8080 RUNNER_POOL_SECRET=... node dist/runner-pool.js
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runWithToken } from './runner-task.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Claim and run one queued run. Returns false when there was nothing to do. */
export async function claimAndRun(baseUrl: string, secret: string, name: string, opts: { workRoot?: string; tofuBin?: string } = {}) {
  const url = baseUrl.replace(/\/$/, '');
  const r = await fetch(`${url}/api/runner/claim`, { method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
  if (r.status === 204) return false;
  if (!r.ok) throw new Error(`claim failed: ${r.status}`);
  const { token } = await r.json() as { token: string };
  await runWithToken(url, token, opts);
  return true;
}

async function main() {
  const url = process.env.BUNYAAD_URL ?? '', secret = process.env.RUNNER_POOL_SECRET ?? '';
  const name = (process.env.RUNNER_NAME ?? hostname()).replace(/[^\w.-]/g, '-').slice(0, 80);
  if (!url || secret.length < 24) { console.error('Set BUNYAAD_URL and RUNNER_POOL_SECRET (24+ characters)'); process.exit(1); }
  let stop = false;
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { stop = true; });
  console.log(`runner ${name} polling ${url}`);
  while (!stop) {
    try { if (!(await claimAndRun(url, secret, name))) await sleep(3000); }
    catch (e) { console.error((e as Error).message); await sleep(10000); }
  }
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
