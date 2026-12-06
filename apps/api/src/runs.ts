import { config } from './config.js';
import { withOrg, type Tx } from './db.js';
import { runIdentityToken, stateToken } from './keys.js';
import type { Job, RunResult } from './runner/execute.js';
import { audit } from './audit.js';
import { readVars } from './routes/projects.js';

const AUDIENCE: Record<string, string> = { aws: 'sts.amazonaws.com', azure: 'api://AzureADTokenExchange' };

/** Build the job a runner needs for one claimed run (called inside the run's org). */
export async function buildJob(tx: Tx, runId: string): Promise<Job> {
  const r = (await tx.query(`
    SELECT r.id, r.kind, r.org_id, p.name AS project, p.cloud, e.name AS env, e.id AS env_id, e.cloud_auth, e.variables_sealed, v.files, o.slug
    FROM runs r JOIN projects p ON p.id = r.project_id JOIN environments e ON e.id = r.environment_id
    JOIN design_versions v ON v.id = r.version_id JOIN orgs o ON o.id = r.org_id WHERE r.id = $1`, [runId])).rows[0];
  const auth = r.cloud_auth ?? {};
  const audience = auth.gcp_workload_provider ? `//iam.googleapis.com/${auth.gcp_workload_provider}` : AUDIENCE[r.cloud] ?? 'bunyaad';
  const wantsOidc = Boolean(auth.aws_role_arn || auth.azure_client_id || auth.gcp_workload_provider);
  return {
    run_id: r.id, kind: r.kind, cloud: r.cloud, files: r.files, cloud_auth: auth, environment: r.env,
    variables: Object.fromEntries(Object.entries(readVars(r.org_id, r.variables_sealed)).map(([k, x]) => [k, x])),
    backend: { address: `${config.publicUrl}/api/state/${r.env_id}`, password: await stateToken(r.org_id, r.env_id, r.id, config.runner.timeoutMin + 10) },
    oidc: wantsOidc ? { audience, token: await runIdentityToken({ orgSlug: r.slug, project: r.project, env: r.env, kind: r.kind, runId: r.id, audience }) } : undefined,
  };
}

export async function appendLogs(orgId: string, runId: string, lines: string[]) {
  if (!lines.length) return;
  await withOrg(orgId, async tx => {
    const start = Number((await tx.query('SELECT coalesce(max(seq), 0) AS s FROM run_logs WHERE run_id = $1', [runId])).rows[0].s);
    const vals: unknown[] = [];
    const rows = lines.slice(0, 5000).map((l, i) => { vals.push(runId, start + i + 1, l.slice(0, 4000)); return `($${i * 3 + 1}, app_org(), $${i * 3 + 2}, $${i * 3 + 3})`; });
    await tx.query(`INSERT INTO run_logs (run_id, org_id, seq, line) VALUES ${rows.join(',')}`, vals);
  });
}

export async function finishRun(orgId: string, runId: string, res: RunResult) {
  await withOrg(orgId, async tx => {
    const r = (await tx.query(`UPDATE runs SET status = $2, summary = $3, finished_at = now() WHERE id = $1 AND status = 'running' RETURNING kind, environment_id`,
      [runId, res.ok ? 'succeeded' : 'failed', res.summary])).rows[0];
    if (r?.kind === 'drift') await tx.query('UPDATE environments SET last_drift_at = now() WHERE id = $1', [r.environment_id]);
    await audit(tx, null, `run.${res.ok ? 'succeeded' : 'failed'}`, { type: 'run', id: runId }, res.summary);
  });
}

/** Buffer log lines and flush every second so a run does not write one row per line. */
export function logSink(orgId: string, runId: string) {
  let buf: string[] = [];
  let chain = Promise.resolve();
  const flush = () => { const b = buf; buf = []; chain = chain.then(() => appendLogs(orgId, runId, b)).catch(() => {}); return chain; };
  const t = setInterval(flush, 1000);
  return { log: (l: string) => { buf.push(l); }, close: async () => { clearInterval(t); await flush(); } };
}
