import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withOrg } from '../db.js';
import { hashToken, newToken } from '../crypto.js';
import { atLeast, HttpError, requireOrg } from '../auth.js';
import { audit, count } from '../audit.js';
import { has, LimitError, planOf } from '../plans.js';
import { loadProject, projectParam } from './projects.js';
import { usageThisMonth } from './orgs.js';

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
      const v = (await tx.query(`SELECT id, version FROM design_versions WHERE project_id = $1 ${b.version ? 'AND version = $2' : ''} ORDER BY version DESC LIMIT 1`,
        b.version ? [id, b.version] : [id])).rows[0];
      if (!v) throw new HttpError(400, 'no_version', 'Save the design first');
      const active = (await tx.query(`SELECT 1 FROM runs WHERE environment_id = $1 AND kind <> 'plan' AND status IN ('queued','running','needs_approval')`, [env.id])).rows[0];
      if (active && !['plan', 'drift'].includes(b.kind)) throw new HttpError(409, 'busy', 'Another apply is waiting or running on this environment');
      const needsApproval = !['plan', 'drift'].includes(b.kind) && env.requires_approval;
      const run = (await tx.query(`INSERT INTO runs (org_id, project_id, environment_id, version_id, kind, status, requested_by, agent_pool_id)
        VALUES (app_org(), $1, $2, $3, $4, $5, $6, $7) RETURNING id, kind, status, created_at`,
        [id, env.id, v.id, b.kind, needsApproval ? 'needs_approval' : 'queued', req.principal!.userId, env.agent_pool_id])).rows[0];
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
      const run = (await tx.query(`SELECT r.*, e.name AS environment, v.version FROM runs r JOIN environments e ON e.id = r.environment_id
        JOIN design_versions v ON v.id = r.version_id WHERE r.id = $1`, [runId])).rows[0];
      if (!run) throw new HttpError(404, 'not_found', 'Run not found');
      const logs = (await tx.query('SELECT seq, line FROM run_logs WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT 2000', [runId, after])).rows;
      return { run, logs };
    });
  });

  // Four-eyes rule: someone other than the requester approves, unless the org has a single admin.
  app.post('/api/orgs/:orgId/runs/:runId/approve', async (req) => {
    const o = await requireOrg(req, 'admin');
    const runId = Uuid.parse((req.params as any).runId);
    return withOrg(o.id, async tx => {
      const run = (await tx.query('SELECT * FROM runs WHERE id = $1 FOR UPDATE', [runId])).rows[0];
      if (!run || run.status !== 'needs_approval') throw new HttpError(409, 'not_waiting', 'This run is not waiting for approval');
      const admins = Number((await tx.query(`SELECT count(*) FROM memberships WHERE role IN ('owner','admin')`)).rows[0].count);
      if (run.requested_by === req.principal!.userId && admins > 1) throw new HttpError(403, 'self_approval', 'Another admin must approve your own apply');
      await tx.query(`UPDATE runs SET status = 'queued', approved_by = $2 WHERE id = $1`, [runId, req.principal!.userId]);
      await audit(tx, req, 'run.approve', { type: 'run', id: runId });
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
