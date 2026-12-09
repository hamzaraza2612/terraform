import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withOrg } from '../db.js';
import { hashToken, newToken } from '../crypto.js';
import { atLeast, HttpError, requireOrg } from '../auth.js';
import { audit, count } from '../audit.js';
import { has, LimitError, planOf } from '../plans.js';
import { loadProject, projectParam } from './projects.js';
import { usageThisMonth } from './orgs.js';
import { planInvalid, managedApplyAllowed } from '../runs.js';
import { credentialProblems } from '../credential-guard.js';
import { readVars } from './projects.js';

const Uuid = z.string().uuid();

export default async function routes(app: FastifyInstance) {
  app.get('/api/orgs/:orgId/projects/:projectId/runs', async (req) => {
    const o = await requireOrg(req);
    const id = projectParam(req);
    return withOrg(o.id, async tx => ({ runs: (await tx.query(`
      SELECT r.id, r.kind, r.status, r.summary, r.created_at, r.started_at, r.finished_at, e.name AS environment, v.version,
             u.email AS requested_by, a.email AS approved_by
      FROM runs r JOIN environments e ON e.id = r.environment_id JOIN design_versions v ON v.id = r.version_id
      LEFT JOIN users u ON u.id = r.requested_by LEFT JOIN users a ON a.id = r.approved_by
      WHERE r.project_id = $1 ORDER BY r.created_at DESC LIMIT 100`, [id])).rows }));
  });

  app.post('/api/orgs/:orgId/projects/:projectId/runs', async (req) => {
    const o = await requireOrg(req, 'developer');
    const id = projectParam(req);
    const b = z.object({ environment: z.string().max(40), kind: z.enum(['plan', 'apply', 'destroy', 'drift']), version: z.number().int().positive().optional() }).parse(req.body);
    return withOrg(o.id, async tx => {
      const plan = planOf((await tx.query('SELECT plan FROM orgs')).rows[0].plan);
      if (!['plan', 'drift'].includes(b.kind) && !has(plan.id, 'apply')) throw new LimitError('feature', `Apply needs the Team plan or higher`);
      const used = await usageThisMonth(tx, 'runs');
      if (used >= plan.runsPerMonth && plan.overageUsdPerRun === null)
        throw new LimitError('run_limit', `You used all ${plan.runsPerMonth} runs in the ${plan.name} plan this month`);
      await loadProject(tx, id);
      const env = (await tx.query('SELECT * FROM environments WHERE project_id = $1 AND name = $2', [id, b.environment])).rows[0];
      if (!env) throw new HttpError(404, 'not_found', 'Environment not found');
      // Oracle and DigitalOcean have no federated (OIDC) identity Bunyaad can scope to a read-only plan
      // phase, so managed runners cannot run them safely. They work on a self-hosted runner pool.
      const proj = (await tx.query('SELECT cloud FROM projects WHERE id = $1', [id])).rows[0];
      if (['apply', 'destroy'].includes(b.kind) && !env.agent_pool_id && !managedApplyAllowed())
        throw new HttpError(403, 'managed_apply_disabled', 'Applies on Bunyaad\'s runners are turned off on this server until cloud identities are verified in real accounts. Plans and drift checks work; to apply now, use a self-hosted runner.');
      if (['oci', 'do'].includes(proj?.cloud) && !env.agent_pool_id)
        throw new HttpError(400, 'unsupported_managed', 'Oracle Cloud and DigitalOcean need a self-hosted runner: they have no short-lived, read-only identity for managed runs');
      const v = (await tx.query(`SELECT id, version FROM design_versions WHERE project_id = $1 ${b.version ? 'AND version = $2' : ''} ORDER BY version DESC LIMIT 1`,
        b.version ? [id, b.version] : [id])).rows[0];
      if (!v) throw new HttpError(400, 'no_version', 'Save the design first');
      if (!env.agent_pool_id) {   // managed: only Bunyaad's phase-bound identity (checked again when a runner claims it)
        const files = (await tx.query('SELECT files FROM design_versions WHERE id = $1', [v.id])).rows[0]?.files ?? {};
        const bad = credentialProblems(files, readVars(o.id, env.variables_sealed));
        if (bad.length) throw new HttpError(400, 'static_credentials', `Managed runs use only Bunyaad's short-lived cloud identity, never keys you supply. Remove: ${bad.slice(0, 5).join('; ')}${bad.length > 5 ? ` (+${bad.length - 5} more)` : ''}. To use your own credentials, run on a self-hosted runner.`);
      }
      const active = (await tx.query(`SELECT 1 FROM runs WHERE environment_id = $1 AND kind <> 'plan' AND status IN ('queued','running','needs_approval')`, [env.id])).rows[0];
      if (active && !['plan', 'drift'].includes(b.kind)) throw new HttpError(409, 'busy', 'Another apply is waiting or running on this environment');
      // apply/destroy start with a plan; approval (when the environment needs it) is given on that plan.
      let run;
      try {
        await tx.query('SAVEPOINT ins');
        run = (await tx.query(`INSERT INTO runs (org_id, project_id, environment_id, version_id, kind, status, phase, requested_by, agent_pool_id)
          VALUES (app_org(), $1, $2, $3, $4, 'queued', 'plan', $5, $6) RETURNING id, kind, status, phase, created_at`,
          [id, env.id, v.id, b.kind, req.principal!.userId, env.agent_pool_id])).rows[0];
      } catch (e: any) {
        if (e.code === '23505') { await tx.query('ROLLBACK TO SAVEPOINT ins'); throw new HttpError(409, 'busy', 'Another apply is waiting or running on this environment'); }
        throw e;
      }
      await count(tx, 'runs');
      await audit(tx, req, `run.${b.kind}`, { type: 'run', id: run.id }, { environment: env.name, version: v.version });
      return { run };
    });
  });

  app.get('/api/orgs/:orgId/runs/:runId', async (req) => {
    const o = await requireOrg(req);
    const runId = Uuid.parse((req.params as any).runId);
    const after = z.coerce.number().int().min(0).default(0).parse((req.query as any).after);
    return withOrg(o.id, async tx => {
      // never the plan file itself: it can contain sensitive values
      const run = (await tx.query(`SELECT r.id, r.project_id, r.environment_id, r.version_id, r.kind, r.status, r.phase, r.summary, r.created_at, r.started_at, r.finished_at,
          r.plan_sha256, r.plan_summary, r.plan_created_at, r.plan_expires_at, r.approval, r.approved_at, r.destroy_confirmed, r.rejected_at,
          r.requested_by AS requested_by_id, u.email AS requested_by, a.email AS approved_by, x.email AS rejected_by, e.name AS environment, v.version,
          (SELECT max(version) FROM design_versions WHERE project_id = r.project_id) AS latest_version
        FROM runs r JOIN environments e ON e.id = r.environment_id JOIN design_versions v ON v.id = r.version_id
        LEFT JOIN users u ON u.id = r.requested_by LEFT JOIN users a ON a.id = r.approved_by LEFT JOIN users x ON x.id = r.rejected_by WHERE r.id = $1`, [runId])).rows[0];
      if (!run) throw new HttpError(404, 'not_found', 'Run not found');
      const logs = (await tx.query('SELECT seq, line FROM run_logs WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT 2000', [runId, after])).rows;
      return { run, logs };
    });
  });

  // Approve one exact plan (by hash). Four-eyes: someone other than the requester approves, unless
  // the org has a single admin. Production destroys and replaces need the project name typed in.
  app.post('/api/orgs/:orgId/runs/:runId/approve', async (req) => {
    const o = await requireOrg(req, 'admin');
    const runId = Uuid.parse((req.params as any).runId);
    const b = z.object({ plan_sha256: z.string().regex(/^[0-9a-f]{64}$/), confirm: z.string().max(200).optional() }).parse(req.body ?? {});
    const out = await withOrg(o.id, async tx => {
      const run = (await tx.query(`SELECT r.*, e.name AS env, p.name AS project FROM runs r JOIN environments e ON e.id = r.environment_id
        JOIN projects p ON p.id = r.project_id WHERE r.id = $1 FOR UPDATE OF r`, [runId])).rows[0];
      if (!run || run.status !== 'needs_approval' || !run.plan_sha256) throw new HttpError(409, 'not_waiting', 'This run has no plan waiting for approval');
      if (b.plan_sha256 !== run.plan_sha256) throw new HttpError(409, 'plan_changed', 'This is not the plan you reviewed. Reload and review the current plan');
      const admins = Number((await tx.query(`SELECT count(*) FROM memberships WHERE role IN ('owner','admin')`)).rows[0].count);
      if (run.requested_by === req.principal!.userId && admins > 1) throw new HttpError(403, 'self_approval', 'Another admin must approve your own apply');
      const why = await planInvalid(tx, runId);
      if (why) {
        await tx.query(`UPDATE runs SET status = 'expired', finished_at = now(), summary = coalesce(summary, '{}'::jsonb) || $2 WHERE id = $1`, [runId, { error: why }]);
        await audit(tx, req, 'run.plan_invalidated', { type: 'run', id: runId }, { reason: why, sha256: run.plan_sha256 });
        return { invalid: why };
      }
      const c = run.plan_summary?.counts ?? {};
      const destructive = (c.delete ?? 0) + (c.replace ?? 0) > 0;
      if (destructive && run.env === 'prod' && b.confirm !== run.project)
        throw new HttpError(400, 'confirm_destroy', `This plan destroys or replaces resources in production. Type the project name "${run.project}" to confirm`);
      await tx.query(`UPDATE runs SET status = 'queued', phase = 'apply', approval = 'manual', approved_by = $2, approved_at = now(), destroy_confirmed = $3 WHERE id = $1`,
        [runId, req.principal!.userId, destructive && run.env === 'prod']);
      await audit(tx, req, 'run.approve', { type: 'run', id: runId }, { sha256: run.plan_sha256, environment: run.env, ...c, destroy_confirmed: destructive && run.env === 'prod' });
      return { ok: true };
    });
    if ('invalid' in out) throw new HttpError(409, 'plan_invalid', out.invalid as string);
    return out;
  });

  app.post('/api/orgs/:orgId/runs/:runId/reject', async (req) => {
    const o = await requireOrg(req, 'admin');
    const runId = Uuid.parse((req.params as any).runId);
    const b = z.object({ reason: z.string().max(500).optional() }).parse(req.body ?? {});
    return withOrg(o.id, async tx => {
      const r = await tx.query(`UPDATE runs SET status = 'rejected', rejected_by = $2, rejected_at = now(), finished_at = now() WHERE id = $1 AND status = 'needs_approval' RETURNING plan_sha256`,
        [runId, req.principal!.userId]);
      if (!r.rowCount) throw new HttpError(409, 'not_waiting', 'This run has no plan waiting for approval');
      await audit(tx, req, 'run.reject', { type: 'run', id: runId }, { sha256: r.rows[0].plan_sha256, reason: b.reason ?? '' });
      return { ok: true };
    });
  });

  app.post('/api/orgs/:orgId/runs/:runId/cancel', async (req) => {
    const o = await requireOrg(req, 'developer');
    const runId = Uuid.parse((req.params as any).runId);
    return withOrg(o.id, async tx => {
      const r = await tx.query(`UPDATE runs SET status = 'canceled', finished_at = now() WHERE id = $1 AND status IN ('queued','needs_approval') RETURNING id`, [runId]);
      if (!r.rowCount) throw new HttpError(409, 'not_cancelable', 'Only waiting runs can be canceled');
      await audit(tx, req, 'run.cancel', { type: 'run', id: runId });
      return { ok: true };
    });
  });

  // ---- self-hosted runner pools
  app.get('/api/orgs/:orgId/agent-pools', async (req) => {
    const o = await requireOrg(req, 'admin');
    return withOrg(o.id, async tx => ({ pools: (await tx.query('SELECT id, name, last_seen_at, created_at FROM agent_pools ORDER BY created_at')).rows }));
  });

  app.post('/api/orgs/:orgId/agent-pools', async (req) => {
    const o = await requireOrg(req, 'admin');
    const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body);
    const token = newToken('bny_agent_');
    return withOrg(o.id, async tx => {
      if (!has((await tx.query('SELECT plan FROM orgs')).rows[0].plan, 'agents')) throw new LimitError('feature', 'Self-hosted runners need the Business plan');
      const p = (await tx.query('INSERT INTO agent_pools (org_id, name, token_hash) VALUES (app_org(), $1, $2) RETURNING id, name', [name, hashToken(token)])).rows[0];
      await audit(tx, req, 'agent_pool.create', { type: 'agent_pool', id: p.id });
      return { ...p, token };   // shown once
    });
  });

  void atLeast;
}
