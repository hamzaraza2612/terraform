import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, withOrg } from '../db.js';
import { hashToken } from '../crypto.js';
import { HttpError } from '../auth.js';
import { appendLogs, finishRun, loadJob, MAX_PLAN_BYTES, storePlan } from '../runs.js';

// Self-hosted runners call out to Bunyaad (outbound HTTPS only) to fetch work for their pool.
async function agent(req: FastifyRequest) {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Bearer bny_agent_')) throw new HttpError(401, 'unauthenticated', 'Agent token required');
  const a = await one('SELECT * FROM resolve_agent($1)', [hashToken(h.slice(7))]);
  if (!a) throw new HttpError(401, 'unauthenticated', 'Unknown agent token');
  return a as { pool_id: string; org_id: string };
}

async function ownRun(a: { pool_id: string; org_id: string }, runId: string, name: string) {
  const r = await withOrg(a.org_id, async tx => (await tx.query(`SELECT 1 FROM runs WHERE id = $1 AND agent_pool_id = $2 AND status = 'running' AND claimed_by = $3`,
    [runId, a.pool_id, name])).rows[0]);
  if (!r) throw new HttpError(404, 'not_found', 'Run not found for this agent');
}

export default async function routes(app: FastifyInstance) {
  const Name = z.string().max(80).regex(/^[\w.-]+$/);

  app.post('/api/agent/jobs/next', async (req, reply) => {
    const a = await agent(req);
    const { name } = z.object({ name: Name }).parse(req.body);
    const c = await one('SELECT * FROM claim_run($1, $2)', [`agent:${name}`, a.pool_id]);
    if (!c?.run_id) return reply.status(204).send();
    const job = await loadJob(a.org_id, c.run_id);
    return { job };
  });

  app.post('/api/agent/runs/:runId/plan', { bodyLimit: Math.ceil(MAX_PLAN_BYTES * 1.4) }, async (req) => {
    const a = await agent(req);
    const runId = z.string().uuid().parse((req.params as any).runId);
    const b = z.object({ name: Name, plan: z.string().max(Math.ceil(MAX_PLAN_BYTES * 1.37)) }).parse(req.body);
    await ownRun(a, runId, `agent:${b.name}`);
    return storePlan(a.org_id, runId, Buffer.from(b.plan, 'base64'));
  });

  app.post('/api/agent/runs/:runId/logs', async (req) => {
    const a = await agent(req);
    const runId = z.string().uuid().parse((req.params as any).runId);
    const b = z.object({ name: Name, lines: z.array(z.string().max(4000)).max(5000) }).parse(req.body);
    await ownRun(a, runId, `agent:${b.name}`);
    await appendLogs(a.org_id, runId, b.lines);
    return { ok: true };
  });

  app.post('/api/agent/runs/:runId/finish', async (req) => {
    const a = await agent(req);
    const runId = z.string().uuid().parse((req.params as any).runId);
    const b = z.object({ name: Name, ok: z.boolean(), exitCode: z.number().int(),
      summary: z.object({ add: z.number(), change: z.number(), destroy: z.number(), drift: z.boolean().optional(), error: z.string().max(500).optional() }) }).parse(req.body);
    await ownRun(a, runId, `agent:${b.name}`);
    await finishRun(a.org_id, runId, b);
    return { ok: true };
  });
}
