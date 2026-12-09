import { config } from './config.js';
import { withOrg, type Tx } from './db.js';
import { runIdentityToken, stateToken } from './keys.js';
import type { Job, RunResult } from './runner/execute.js';
import { audit } from './audit.js';
import { readVars } from './routes/projects.js';
import { seal, unseal } from './crypto.js';
import { inspectPlan, planWarnings } from './plan-file.js';
import { HttpError } from './auth.js';
import { credentialProblems } from './credential-guard.js';

export const PLAN_TTL_HOURS = Number(process.env.PLAN_TTL_HOURS ?? 24);
export const MAX_PLAN_BYTES = 25 * 1024 * 1024;

const AUDIENCE: Record<string, string> = { aws: 'sts.amazonaws.com', azure: 'api://AzureADTokenExchange' };

/** Build the job a runner needs for one claimed run (called inside the run's org). */
export async function buildJob(tx: Tx, runId: string): Promise<Job> {
  const r = (await tx.query(`
    SELECT r.id, r.kind, r.org_id, r.phase, r.plan_sealed, r.plan_sha256, r.status, p.name AS project, p.cloud, e.name AS env, e.id AS env_id, e.cloud_auth, e.variables_sealed, r.agent_pool_id AS run_pool, e.agent_pool_id AS env_pool, v.files, o.slug
    FROM runs r JOIN projects p ON p.id = r.project_id JOIN environments e ON e.id = r.environment_id
    JOIN design_versions v ON v.id = r.version_id JOIN orgs o ON o.id = r.org_id WHERE r.id = $1`, [runId])).rows[0];
  let plan: Job['plan'];
  if (r.phase === 'apply' && ['apply', 'destroy'].includes(r.kind)) {
    const why = await planInvalid(tx, runId);
    if (why) throw new HttpError(409, 'plan_invalid', why);
    plan = { b64: unseal(r.org_id, r.plan_sealed).toString('base64'), sha256: r.plan_sha256 };
  }
  // Plan, drift and the plan phase of an apply run customer code before anyone approved anything, so
  // they get the read-only identity only. The write identity is handed out in the apply phase alone.
  const phase: 'plan' | 'apply' = r.phase === 'apply' && ['apply', 'destroy'].includes(r.kind) ? 'apply' : 'plan';
  // Managed runs (Bunyaad's runners) get cloud access only through the phase-bound OIDC identity, so the
  // project may not bring its own long-lived credentials. Self-hosted agents use the customer's own.
  // Managed when either the run (which decides who claims it) or its environment uses Bunyaad's runners:
  // an environment switched to a self-hosted pool after the run was queued must not skip the checks.
  const managed = !r.run_pool || !r.env_pool;
  const vars = readVars(r.org_id, r.variables_sealed);
  if (managed && ['apply', 'destroy'].includes(r.kind) && !managedApplyAllowed())
    throw new HttpError(409, 'managed_apply_disabled', 'Applies on Bunyaad\'s runners are turned off on this server until cloud identities are verified. Use a self-hosted runner.');
  if (managed) {
    if (['oci', 'do'].includes(r.cloud)) throw new HttpError(409, 'unsupported_managed', 'Oracle Cloud and DigitalOcean projects need a self-hosted runner');
    const bad = credentialProblems(r.files ?? {}, vars);
    if (bad.length) throw new HttpError(409, 'static_credentials', `Managed runs use only Bunyaad's short-lived cloud identity. Remove: ${bad.slice(0, 5).join('; ')}${bad.length > 5 ? ` (+${bad.length - 5} more)` : ''}`);
  }
  const sel = identityFor(r.cloud_auth ?? {}, phase);
  if ('error' in sel) throw new HttpError(409, 'identity_unsafe', sel.error);
  const auth = sel.auth;
  const audience = auth.gcp_workload_provider ? `//iam.googleapis.com/${auth.gcp_workload_provider}` : AUDIENCE[r.cloud] ?? 'bunyaad';
  const wantsOidc = Boolean(auth.aws_role_arn || auth.azure_client_id || auth.gcp_service_account || auth.gcp_workload_provider);
  return {
    run_id: r.id, kind: r.kind, cloud: r.cloud, files: r.files, cloud_auth: auth, environment: r.env, phase: r.phase, plan, managed,
    variables: Object.fromEntries(Object.entries(vars).map(([k, x]) => [k, x])),
    backend: { address: `${config.publicUrl}/api/state/${r.env_id}`, password: await stateToken(r.org_id, r.env_id, r.id, config.runner.timeoutMin + 10) },
    oidc: wantsOidc ? { audience, token: await runIdentityToken({ orgSlug: r.slug, project: r.project, env: r.env, kind: r.kind, phase, runId: r.id, audience }) } : undefined,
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
    // Apply phase: the counts come from the reviewed plan; the runner only reports success or an error.
    const r = (await tx.query(`UPDATE runs SET status = $2, finished_at = now(),
        summary = CASE WHEN phase = 'apply' THEN coalesce(summary, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('error', $3::jsonb->>'error')) ELSE $3::jsonb END
      WHERE id = $1 AND status = 'running' RETURNING kind, environment_id, phase`,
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

/** Why an approved/stored plan may no longer be applied, or null when it still matches the world. */
export async function planInvalid(tx: Tx, runId: string): Promise<string | null> {
  const r = (await tx.query(`SELECT r.project_id, r.environment_id, r.version_id, r.plan_sha256, r.plan_sealed, r.plan_expires_at, r.state_lineage, r.state_serial,
      (SELECT max(version) FROM design_versions WHERE project_id = r.project_id) AS latest, v.version
    FROM runs r JOIN design_versions v ON v.id = r.version_id WHERE r.id = $1`, [runId])).rows[0];
  if (!r?.plan_sealed || !r.plan_sha256) return 'There is no saved plan for this run';
  if (new Date(r.plan_expires_at) < new Date()) return 'The plan expired. Request a new apply to get a fresh plan';
  if (Number(r.latest) !== Number(r.version)) return `The design changed after this plan (now version ${r.latest}, plan is for version ${r.version})`;
  const st = (await tx.query('SELECT serial, lineage FROM state_versions WHERE environment_id = $1 ORDER BY created_at DESC LIMIT 1', [r.environment_id])).rows[0];
  const lineage = st?.lineage ?? '', serial = st ? Number(st.serial) : 0;
  if ((r.state_lineage ?? '') !== lineage || Number(r.state_serial ?? 0) !== serial)
    return 'The environment state changed after this plan was made. Request a new apply';
  return null;
}

/** Store the saved plan of an apply/destroy run (plan phase) and move it to review. Called for the runner. */
export async function storePlan(orgId: string, runId: string, bytes: Buffer): Promise<{ status: string; sha256?: string; error?: string }> {
  if (!bytes.length || bytes.length > MAX_PLAN_BYTES) return failPlan(orgId, runId, 'plan file missing or too large');
  return withOrg(orgId, async tx => {
    const r = (await tx.query(`SELECT r.*, e.name AS env, e.requires_approval, e.variables_sealed, v.cost_month
      FROM runs r JOIN environments e ON e.id = r.environment_id JOIN design_versions v ON v.id = r.version_id WHERE r.id = $1 FOR UPDATE OF r`, [runId])).rows[0];
    if (!r || r.status !== 'running' || r.phase !== 'plan' || !['apply', 'destroy'].includes(r.kind))
      throw new HttpError(409, 'not_planning', 'This run is not waiting for a plan');
    const pass = readVars(orgId, r.variables_sealed).state_passphrase?.value;
    let info;
    try { info = inspectPlan(bytes, pass); } catch (e) { return failIn(tx, runId, `the plan file could not be read: ${(e as Error).message}`); }
    if (info.errored) return failIn(tx, runId, 'the plan has errors');
    const st = (await tx.query('SELECT serial, lineage FROM state_versions WHERE environment_id = $1 ORDER BY created_at DESC LIMIT 1', [r.environment_id])).rows[0];
    const lineage = st?.lineage ?? '', serial = st ? Number(st.serial) : 0;
    if ((info.prior.lineage ?? '') !== lineage || Number(info.prior.serial ?? 0) !== serial)
      return failIn(tx, runId, 'the state changed while planning');
    // cost difference from the design estimates (list prices), when both versions have one
    const prev = (await tx.query(`SELECT v.cost_month FROM runs x JOIN design_versions v ON v.id = x.version_id
      WHERE x.environment_id = $1 AND x.kind = 'apply' AND x.status = 'succeeded' ORDER BY x.finished_at DESC LIMIT 1`, [r.environment_id])).rows[0];
    const cost = r.cost_month == null ? null : { after: Number(r.cost_month), before: prev?.cost_month == null ? null : Number(prev.cost_month),
      basis: 'design estimate at list prices' };
    const summary = { counts: info.counts, changes: info.changes.slice(0, 2000), total_changes: info.changes.length,
      warnings: planWarnings(info.changes, r.env), cost };
    const destroys = info.counts.delete + info.counts.replace;
    const { add, change } = { add: info.counts.create + info.counts.replace, change: info.counts.update };
    const runSummary = { add, change, destroy: destroys };
    if (!info.changes.length) {
      await tx.query(`UPDATE runs SET status = 'succeeded', finished_at = now(), summary = $2, plan_summary = $3, plan_sha256 = $4 WHERE id = $1`,
        [runId, runSummary, summary, info.sha256]);
      await audit(tx, null, 'run.plan_no_changes', { type: 'run', id: runId }, { sha256: info.sha256 });
      return { status: 'succeeded', sha256: info.sha256 };
    }
    const auto = !r.requires_approval;
    await tx.query(`UPDATE runs SET plan_sealed = $2, plan_sha256 = $3, plan_summary = $4, summary = $5, plan_created_at = now(),
        plan_expires_at = now() + make_interval(hours => $6), state_lineage = $7, state_serial = $8,
        status = $9, phase = $10, approval = $11, approved_at = $12, claimed_by = NULL, started_at = NULL WHERE id = $1`,
      [runId, seal(orgId, bytes), info.sha256, summary, runSummary, PLAN_TTL_HOURS, lineage, serial,
        auto ? 'queued' : 'needs_approval', auto ? 'apply' : 'plan', auto ? 'auto' : null, auto ? new Date() : null]);
    await audit(tx, null, 'run.plan_ready', { type: 'run', id: runId }, { sha256: info.sha256, ...info.counts, environment: r.env });
    if (auto) await audit(tx, null, 'run.auto_approved', { type: 'run', id: runId }, { sha256: info.sha256, reason: 'environment does not require approval' });
    return { status: auto ? 'queued' : 'needs_approval', sha256: info.sha256 };
  });
}

async function failIn(tx: Tx, runId: string, error: string) {
  await tx.query(`UPDATE runs SET status = 'failed', finished_at = now(), summary = coalesce(summary, '{}'::jsonb) || $2 WHERE id = $1`, [runId, { error }]);
  await audit(tx, null, 'run.failed', { type: 'run', id: runId }, { error });
  return { status: 'failed', error };
}
function failPlan(orgId: string, runId: string, error: string) { return withOrg(orgId, tx => failIn(tx, runId, error)); }

/** The job for a claimed run. A stale or expired approved plan fails the run instead of being applied. */
export async function loadJob(orgId: string, runId: string): Promise<Job> {
  try {
    return await withOrg(orgId, async tx => {
      const job = await buildJob(tx, runId);
      if (job.phase === 'apply' && job.plan) await audit(tx, null, 'run.apply_started', { type: 'run', id: runId }, { sha256: job.plan.sha256 });
      return job;
    });
  } catch (e) {
    if (e instanceof HttpError && ['plan_invalid', 'identity_unsafe', 'static_credentials', 'unsupported_managed', 'managed_apply_disabled'].includes(e.code)) await failPlan(orgId, runId, e.message);
    throw e;
  }
}

/** Pick the cloud identity a phase may use. Never falls back to the write identity for plan.
 *  Returns the auth for that phase only (the other phase's role is not even in the job). */
/** Managed apply/destroy (Bunyaad's runners changing a customer's cloud) stays off in production until the
 *  cloud identities and the runner have been verified in real accounts (docs/LAUNCH.md S2, S3). Operators turn
 *  it on deliberately with MANAGED_APPLY=enabled-after-verification. Plans, drift checks and self-hosted runners
 *  are not affected. */
export function managedApplyAllowed(env = process.env): boolean {
  return env.NODE_ENV !== 'production' || env.MANAGED_APPLY === 'enabled-after-verification';
}

export function identityFor(a: Record<string, string>, phase: 'plan' | 'apply'): { auth: Record<string, string> } | { error: string } {
  const write = Boolean(a.aws_role_arn || a.azure_client_id || a.gcp_service_account);
  const read = Boolean(a.aws_plan_role_arn || a.azure_plan_client_id || a.gcp_plan_service_account);
  if (!write && !read) return { auth: {} };                         // no cloud identity configured: runs get none
  if (phase === 'apply') {
    // an environment set up for managed OIDC needs its own apply identity; the plan identity never applies
    if (!write) return { error: 'This environment has a read-only plan identity but no apply identity. Add the apply role in Deploy settings.' };
    const { aws_plan_role_arn, azure_plan_client_id, gcp_plan_service_account, ...w } = a;
    return { auth: w };
  }
  if (!read) return { error: 'This environment has a deploy (write) identity but no read-only plan identity. Plans run customer code before approval, so Bunyaad will not give them write access. Add a plan role in Deploy settings.' };
  const out: Record<string, string> = {};
  if (a.aws_plan_role_arn) out.aws_role_arn = a.aws_plan_role_arn;
  if (a.azure_plan_client_id) Object.assign(out, { azure_client_id: a.azure_plan_client_id, azure_tenant_id: a.azure_tenant_id ?? '', azure_subscription_id: a.azure_subscription_id ?? '' });
  if (a.gcp_plan_service_account) Object.assign(out, { gcp_workload_provider: a.gcp_workload_provider ?? '', gcp_service_account: a.gcp_plan_service_account });
  return { auth: out };
}
