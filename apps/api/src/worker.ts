import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { one, q, withOrg } from './db.js';
import { migrate } from './migrate.js';
import { finishRun, loadJob, logSink, storePlan } from './runs.js';
import { execute, type ExecOptions } from './runner/execute.js';
import { audit, count } from './audit.js';
import { runnerToken } from './keys.js';
import { ECSClient, RunTaskCommand } from '@aws-sdk/client-ecs';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

// Managed runner fleet: claims queued runs from all tenants (managed pool only), runs them isolated,
// and schedules drift checks. Scale out by running more copies; claims use SKIP LOCKED.

const NAME = `worker:${hostname()}:${process.pid}`;
const opts: ExecOptions = { mode: config.runner.mode as any, image: config.runner.image, tofuBin: config.runner.tofuBin,
  workRoot: config.runner.workRoot, timeoutMin: config.runner.timeoutMin, network: process.env.RUNNER_NETWORK };

/** Why this worker must not execute customer code itself, or null when it may. */
export function localRunBlocked(mode = opts.mode as string, allowLocal = config.runner.allowLocal): string | null {
  if (mode === 'pool') return 'pool mode: separate runner containers claim runs';
  if (mode === 'local' && !allowLocal)
    return 'RUNNER_MODE=local is refused in production: customer code would run next to the database password and MASTER_KEY. Use RUNNER_MODE=pool (docker compose) or ecs.';
  return null;
}

export async function runOnce(): Promise<boolean> {
  if (localRunBlocked()) return false;
  const c = await one('SELECT * FROM claim_run($1, NULL)', [NAME]);
  if (!c?.run_id) return false;
  if (opts.mode === ('ecs' as any)) { await launchEcs(c.org_id, c.run_id); return true; }
  const sink = logSink(c.org_id, c.run_id);
  try {
    const job = await loadJob(c.org_id, c.run_id);
    sink.log(`Run ${job.kind} (${job.phase ?? 'plan'} phase) started on the Bunyaad managed runner.`);
    const res = await execute(job, opts, sink.log);
    await sink.close();
    if (res.plan) await storePlan(c.org_id, c.run_id, res.plan);
    else await finishRun(c.org_id, c.run_id, res);
  } catch (e) {
    sink.log(`Run failed: ${(e as Error).message}`);
    await sink.close();
    await finishRun(c.org_id, c.run_id, { ok: false, exitCode: 1, summary: { add: 0, change: 0, destroy: 0, error: (e as Error).message.slice(0, 300) } });
  }
  return true;
}

// ECS mode: each run gets its own Fargate task (its own micro-VM), started with a one-run token.
const ecs = new ECSClient({});
async function launchEcs(orgId: string, runId: string) {
  const sink = logSink(orgId, runId);
  try {
    const token = await runnerToken(runId, config.runner.timeoutMin + 15);
    const r = await ecs.send(new RunTaskCommand({
      cluster: process.env.ECS_CLUSTER, taskDefinition: process.env.RUNNER_TASK_DEFINITION, launchType: 'FARGATE', count: 1,
      networkConfiguration: { awsvpcConfiguration: { subnets: (process.env.RUNNER_SUBNETS ?? '').split(',').filter(Boolean),
        securityGroups: (process.env.RUNNER_SECURITY_GROUPS ?? '').split(',').filter(Boolean), assignPublicIp: 'DISABLED' } },
      overrides: { containerOverrides: [{ name: 'runner', environment: [
        { name: 'BUNYAAD_URL', value: config.publicUrl }, { name: 'BUNYAAD_RUN_TOKEN', value: token }] }] },
      tags: [{ key: 'bunyaad:run', value: runId }],
    }));
    if (r.failures?.length) throw new Error(r.failures.map(f => f.reason).join(', '));
    sink.log('Runner task started.');
  } catch (e) {
    sink.log(`Could not start the runner: ${(e as Error).message}`);
    await sink.close();
    await finishRun(orgId, runId, { ok: false, exitCode: 1, summary: { add: 0, change: 0, destroy: 0, error: 'runner did not start' } });
    return;
  }
  await sink.close();
}

/** Pull official price lists (pricing/sync.py) and store a snapshot the API serves. */
export async function syncPrices(script = process.env.PRICING_SCRIPT ?? '/app/pricing/sync.py') {
  const out = `/tmp/prices-${process.pid}.json`;
  const code = await new Promise<number>(res => {
    const p = spawn('python3', [script, '--out', out], { stdio: 'inherit', env: process.env });
    p.on('error', () => res(1)); p.on('close', c => res(c ?? 1));
  });
  if (code !== 0) throw new Error('price sync failed');
  const body = JSON.parse(await readFile(out, 'utf8'));
  await q('INSERT INTO price_snapshots (generated_at, body) VALUES ($1, $2)', [body.generated_at, body]);
  await q('DELETE FROM price_snapshots WHERE id NOT IN (SELECT id FROM price_snapshots ORDER BY id DESC LIMIT 30)');
}

/** Queue a drift check for each environment that is due and idle. */
export async function scheduleDrift() {
  for (const d of await q('SELECT * FROM drift_due()')) {
    await withOrg(d.org_id, async tx => {
      const busy = (await tx.query(`SELECT 1 FROM runs WHERE environment_id = $1 AND status IN ('queued','running','needs_approval')`, [d.environment_id])).rows[0];
      const v = (await tx.query(`SELECT v.id, e.project_id, e.agent_pool_id FROM environments e JOIN design_versions v ON v.project_id = e.project_id
        WHERE e.id = $1 ORDER BY v.version DESC LIMIT 1`, [d.environment_id])).rows[0];
      await tx.query('UPDATE environments SET last_drift_at = now() WHERE id = $1', [d.environment_id]);
      if (busy || !v) return;
      const r = (await tx.query(`INSERT INTO runs (org_id, project_id, environment_id, version_id, kind, agent_pool_id) VALUES (app_org(), $1, $2, $3, 'drift', $4) RETURNING id`,
        [v.project_id, d.environment_id, v.id, v.agent_pool_id])).rows[0];
      await count(tx, 'runs');
      await audit(tx, null, 'run.drift', { type: 'run', id: r.id });
    });
  }
}

async function main() {
  await migrate();
  console.log(`${NAME} started (runner mode: ${opts.mode})`);
  const blocked = localRunBlocked();
  if (blocked) console.log(`This worker does not execute runs: ${blocked}`);
  let lastDrift = 0, lastPrices = 0, stop = false;
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { stop = true; });
  while (!stop) {
    try {
      if (Date.now() - lastDrift > 5 * 60e3) {
        await scheduleDrift();
        const n = (await one('SELECT reap_runs($1) AS n', [config.runner.timeoutMin + 15]))?.n;
        if (n) console.log(`marked ${n} stuck runs as failed`);
        lastDrift = Date.now();
      }
      if (process.env.PRICING_ENABLED !== 'false' && Date.now() - lastPrices > Number(process.env.PRICING_INTERVAL_HOURS ?? 24) * 3600e3) {
        lastPrices = Date.now();
        syncPrices().catch(e => console.error(`price sync: ${e.message}`));
      }
      if (!(await runOnce())) await new Promise(r => setTimeout(r, 2000));
    } catch (e) { console.error(e); await new Promise(r => setTimeout(r, 5000)); }
  }
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
